// The process a model runs in (`aries-service speech-worker --model …`):
// the service starts one when dictation begins and lets it go a minute
// after the last, so that what the model takes of memory (half a gigabyte
// and more) is given back whole, and the service stays as small as it was.
//
// It hears a dictation as it is recorded and writes what was said as each
// stretch of speech ends: the recording is cut where the speaker pauses
// (Silero VAD), each piece made text at once. While a stretch goes on, what
// it makes of it so far is written every third of a second or so (as often
// as the model keeps up with), to be shown and then replaced: the speaker
// sees the words come without having to pause.
//
// In, on its input, frames of a kind (a byte), a length (four, little-endian)
// and that many bytes: `S` begins a dictation (its number), `A` is audio
// (16-bit little-endian samples at 16 kHz), `F` ends the dictation.
// Out, a line of JSON each: `{"ready":true}` once the model is loaded,
// `{"n":…,"text":…}` for a piece, `{"n":…,"partial":…}` for the piece being
// said as far as it goes (empty: there is none after all),
// `{"n":…,"done":true}` when a dictation ended has no more to say,
// `{"fatal":…}` when the model could not load.

use super::{Model, SAMPLE_RATE, VAD, folder, model};
use serde_json::json;
use sherpa_onnx::{
    OfflineQwen3ASRModelConfig, OfflineRecognizer, OfflineRecognizerConfig,
    OfflineSenseVoiceModelConfig, SileroVadModelConfig, VadModelConfig, VoiceActivityDetector,
};
use std::{
    io::{self, Read},
    path::Path,
    sync::mpsc,
    time::{Duration, Instant},
};

pub const START: u8 = b'S';
pub const AUDIO: u8 = b'A';
pub const FINISH: u8 = b'F';

/// A frame as the worker reads it.
pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// The threads a model computes on: the fast cores where the processor has
/// two kinds, at most eight (a sentence takes a third of the time on eight
/// that it does on two).
fn threads() -> i32 {
    let all = std::thread::available_parallelism().map_or(4, |n| n.get());
    let fast = std::process::Command::new("sysctl")
        .args(["-n", "hw.perflevel0.physicalcpu"])
        .output()
        .ok()
        .and_then(|output| {
            String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse::<usize>()
                .ok()
        })
        .unwrap_or(0);
    fast.max(all / 2).clamp(1, 8) as i32
}

/// The model in memory. `terms`: words it is told to expect (comma-separated;
/// Qwen3-ASR's hotwords).
pub fn load(home: &Path, model: &Model, terms: &str) -> Result<OfflineRecognizer, String> {
    let dir = folder(home).join(model.archive);
    let path = |name: &str| Some(dir.join(name).to_string_lossy().into_owned());
    let mut config = OfflineRecognizerConfig::default();
    match model.id {
        "sense-voice" => {
            config.model_config.sense_voice = OfflineSenseVoiceModelConfig {
                model: path("model.int8.onnx"),
                language: Some("auto".into()),
                use_itn: true,
            };
            config.model_config.tokens = path("tokens.txt");
        }
        "qwen3-asr" => {
            config.model_config.qwen3_asr = OfflineQwen3ASRModelConfig {
                conv_frontend: path("conv_frontend.onnx"),
                encoder: path("encoder.int8.onnx"),
                decoder: path("decoder.int8.onnx"),
                tokenizer: path("tokenizer"),
                // A piece is at most 20 seconds: its sound and what is said in it.
                max_total_len: 1024,
                max_new_tokens: 512,
                hotwords: (!terms.trim().is_empty()).then(|| terms.trim().to_owned()),
                ..Default::default()
            };
            config.model_config.tokens = Some(String::new());
        }
        _ => return Err(format!("No speech model {}", model.id)),
    }
    config.model_config.provider = Some("cpu".into());
    config.model_config.num_threads = threads();
    OfflineRecognizer::create(&config).ok_or_else(|| format!("Could not load {}", model.name))
}

