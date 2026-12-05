// Dictation made text for a client that records it: the audio comes as it
// is recorded (16 kHz mono, 16-bit), the text goes back piece by piece as
// the speaker pauses, so that little is left to wait for at the end.
//
// What makes the text is the client's choice (`engine`):
// - a model that runs on this computer (sherpa-onnx, linked in), in a
//   process of its own (`worker`) that lives while one dictates and a minute
//   after. The models are not carried with the app: each is downloaded when
//   asked for, from sherpa-onnx's releases, into `<home>/models/speech/`;
// - `cloud`: a service that answers as OpenAI's `/audio/transcriptions`
//   does (OpenAI, Groq, …), at the address and with the key and model the
//   person gave (`<home>/speech.json`; the key is never told to a client).
//   The recording goes to it whole when the dictation ends.
//
// - `speech/status`: the models and how far each is (absent, downloading
//   with the bytes so far, unpacking, ready, failed), the cloud service as
//   set (`hasKey` for its key), the terms.
// - `speech/download` / `speech/cancel` / `speech/remove`: a model (`model`).
// - `speech/configure`: `baseUrl`, `model`, `apiKey` (the cloud service) and
//   `terms` (words to expect, comma-separated: the cloud's prompt and
//   Qwen3-ASR's hotwords), each left as it is when not given.
// - `speech/start` (`id`, `engine`), then `speech/audio` (`id`, `audio`:
//   base64 of the samples, little-endian) as often as the client likes and
//   unanswered, then `speech/finish` (`id`), answered with the whole `text`
//   once all of it was said; or `speech/abort` (`id`). Meanwhile each piece
//   is told as `speech/text` (`id`, `text`), the piece being said as far as
//   it goes as `speech/partial` (`id`, `text`: to show until the next, or
//   until the piece is told; a model's only), and a dictation that cannot
//   go on as `speech/error` (`id`, `error`). One dictation at a time: another
//   begun ends the one before.

mod worker;

use crate::host::envelope;
use base64::Engine;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    rc::Rc,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::{mpsc, oneshot},
    task::AbortHandle,
};
pub use worker::run as work;

const RELEASES: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
pub const SAMPLE_RATE: i32 = 16_000;
/// Longest a dictation may be: ten minutes.
const LONGEST: usize = 10 * 60 * SAMPLE_RATE as usize;
/// How long the model's process is kept after the last dictation.
const KEPT: Duration = Duration::from_secs(60);
/// A dictation no audio came for this long was left behind by its client.
const LEFT: Duration = Duration::from_secs(120);

/// A model one can download.
pub struct Model {
    pub id: &'static str,
    pub name: &'static str,
    /// The release archive's name, without `.tar.bz2`: also the folder it unpacks to.
    pub archive: &'static str,
    /// The archive's size, for the progress shown while it downloads.
    bytes: u64,
}

const MODELS: &[Model] = &[
    Model {
        id: "sense-voice",
        name: "SenseVoice Small",
        // The 2024 export, not the 2025 one: that one writes no punctuation,
        // English in capitals, and hears English amid Chinese worse.
        archive: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17",
        bytes: 163_002_883,
    },
    Model {
        id: "qwen3-asr",
        name: "Qwen3-ASR 0.6B",
        archive: "sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
        bytes: 878_702_423,
    },
];

/// The voice activity detector every model is used with: it cuts a long
/// recording into what was said, and leaves out the silences.
pub const VAD: (&str, u64) = ("silero_vad.onnx", 643_854);

pub fn model(id: &str) -> Result<&'static Model, String> {
    MODELS
        .iter()
        .find(|model| model.id == id)
        .ok_or_else(|| format!("No speech model {id}"))
}

pub fn folder(home: &Path) -> PathBuf {
    home.join("models").join("speech")
}

/// Where the releases are: sherpa-onnx's own, or a mirror of them.
fn releases() -> String {
    std::env::var("ARIES_SPEECH_MODELS_URL").unwrap_or_else(|_| RELEASES.into())
}

fn ready(home: &Path, model: &Model) -> bool {
    folder(home).join(model.archive).is_dir() && folder(home).join(VAD.0).is_file()
}

/// A download under way, or the reason the last one failed.
enum Download {
    Running { abort: AbortHandle, unpacking: bool },
    Failed(String),
}

static DOWNLOADS: Mutex<Vec<(&'static str, Download)>> = Mutex::new(Vec::new());

fn set_download(id: &'static str, download: Option<Download>) {
    let mut downloads = DOWNLOADS.lock().unwrap();
    downloads.retain(|(other, _)| *other != id);
    if let Some(download) = download {
        downloads.push((id, download));
    }
}

fn status(home: &Path) -> Value {
    let downloads = DOWNLOADS.lock().unwrap();
    let models: Vec<Value> = MODELS
        .iter()
        .map(|model| {
            let mut entry = json!({"id":model.id,"name":model.name,"bytes":model.bytes});
            match downloads
                .iter()
                .find(|(id, _)| *id == model.id)
                .map(|(_, download)| download)
            {
                Some(Download::Running { unpacking, .. }) => {
                    entry["state"] = json!(if *unpacking {
                        "unpacking"
                    } else {
                        "downloading"
                    });
                    let part = folder(home).join(format!("{}.tar.bz2.part", model.archive));
                    entry["received"] =
                        json!(fs::metadata(part).map(|meta| meta.len()).unwrap_or(0));
                }
                Some(Download::Failed(error)) => {
                    entry["state"] = json!("failed");
                    entry["error"] = json!(error);
                }
                None => {
                    entry["state"] = json!(if ready(home, model) {
                        "ready"
                    } else {
                        "absent"
                    })
                }
            }
            entry
        })
        .collect();
    let kept = kept(home);
    let cloud = Cloud::of(&kept);
    json!({
        "models": models,
        "cloud": {"baseUrl":cloud.base,"model":cloud.model,"hasKey":!cloud.key.is_empty()},
        "terms": kept["terms"].as_str().unwrap_or_default(),
    })
}

/// `url` into `to`, carrying on from what is there already.
async fn fetch(url: &str, to: &Path) -> Result<(), String> {
    let output = Command::new("curl")
        .args([
            "--location",
            "--fail",
            "--silent",
            "--show-error",
            "--retry",
            "3",
        ])
        .args(["--continue-at", "-", "--output"])
        .arg(to)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("Could not run curl: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "Could not download {url}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

async fn download(home: PathBuf, model: &'static Model) -> Result<(), String> {
    let dir = folder(&home);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let base = releases();
    let vad = dir.join(VAD.0);
    if !vad.is_file() {
        let part = dir.join(format!("{}.part", VAD.0));
        let _ = fs::remove_file(&part);
        fetch(&format!("{base}/{}", VAD.0), &part).await?;
        fs::rename(&part, &vad).map_err(|error| error.to_string())?;
    }
    if dir.join(model.archive).is_dir() {
        return Ok(());
    }
    let part = dir.join(format!("{}.tar.bz2.part", model.archive));
    fetch(&format!("{base}/{}.tar.bz2", model.archive), &part).await?;
    for (id, download) in DOWNLOADS.lock().unwrap().iter_mut() {
        if let Download::Running { unpacking, .. } = download
            && *id == model.id
        {
            *unpacking = true;
        }
    }
    // Unpacked beside, then moved into place whole: a folder there is a
    // model that is all there.
    let unpacking = dir.join(format!(".{}.unpacking", model.archive));
    let _ = fs::remove_dir_all(&unpacking);
    fs::create_dir_all(&unpacking).map_err(|error| error.to_string())?;
    let output = Command::new("tar")
        .arg("-xjf")
        .arg(&part)
        .arg("-C")
        .arg(&unpacking)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("Could not run tar: {error}"))?;
    let unpacked = unpacking.join(model.archive);
    if !output.status.success() || !unpacked.is_dir() {
        let _ = fs::remove_dir_all(&unpacking);
        // What was downloaded is not an archive that unpacks: not kept.
        let _ = fs::remove_file(&part);
        return Err(format!(
            "Could not unpack {}: {}",
            model.name,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    // The recordings it comes with, to try it, are not needed here.
    let _ = fs::remove_dir_all(unpacked.join("test_wavs"));
    fs::rename(&unpacked, dir.join(model.archive)).map_err(|error| error.to_string())?;
    let _ = fs::remove_dir_all(&unpacking);
    let _ = fs::remove_file(&part);
    Ok(())
}

/// What the person set for dictation here (`speech.json`).
fn kept(home: &Path) -> Value {
    fs::read(home.join("speech.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| json!({}))
}

/// The cloud service as set, or as it is when nothing is.
struct Cloud {
    base: String,
    key: String,
    model: String,
}

impl Cloud {
    fn of(kept: &Value) -> Self {
        let or = |name: &str, default: &str| {
            kept[name]
                .as_str()
                .filter(|value| !value.is_empty())
                .unwrap_or(default)
                .to_owned()
        };
        Self {
            base: or("baseUrl", "https://api.openai.com/v1"),
            key: or("apiKey", ""),
            model: or("model", "gpt-4o-mini-transcribe"),
        }
    }
}

/// `speech/configure`: what is given is kept, trimmed; given empty, it is as
/// if never set.
fn configure(home: &Path, request: &Value) -> Result<(), String> {
    let mut kept = kept(home);
    for name in ["baseUrl", "model", "apiKey", "terms"] {
        let Some(value) = request[name].as_str() else {
            continue;
        };
        let value = value.trim();
        if name == "baseUrl"
            && !value.is_empty()
            && !value.starts_with("https://")
            && !value.starts_with("http://")
        {
            return Err("The address must begin with https:// or http://".into());
        }
        if value.chars().any(char::is_control) {
            return Err(format!("{name} cannot hold a line break"));
        }
        if value.is_empty() {
            if let Some(fields) = kept.as_object_mut() {
                fields.remove(name);
            }
        } else {
            kept[name] = json!(value);
        }
    }
    // Written as the service's other files are: for the person alone to read.
    crate::state::write(
        home,
        "speech.json",
        &serde_json::to_vec_pretty(&kept).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    // A model told its terms when it loaded is loaded again for new ones.
    LIVE.with(|live| {
        let live = &mut *live.borrow_mut();
        let terms = kept["terms"].as_str().unwrap_or_default();
        if live.dictation.is_none()
            && live
                .worker
                .as_ref()
                .is_some_and(|worker| worker.told && worker.terms != terms)
        {
            live.worker = None;
        }
    });
    Ok(())
}

/// The samples as a WAV file's bytes.
fn wav(pcm: &[u8]) -> Vec<u8> {
    let rate = SAMPLE_RATE as u32;
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// A value of curl's config file, quoted.
fn quoted(value: &str) -> String {
    let value: String = value.chars().filter(|c| !c.is_control()).collect();
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// What curl is told for a recording at `file`, on its input (the key is
/// not among its arguments, which any process on the host can read).
fn asking(cloud: &Cloud, terms: &str, file: &Path, seconds: u64) -> String {
    let url = format!("{}/audio/transcriptions", cloud.base.trim_end_matches('/'));
    // The file's name is quoted for curl's form too: a `;` or `,` in it would end it.
    let named = file
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    let mut config = format!(
        "url = {}\nheader = {}\nform = {}\nform-string = {}\nform-string = \"response_format=json\"\n",
        quoted(&url),
        quoted(&format!("Authorization: Bearer {}", cloud.key)),
        quoted(&format!(
            "file=@\"{named}\";type=audio/wav;filename=dictation.wav"
        )),
        quoted(&format!("model={}", cloud.model)),
    );
    if !terms.is_empty() {
        config.push_str(&format!(
            "form-string = {}\n",
            quoted(&format!("prompt={terms}"))
        ));
    }
    config.push_str(&format!(
        "silent\nshow-error\nmax-time = {}\nwrite-out = \"\\n%{{http_code}}\"\n",
        60 + seconds
    ));
    config
}

/// What the cloud service answered (its body and status), as text or as
/// what to tell the person.
fn answered(body: &str, status: &str) -> Result<String, String> {
    let json: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if status == "200" {
        return json["text"]
            .as_str()
            .map(|text| text.trim().to_owned())
            .ok_or_else(|| "The speech service's answer could not be read".into());
    }
    let said = json
        .pointer("/error/message")
        .or_else(|| json.get("message"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| body.trim().chars().take(200).collect());
    Err(match status {
        "401" | "403" => format!("The speech service refused the API key: {said}"),
        "000" | "" => "Could not reach the speech service".into(),
        _ => format!("The speech service answered {status}: {said}"),
    })
}

/// The recording (16-bit samples) made text by the cloud service.
async fn transcribe(home: &Path, pcm: &[u8]) -> Result<String, String> {
    let kept = kept(home);
    let cloud = Cloud::of(&kept);
    if cloud.key.is_empty() {
        return Err("The speech service has no API key yet".into());
    }
    let mut file = tempfile::Builder::new()
        .prefix("aries-dictation-")
        .suffix(".wav")
        .tempfile()
        .map_err(|error| error.to_string())?;
    file.write_all(&wav(pcm))
        .map_err(|error| error.to_string())?;
    file.flush().map_err(|error| error.to_string())?;
    let seconds = (pcm.len() / 2 / SAMPLE_RATE as usize) as u64;
    let config = asking(
        &cloud,
        kept["terms"].as_str().unwrap_or_default(),
        file.path(),
        seconds,
    );
    let mut child = Command::new("curl")
        .args(["--config", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("Could not run curl: {error}"))?;
    if let Some(mut input) = child.stdin.take() {
        input
            .write_all(config.as_bytes())
            .await
            .map_err(|error| error.to_string())?;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|error| error.to_string())?;
    let out = String::from_utf8_lossy(&output.stdout);
    let (body, status) = out.rsplit_once('\n').unwrap_or((&out, ""));
    answered(body, status.trim()).map_err(|error| {
        let why = String::from_utf8_lossy(&output.stderr);
        match why.trim() {
            "" => error,
            why if status.trim() == "000" || status.is_empty() => format!("{error}: {why}"),
            _ => error,
        }
    })
}

/// The process a model runs in (`worker`), from here.
struct Worker {
    /// Which of the processes started since the service did.
    generation: u64,
    model: &'static str,
    terms: String,
    /// Whether the model was told the terms (Qwen3-ASR is).
    told: bool,
    /// Killed when this goes.
    _child: Child,
    frames: mpsc::UnboundedSender<Vec<u8>>,
    used: Instant,
}

/// Where a dictation's audio goes.
enum To {
    Model { generation: u64, n: u32 },
    Cloud { audio: Vec<u8> },
}

/// The dictation going on.
struct Dictation {
    id: String,
    /// Tells its client (`speech/text`, `speech/error`).
    push: Rc<dyn Fn(Value)>,
    to: To,
    texts: Vec<String>,
    samples: usize,
    heard: Instant,
    /// Asked to finish: told here when all was said.
    done: Option<oneshot::Sender<Result<(), String>>>,
    /// Why it cannot go on, for the finish that is asked later.
    failed: Option<String>,
}

#[derive(Default)]
struct Live {
    worker: Option<Worker>,
    dictation: Option<Dictation>,
    generations: u64,
    dictations: u32,
}

thread_local! {
    /// The service runs on one thread: so does all of this.
    static LIVE: RefCell<Live> = RefCell::default();
}

impl Dictation {
    /// It cannot go on: its finish is answered so, or its client told now.
    fn fail(&mut self, error: &str) {
        match self.done.take() {
            Some(done) => {
                let _ = done.send(Err(error.to_owned()));
            }
            None => {
                self.failed = Some(error.to_owned());
                (self.push)(envelope(
                    "speech/error",
                    json!({"id":self.id,"error":error}),
                ));
            }
        }
    }
}

/// A line the worker of `generation` wrote.
fn said(generation: u64, line: &str) {
    let Ok(line) = serde_json::from_str::<Value>(line) else {
        return;
    };
    LIVE.with(|live| {
        let live = &mut *live.borrow_mut();
        let Some(dictation) = live.dictation.as_mut() else {
            return;
        };
        let To::Model { generation: of, n } = dictation.to else {
            return;
        };
        if of != generation {
            return;
        }
        if let Some(error) = line["fatal"].as_str() {
            return dictation.fail(error);
        }
        if line["n"].as_u64() != Some(n as u64) {
            return;
        }
        if let Some(text) = line["text"].as_str() {
            dictation.texts.push(text.to_owned());
            (dictation.push)(envelope(
                "speech/text",
                json!({"id":dictation.id,"text":text}),
            ));
        } else if let Some(text) = line["partial"].as_str() {
            (dictation.push)(envelope(
                "speech/partial",
                json!({"id":dictation.id,"text":text}),
            ));
        } else if line["done"] == true
            && let Some(done) = dictation.done.take()
        {
            let _ = done.send(Ok(()));
        }
    })
}

/// The worker of `generation` is gone (let go, or fallen).
fn gone(generation: u64) {
    LIVE.with(|live| {
        let live = &mut *live.borrow_mut();
        if live
            .worker
            .as_ref()
            .is_some_and(|worker| worker.generation == generation)
        {
            live.worker = None;
        }
        if let Some(dictation) = live.dictation.as_mut()
            && matches!(dictation.to, To::Model { generation: of, .. } if of == generation)
        {
            dictation.fail("The speech model stopped");
        }
    })
}

/// Lets the worker of `generation` go a while after its last dictation, and
/// with it a dictation its client left behind.
async fn watch(generation: u64) {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let over = LIVE.with(|live| {
            let live = &mut *live.borrow_mut();
            let Some(worker) = live.worker.as_ref().filter(|worker| worker.generation == generation) else {
                return true;
            };
            let busy = live
                .dictation
                .as_ref()
                .is_some_and(|dictation| matches!(dictation.to, To::Model { generation: of, .. } if of == generation));
            if busy {
                let left = live
                    .dictation
                    .as_ref()
                    .is_some_and(|dictation| dictation.done.is_none() && dictation.heard.elapsed() >= LEFT);
                if left {
                    live.dictation = None;
                    live.worker = None;
                }
                left
            } else if worker.used.elapsed() >= KEPT {
                live.worker = None;
                true
            } else {
                false
            }
        });
        if over {
            return;
        }
    }
}

/// A worker for `model`, started.
fn start(
    home: &Path,
    model: &'static Model,
    terms: &str,
    generation: u64,
) -> Result<Worker, String> {
    let program = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut child = Command::new(program)
        .arg("speech-worker")
        .arg("--home")
        .arg(home)
        .args(["--model", model.id, "--terms", terms])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // What the model's library says of itself goes to the service's log.
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("Could not start the speech model: {error}"))?;
    let (mut input, output) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
    let (frames, mut waiting) = mpsc::unbounded_channel::<Vec<u8>>();
    tokio::task::spawn_local(async move {
        while let Some(frame) = waiting.recv().await {
            if input.write_all(&frame).await.is_err() {
                break;
            }
        }
    });
    tokio::task::spawn_local(async move {
        let mut lines = BufReader::new(output).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            said(generation, &line);
        }
        gone(generation);
    });
    tokio::task::spawn_local(watch(generation));
    Ok(Worker {
        generation,
        model: model.id,
        terms: terms.to_owned(),
        told: model.id == "qwen3-asr",
        _child: child,
        frames,
        used: Instant::now(),
    })
}

/// A dictation begun on `model`: its worker (the one there, or a new one)
/// and its number there.
fn begin(home: &Path, live: &mut Live, model: &'static Model) -> Result<To, String> {
    if !ready(home, model) {
        return Err(format!("{} is not downloaded", model.name));
    }
    let terms = kept(home)["terms"].as_str().unwrap_or_default().to_owned();
    let fits = live.worker.as_ref().is_some_and(|worker| {
        worker.model == model.id
            && (!worker.told || worker.terms == terms)
            && !worker.frames.is_closed()
    });
    if !fits {
        // One model in memory at a time: the other goes first.
        live.worker = None;
        live.generations += 1;
        live.worker = Some(start(home, model, &terms, live.generations)?);
    }
    live.dictations += 1;
    let n = live.dictations;
    let worker = live.worker.as_mut().unwrap();
    worker.used = Instant::now();
    let _ = worker
        .frames
        .send(worker::frame(worker::START, &n.to_le_bytes()));
    Ok(To::Model {
        generation: worker.generation,
        n,
    })
}

/// What is asked of a dictation as it goes on, answered (or not) at once
/// and in the order asked: `speech/start`, `speech/audio`, `speech/abort`.
/// `push` tells the client what comes of it later.
pub fn live(
    home: &Path,
    request: &Value,
    push: impl Fn(Value) + 'static,
) -> Option<Result<Value, String>> {
    let id = request["id"].as_str().unwrap_or_default();
    LIVE.with(|live| {
        let live = &mut *live.borrow_mut();
        match request["type"].as_str().unwrap_or_default() {
            "speech/start" => Some((|| {
                if id.is_empty() {
                    return Err("A dictation needs an id".to_owned());
                }
                if let Some(mut before) = live.dictation.take() {
                    before.fail("Another dictation began");
                }
                let to = match request["engine"].as_str().unwrap_or_default() {
                    "cloud" => {
                        if Cloud::of(&kept(home)).key.is_empty() {
                            return Err("The speech service has no API key yet".into());
                        }
                        To::Cloud { audio: Vec::new() }
                    }
                    engine => begin(home, live, model(engine)?)?,
                };
                live.dictation = Some(Dictation {
                    id: id.to_owned(),
                    push: Rc::new(push),
                    to,
                    texts: Vec::new(),
                    samples: 0,
                    heard: Instant::now(),
                    done: None,
                    failed: None,
                });
                Ok(envelope(
                    "speech/start/response",
                    json!({"requestId":request["requestId"],"id":id}),
                ))
            })()),
            "speech/audio" => {
                let dictation = live
                    .dictation
                    .as_mut()
                    .filter(|dictation| dictation.id == id && dictation.done.is_none())?;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(request["audio"].as_str().unwrap_or_default())
                    .ok()?;
                // Past the longest a dictation may be, no more is heard.
                if dictation.samples + bytes.len() / 2 > LONGEST {
                    return None;
                }
                dictation.samples += bytes.len() / 2;
                dictation.heard = Instant::now();
                match &mut dictation.to {
                    To::Cloud { audio } => audio.extend_from_slice(&bytes[..bytes.len() & !1]),
                    To::Model { generation, .. } => {
                        if let Some(worker) = live
                            .worker
                            .as_mut()
                            .filter(|worker| worker.generation == *generation)
                        {
                            worker.used = Instant::now();
                            let _ = worker.frames.send(worker::frame(worker::AUDIO, &bytes));
                        }
                    }
                }
                None
            }
            "speech/abort" => {
                if live
                    .dictation
                    .as_ref()
                    .is_some_and(|dictation| dictation.id == id)
                {
                    live.dictation = None;
                }
                None
            }
            _ => Some(Err("Unknown request".into())),
        }
    })
}

/// How a dictation asked to finish goes on from there.
enum Ending {
    /// The model says the rest: told when it has.
    Said(oneshot::Receiver<Result<(), String>>, u64),
    /// The cloud service is asked for all of it.
    Sent(Vec<u8>),
}

/// `speech/finish`: the whole of what was said, once it all was.
async fn finish(home: &Path, id: &str) -> Result<String, String> {
    let ending = LIVE.with(|live| {
        let live = &mut *live.borrow_mut();
        let Some(dictation) = live
            .dictation
            .as_mut()
            .filter(|dictation| dictation.id == id)
        else {
            return Err("No such dictation".to_owned());
        };
        if let Some(error) = dictation.failed.take() {
            live.dictation = None;
            return Err(error);
        }
        let seconds = (dictation.samples / SAMPLE_RATE as usize) as u64;
        match &mut dictation.to {
            To::Cloud { audio } => Ok(Ending::Sent(std::mem::take(audio))),
            To::Model { generation, .. } => {
                let Some(worker) = live
                    .worker
                    .as_ref()
                    .filter(|worker| worker.generation == *generation)
                else {
                    live.dictation = None;
                    return Err("The speech model stopped".into());
                };
                let (done, told) = oneshot::channel();
                dictation.done = Some(done);
                let _ = worker.frames.send(worker::frame(worker::FINISH, &[]));
                Ok(Ending::Said(told, seconds))
            }
        }
    })?;
    // The dictation, if it is still this one (another may have begun since).
    let take = || {
        LIVE.with(|live| {
            let live = &mut *live.borrow_mut();
            if let Some(worker) = live.worker.as_mut() {
                worker.used = Instant::now();
            }
            live.dictation.take_if(|dictation| dictation.id == id)
        })
    };
    match ending {
        Ending::Said(told, seconds) => {
            // Loading the model, and making text of what is left: a slow
            // computer is given time, a model that hangs is not waited on.
            let result = tokio::time::timeout(Duration::from_secs(90 + seconds * 2), told).await;
            let dictation = take();
            match result {
                Ok(Ok(Ok(()))) => Ok(join(
                    dictation
                        .map(|dictation| dictation.texts)
                        .unwrap_or_default(),
                )),
                Ok(Ok(Err(error))) => Err(error),
                Ok(Err(_)) => Err("Another dictation began".into()),
                Err(_) => {
                    LIVE.with(|live| live.borrow_mut().worker = None);
                    Err("The speech model took too long".into())
                }
            }
        }
        Ending::Sent(audio) => {
            // Under a third of a second nothing was said.
            let text = if audio.len() < SAMPLE_RATE as usize * 2 * 3 / 10 {
                Ok(String::new())
            } else {
                transcribe(home, &audio).await
            };
            let dictation = take();
            let text = text?;
            if let Some(dictation) = dictation.filter(|_| !text.is_empty()) {
                (dictation.push)(envelope("speech/text", json!({"id":id,"text":text})));
            }
            Ok(text)
        }
    }
}

/// The pieces' text in order: a space between two only where both sides are
/// Latin letters or digits ("composer" "and" → "composer and", "你好" "世界" → "你好世界").
fn join(texts: impl IntoIterator<Item = String>) -> String {
    let mut out = String::new();
    for text in texts {
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let latin = |c: Option<char>| {
            c.is_some_and(|c| c.is_ascii_alphanumeric() || c.is_ascii_punctuation())
        };
        if latin(out.chars().last()) && latin(text.chars().next()) {
            out.push(' ');
        }
        out.push_str(text);
    }
    out
}

/// What a client asks of dictation here that may take a while (`speech/…`).
pub async fn handle(home: PathBuf, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    let id = request["model"].as_str().unwrap_or_default();
    let mut payload = match kind {
        "speech/status" => status(&home),
        "speech/configure" => {
            configure(&home, request)?;
            status(&home)
        }
        "speech/download" => {
            let model = model(id)?;
            let running = DOWNLOADS.lock().unwrap().iter().any(|(other, download)| {
                *other == model.id && matches!(download, Download::Running { .. })
            });
            if !running && !ready(&home, model) {
                let task_home = home.clone();
                let task = tokio::task::spawn_local(async move {
                    let result = download(task_home, model).await;
                    set_download(model.id, result.err().map(Download::Failed));
                });
                set_download(
                    model.id,
                    Some(Download::Running {
                        abort: task.abort_handle(),
                        unpacking: false,
                    }),
                );
            }
            status(&home)
        }
        "speech/cancel" => {
            let model = model(id)?;
            if let Some(Download::Running { abort, .. }) = DOWNLOADS
                .lock()
                .unwrap()
                .iter()
                .find(|(other, _)| *other == model.id)
                .map(|(_, download)| download)
            {
                abort.abort();
            }
            set_download(model.id, None);
            let dir = folder(&home);
            let _ = fs::remove_file(dir.join(format!("{}.tar.bz2.part", model.archive)));
            let _ = fs::remove_dir_all(dir.join(format!(".{}.unpacking", model.archive)));
            status(&home)
        }
        "speech/remove" => {
            let model = model(id)?;
            LIVE.with(|live| {
                let live = &mut *live.borrow_mut();
                if live
                    .worker
                    .as_ref()
                    .is_some_and(|worker| worker.model == model.id)
                {
                    live.worker = None;
                }
            });
            set_download(model.id, None);
            fs::remove_dir_all(folder(&home).join(model.archive))
                .or_else(|error| {
                    if error.kind() == std::io::ErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(error)
                    }
                })
                .map_err(|error| error.to_string())?;
            status(&home)
        }
        "speech/finish" => {
            let id = request["id"].as_str().unwrap_or_default();
            let started = Instant::now();
            let text = finish(&home, id).await?;
            json!({"id":id,"text":text,"ms":started.elapsed().as_millis() as u64})
        }
        _ => return Err(format!("Unknown request {kind}")),
    };
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&format!("{kind}/response"), payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_pieces_with_a_space_only_between_latin_words() {
        assert_eq!(join(["你好。".into(), "世界".into()]), "你好。世界");
        assert_eq!(join(["run the".into(), "tests".into()]), "run the tests");
        assert_eq!(
            join(["Run it.".into(), "Then stop.".into()]),
            "Run it. Then stop."
        );
        assert_eq!(
            join(["改一下 composer".into(), "。".into()]),
            "改一下 composer。"
        );
        assert_eq!(join(["".into(), " ok ".into()]), "ok");
    }

    #[test]
    fn every_model_is_found_by_its_id() {
        for each in MODELS {
            assert_eq!(model(each.id).unwrap().archive, each.archive);
        }
        assert!(model("whisper").is_err());
    }

    #[test]
    fn a_home_without_models_has_none_ready_and_the_cloud_as_it_comes() {
        let home = tempfile::tempdir().unwrap();
        let status = status(home.path());
        let states: Vec<&str> = status["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|model| model["state"].as_str().unwrap())
            .collect();
        assert_eq!(states, vec!["absent"; MODELS.len()]);
        assert_eq!(
            status["cloud"],
            json!({"baseUrl":"https://api.openai.com/v1","model":"gpt-4o-mini-transcribe","hasKey":false})
        );
    }

    #[test]
    fn the_cloud_is_kept_as_set_and_its_key_told_to_no_one() {
        let home = tempfile::tempdir().unwrap();
        configure(
            home.path(),
            &json!({"baseUrl":" https://api.groq.com/openai/v1/ ","model":"whisper-large-v3-turbo","apiKey":"gsk-secret","terms":"oxfmt, Aries"}),
        )
        .unwrap();
        let told = status(home.path());
        assert_eq!(
            told["cloud"],
            json!({"baseUrl":"https://api.groq.com/openai/v1/","model":"whisper-large-v3-turbo","hasKey":true})
        );
        assert_eq!(told["terms"], "oxfmt, Aries");
        assert!(!told.to_string().contains("gsk-secret"));
        // Given empty: as if never set. Not given: left as it is.
        configure(home.path(), &json!({"apiKey":"","model":""})).unwrap();
        let told = status(home.path());
        assert_eq!(told["cloud"]["hasKey"], false);
        assert_eq!(told["cloud"]["model"], "gpt-4o-mini-transcribe");
        assert_eq!(told["cloud"]["baseUrl"], "https://api.groq.com/openai/v1/");
        assert!(configure(home.path(), &json!({"baseUrl":"ftp://x"})).is_err());
        assert!(configure(home.path(), &json!({"apiKey":"a\nb"})).is_err());
    }

    #[test]
    fn curl_is_told_the_recording_the_model_and_the_key_on_its_input() {
        let cloud = Cloud {
            base: "https://api.example.com/v1/".into(),
            key: "sk-\"quoted\"".into(),
            model: "gpt-4o-mini-transcribe".into(),
        };
        let config = asking(&cloud, "oxfmt, \"Aries\"", Path::new("/tmp/a b;c.wav"), 12);
        assert!(config.contains("url = \"https://api.example.com/v1/audio/transcriptions\"\n"));
        assert!(config.contains("header = \"Authorization: Bearer sk-\\\"quoted\\\"\"\n"));
        assert!(config.contains(
            "form = \"file=@\\\"/tmp/a b;c.wav\\\";type=audio/wav;filename=dictation.wav\"\n"
        ));
        assert!(config.contains("form-string = \"model=gpt-4o-mini-transcribe\"\n"));
        assert!(config.contains("form-string = \"prompt=oxfmt, \\\"Aries\\\"\"\n"));
        assert!(config.contains("max-time = 72\n"));
        assert!(!asking(&cloud, "", Path::new("/tmp/a.wav"), 0).contains("prompt"));
    }

    #[test]
    fn the_cloud_s_answer_is_its_text_or_why_not() {
        assert_eq!(answered("{\"text\":\" 你好 \"}", "200").unwrap(), "你好");
        assert!(answered("<html>", "200").is_err());
        assert_eq!(
            answered("{\"error\":{\"message\":\"Incorrect API key\"}}", "401").unwrap_err(),
            "The speech service refused the API key: Incorrect API key"
        );
        assert_eq!(
            answered("{\"message\":\"no such model\"}", "404").unwrap_err(),
            "The speech service answered 404: no such model"
        );
        assert_eq!(
            answered("", "000").unwrap_err(),
            "Could not reach the speech service"
        );
    }

    #[test]
    fn a_recording_is_a_wav_file() {
        let file = wav(&[1, 2, 3, 4]);
        assert_eq!(&file[..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(file[4..8].try_into().unwrap()), 40);
        assert_eq!(u32::from_le_bytes(file[24..28].try_into().unwrap()), 16_000);
        assert_eq!(&file[44..], &[1, 2, 3, 4]);
    }
}