/// What is said in a piece of a recording.
pub fn text(recognizer: &OfflineRecognizer, piece: &[f32]) -> String {
    let stream = recognizer.create_stream();
    stream.accept_waveform(SAMPLE_RATE, piece);
    recognizer.decode(&stream);
    stream
        .get_result()
        .map(|result| result.text.trim().to_owned())
        .unwrap_or_default()
}

/// 16-bit little-endian samples as floats in [-1, 1].
pub fn floats(bytes: &[u8]) -> Vec<f32> {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| i16::from_le_bytes(*pair) as f32 / 32768.0)
        .collect()
}

/// A stretch of speech (`start` to `end`, in samples) with a margin each
/// side, within the recording: the detector hears a word's first sound late.
fn around(start: usize, end: usize, length: usize) -> (usize, usize) {
    let margin = SAMPLE_RATE as usize * 3 / 10;
    (start.saturating_sub(margin), (end + margin).min(length))
}

/// A piece of the recording, with a quarter of a second of quiet each side.
fn padded(samples: &[f32]) -> Vec<f32> {
    let quiet = SAMPLE_RATE as usize / 4;
    let mut out = vec![0.0; quiet];
    out.extend_from_slice(samples);
    out.extend(std::iter::repeat_n(0.0, quiet));
    out
}

/// What a piece still being said reads as, without the full stop the model
/// ends everything with: the sentence is not over.
pub fn unfinished(text: &str) -> &str {
    text.trim_end_matches(['。', '.', '，', ',', '！', '!', '？', '?', ' '])
}

/// A dictation as it is heard: the pieces to make text of, each as soon as
/// the speaker pauses after it (or has spoken 20 seconds on end), and the
/// one being said, as far as it goes.
pub struct Hearing {
    vad: VoiceActivityDetector,
    heard: Vec<f32>,
    /// Whether any speech was found yet.
    said: bool,
    /// Where the last piece ended.
    ended: usize,
    /// Where what is being said began, while something is.
    began: Option<usize>,
    /// How much was heard when what is being said was last made text.
    told: usize,
}

impl Hearing {
    pub fn new(home: &Path) -> Result<Self, String> {
        let config = VadModelConfig {
            silero_vad: SileroVadModelConfig {
                model: Some(folder(home).join(VAD.0).to_string_lossy().into_owned()),
                threshold: 0.4,
                // A pause this long ends a piece: shorter, and a sentence
                // is cut where one only draws breath.
                min_silence_duration: 0.6,
                min_speech_duration: 0.2,
                window_size: 512,
                max_speech_duration: 20.0,
            },
            sample_rate: SAMPLE_RATE,
            num_threads: 1,
            provider: Some("cpu".into()),
            ..Default::default()
        };
        let vad = VoiceActivityDetector::create(&config, 60.0)
            .ok_or("Could not load the voice activity detector")?;
        Ok(Self {
            vad,
            heard: Vec::new(),
            said: false,
            ended: 0,
            began: None,
            told: 0,
        })
    }

    fn pieces(&mut self) -> Vec<Vec<f32>> {
        let mut pieces = Vec::new();
        while let Some(segment) = self.vad.front() {
            let start = segment.start().max(0) as usize;
            let end = start + segment.samples().len();
            drop(segment);
            self.vad.pop();
            self.ended = end.min(self.heard.len());
            self.began = None;
            let (from, to) = around(start, end, self.heard.len());
            if from < to {
                pieces.push(padded(&self.heard[from..to]));
                self.said = true;
            }
        }
        pieces
    }

    /// More of the recording: the pieces that ended in it.
    pub fn hear(&mut self, samples: &[f32]) -> Vec<Vec<f32>> {
        self.heard.extend_from_slice(samples);
        self.vad.accept_waveform(samples);
        let pieces = self.pieces();
        if !self.vad.detected() {
            self.began = None;
        } else if self.began.is_none() {
            // The detector says so a fifth of a second and two of its
            // windows into the speech; and a margin, as a piece has.
            let back = SAMPLE_RATE as usize / 5 + 1024;
            let from = around(self.heard.len().saturating_sub(back), 0, 0).0;
            self.began = Some(from.max(self.ended));
            self.told = self.heard.len();
        }
        pieces
    }

    /// What is being said, as far as it goes, when enough was said since it
    /// was last asked for: a third of a second, or three times what making
    /// text of it `took` (a slow model is asked less often, and never falls
    /// behind the speaker).
    pub fn going(&mut self, took: Duration) -> Option<Vec<f32>> {
        let from = self.began?;
        let step = (took.as_secs_f32() * 3.0).max(0.3) * SAMPLE_RATE as f32;
        if ((self.heard.len() - self.told) as f32) < step {
            return None;
        }
        self.told = self.heard.len();
        Some(padded(&self.heard[from..]))
    }

    /// The recording is over: what was being said when it ended. A short
    /// one the detector found nothing in is tried whole: a word said
    /// softly is still a word.
    pub fn end(mut self) -> Vec<Vec<f32>> {
        self.vad.flush();
        let mut pieces = self.pieces();
        let second = SAMPLE_RATE as usize;
        if !self.said && self.heard.len() >= second * 3 / 10 && self.heard.len() <= 20 * second {
            pieces.push(padded(&self.heard));
        }
        pieces
    }
}

/// Reads frames from the input until it closes.
fn frames(to: mpsc::Sender<(u8, Vec<u8>)>) {
    let mut input = io::stdin().lock();
    loop {
        let mut head = [0u8; 5];
        if input.read_exact(&mut head).is_err() {
            return;
        }
        let length = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
        // No frame is this long: the input is not what it should be.
        if length > 64 << 20 {
            return;
        }
        let mut payload = vec![0u8; length];
        if input.read_exact(&mut payload).is_err() || to.send((head[0], payload)).is_err() {
            return;
        }
    }
}

/// The worker: runs until its input closes (the service let it go, or is gone).
pub fn run(home: &Path, id: &str, terms: &str) -> Result<(), String> {
    let model = model(id)?;
    // Frames are read while the model loads: what is said meanwhile waits.
    let (to, from) = mpsc::channel();
    std::thread::spawn(move || frames(to));
    let recognizer = match load(home, model, terms) {
        Ok(recognizer) => recognizer,
        Err(error) => {
            println!("{}", json!({ "fatal": error }));
            return Err(error);
        }
    };
    println!("{}", json!({"ready":true}));
    let mut dictation: Option<(u32, Hearing)> = None;
    let say = |n: u32, pieces: Vec<Vec<f32>>| {
        for piece in pieces {
            let text = text(&recognizer, &piece);
            if text.is_empty() {
                // Nothing after all: what was shown of it goes.
                println!("{}", json!({"n":n,"partial":""}));
            } else {
                println!("{}", json!({"n":n,"text":text}));
            }
        }
    };
    // What the last piece being said took to make text of.
    let mut took = Duration::ZERO;
    for (kind, payload) in from {
        match kind {
            START => {
                let n = payload
                    .as_chunks::<4>()
                    .0
                    .first()
                    .map_or(0, |bytes| u32::from_le_bytes(*bytes));
                dictation = match Hearing::new(home) {
                    Ok(hearing) => Some((n, hearing)),
                    Err(error) => {
                        println!("{}", json!({ "fatal": error }));
                        return Err(error);
                    }
                };
            }
            AUDIO => {
                if let Some((n, hearing)) = &mut dictation {
                    let pieces = hearing.hear(&floats(&payload));
                    say(*n, pieces);
                    if let Some(piece) = hearing.going(took) {
                        let started = Instant::now();
                        let text = text(&recognizer, &piece);
                        took = started.elapsed();
                        println!("{}", json!({"n":n,"partial":unfinished(&text)}));
                    }
                }
            }
            FINISH => {
                if let Some((n, hearing)) = dictation.take() {
                    say(n, hearing.end());
                    println!("{}", json!({"n":n,"done":true}));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_carry_their_kind_and_length() {
        assert_eq!(frame(AUDIO, &[1, 2, 3]), vec![b'A', 3, 0, 0, 0, 1, 2, 3]);
        assert_eq!(frame(FINISH, &[]), vec![b'F', 0, 0, 0, 0]);
    }

    #[test]
    fn reads_little_endian_samples() {
        assert_eq!(floats(&[0x00, 0x40, 0x00, 0xc0, 0x7f]), vec![0.5, -0.5]);
    }

    #[test]
    fn a_piece_being_said_does_not_end_yet() {
        assert_eq!(unfinished("把状态挪到这里。"), "把状态挪到这里");
        assert_eq!(unfinished("Run the tests, "), "Run the tests");
        assert_eq!(unfinished("v1.2 是吗？"), "v1.2 是吗");
        assert_eq!(unfinished("。"), "");
    }

    #[test]
    fn a_piece_has_a_margin_each_side_within_the_recording() {
        let s = SAMPLE_RATE as usize;
        assert_eq!(around(s, 3 * s, 10 * s), (s * 7 / 10, 3 * s + s * 3 / 10));
        assert_eq!(around(0, s, s), (0, s));
        assert_eq!(padded(&[1.0]).len(), s / 2 + 1);
    }
}

/// A model downloaded and tried on recordings, by hand, each heard a quarter
/// of a second at a time as the worker hears it:
/// `ARIES_SPEECH_TEST_HOME=… ARIES_SPEECH_TEST_WAV=a.wav,b.wav
/// [ARIES_SPEECH_TEST_MODEL=qwen3-asr] [ARIES_SPEECH_TEST_TERMS=oxfmt,…]
/// cargo test -p aries-service --release speech::worker::tried -- --ignored --nocapture`
/// (16 kHz mono WAV files).
#[cfg(test)]
mod tried {
    use super::*;
    use std::path::PathBuf;

    #[test]
    #[ignore = "downloads a model"]
    fn on_recordings() {
        let home = PathBuf::from(std::env::var("ARIES_SPEECH_TEST_HOME").unwrap());
        let id = std::env::var("ARIES_SPEECH_TEST_MODEL").unwrap_or_else(|_| "sense-voice".into());
        let terms = std::env::var("ARIES_SPEECH_TEST_TERMS").unwrap_or_default();
        let model = model(&id).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime
            .block_on(super::super::download(home.clone(), model))
            .unwrap();
        let started = Instant::now();
        let recognizer = load(&home, model, &terms).unwrap();
        eprintln!(
            "{} loaded in {:?}, {} threads",
            model.name,
            started.elapsed(),
            threads()
        );
        for wav in std::env::var("ARIES_SPEECH_TEST_WAV").unwrap().split(',') {
            let wave = sherpa_onnx::Wave::read(wav).unwrap();
            assert_eq!(wave.sample_rate(), SAMPLE_RATE);
            let started = Instant::now();
            let mut hearing = Hearing::new(&home).unwrap();
            let mut texts = Vec::new();
            let (mut took, mut spent, mut partials) = (Duration::ZERO, Duration::ZERO, 0);
            for chunk in wave.samples().chunks(1024) {
                for piece in hearing.hear(chunk) {
                    texts.push(text(&recognizer, &piece));
                }
                if let Some(piece) = hearing.going(took) {
                    let began = Instant::now();
                    let so_far = text(&recognizer, &piece);
                    took = began.elapsed();
                    spent += took;
                    partials += 1;
                    if std::env::var("ARIES_SPEECH_TEST_PARTIALS").is_ok() {
                        eprintln!(
                            "  {:.1}s ({:.1}s of it, {took:?}): {}",
                            hearing.heard.len() as f32 / SAMPLE_RATE as f32,
                            piece.len() as f32 / SAMPLE_RATE as f32 - 0.5,
                            unfinished(&so_far)
                        );
                    }
                }
            }
            let last = Instant::now();
            for piece in hearing.end() {
                texts.push(text(&recognizer, &piece));
            }
            let seconds = wave.samples().len() as f32 / SAMPLE_RATE as f32;
            eprintln!(
                "{wav} ({seconds:.1}s, {:?}, {:?} after its end, {partials} times as it went in {spent:?}): {}",
                started.elapsed(),
                last.elapsed(),
                texts.join(" | ")
            );
        }
    }
}
