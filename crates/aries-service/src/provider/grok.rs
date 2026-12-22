//! Grok Build exposes ACP on the local `grok acp` command (not in its
//! help): the stable channel's from 1.0.100 on, and every unified 2.x.
//!
//! Its sign-in is the CLI's own, kept in its own folder (`GROK_HOME`):
//! Aries asks the CLI how it is signed in (`grok models`), starts its
//! sign-in with a code (`grok login --device-auth`) and its sign-out
//! (`grok logout`), and never reads or passes on its credentials.

use super::Process;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines},
    process::{ChildStderr, ChildStdout, Command},
};

pub(super) const DEFAULT_MODEL: &str = "default";
pub(super) const SIGN_IN: &str = "Sign in on the host with `grok login`, then try again";
/// The first Grok Build of the stable channel whose `grok acp` serves ACP.
/// An older one has no `acp` command and takes the word for a prompt to
/// start a session on, so it is never run.
const ACP_SINCE: [u64; 3] = [1, 0, 100];
pub(crate) const UPDATE: &str =
    "Aries requires Grok Build 1.0.100 or later on the host: update it with `grok update`";

thread_local! {
    /// The models each profile's sign-in offered when a session last
    /// opened, loaded from (and kept in) `STORE` so a restarted service
    /// still lists them before Grok Build is asked again.
    static MODELS: RefCell<Option<HashMap<String, Vec<Value>>>> = const { RefCell::new(None) };
    #[cfg(test)]
    static TEST_STORE: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

/// Where the models are kept, by profile: `~/.aries/providers/grok/models.json`.
fn store() -> Option<PathBuf> {
    #[cfg(test)]
    return TEST_STORE.with_borrow(Clone::clone);
    #[cfg(not(test))]
    Some(PathBuf::from(std::env::var_os("HOME")?).join(".aries/providers/grok/models.json"))
}

/// A Grok Build profile (its CLI, command and environment), as a key that
/// stays the same across runs and keeps no value of the environment.
pub(crate) fn profile(settings: &Value) -> String {
    let said = format!(
        "{:?}\0{}\0{}",
        super::executable("grok", settings),
        settings["command"],
        settings["env"]
    );
    // FNV-1a: std's hasher may change between releases.
    let hash = said.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    format!("{hash:016x}")
}

fn with_models<T>(f: impl FnOnce(&mut HashMap<String, Vec<Value>>) -> T) -> T {
    MODELS.with_borrow_mut(|models| {
        let models = models.get_or_insert_with(|| {
            store()
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default()
        });
        f(models)
    })
}

fn keep(models: &HashMap<String, Vec<Value>>) {
    let Some(path) = store() else { return };
    let Ok(bytes) = serde_json::to_vec_pretty(models) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let staged = path.with_extension("json.tmp");
    if std::fs::write(&staged, bytes).is_ok() {
        let _ = std::fs::rename(&staged, &path);
    }
}

pub fn models(settings: &Value) -> Vec<Value> {
    with_models(|models| models.get(&profile(settings)).cloned())
        .unwrap_or_else(|| vec![json!({"id":DEFAULT_MODEL,"label":"CLI default","isDefault":true})])
}

/// Whether a model Grok Build lists is one its subscription's weekly
/// usage covers: its own Grok models, Cursor's Composer and Auto. The
/// rest of what it lists (Claude, GPT, Gemini…) needs credits bought on
/// top, and a turn on one fails ("not included in your weekly usage"),
/// so they are not offered.
fn included(id: &str) -> bool {
    id == DEFAULT_MODEL || id.starts_with("grok-") || id.starts_with("composer-")
}

pub(crate) fn initialize() -> Value {
    json!({"protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"session":{"compaction":{}}},
        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}})
}

pub(super) async fn spawn(
    settings: &Value,
    cwd: &str,
    env: &[(&str, &str)],
) -> io::Result<Process> {
    let executable = installed(settings)?;
    check(&executable, settings).await?;
    Process::spawn("grok", settings, cwd, &["acp".to_owned()], env)
}

fn installed(settings: &Value) -> io::Result<PathBuf> {
    super::executable("grok", settings)
        .ok_or_else(|| io::Error::other("Grok Build is not installed on this host"))
}

/// The provider's own variables (its `GROK_HOME`, a key), for the CLI.
fn variables(settings: &Value) -> impl Iterator<Item = (&String, &str)> {
    settings["env"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some((key, value.as_str()?)))
}

/// The CLI at `program` asked `args` with the provider's variables, from
/// the home folder (not the service's), with nothing to read.
fn asked(program: &Path, settings: &Value, args: &[&str]) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .envs(variables(settings))
        .current_dir(std::env::var_os("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from))
        .stdin(Stdio::null())
        .kill_on_drop(true);
    command
}

/// Whether the Grok Build at `program` is one Aries runs
/// (`supported_version`), before anything else is asked of it.
pub(crate) async fn check(program: &Path, settings: &Value) -> io::Result<()> {
    let version = tokio::time::timeout(
        Duration::from_secs(5),
        asked(program, settings, &["--version"]).output(),
    )
    .await
    .map_err(|_| io::Error::other("Grok Build did not report its version in time"))??;
    if version.status.success() && supported_version(&String::from_utf8_lossy(&version.stdout)) {
        Ok(())
    } else {
        Err(io::Error::other(UPDATE))
    }
}

/// `grok 1.0.100 (a43f92cc35ed) [stable]`, `grok 2.0.9 (…) [unified]` or
/// `2.1.0`: from [`ACP_SINCE`] on. Not a dated build (`2026.12.02-…`), which
/// is another CLI's.
fn supported_version(output: &str) -> bool {
    let mut words = output.split_whitespace();
    let version = match words.next() {
        Some("grok") => words.next(),
        first => first,
    };
    let Some(numbers) = version
        .map(|version| version.trim_start_matches('v'))
        .and_then(|version| version.split(['-', '+']).next())
        .map(|version| {
            version
                .split('.')
                .map(str::parse::<u64>)
                .collect::<Result<Vec<_>, _>>()
        })
        .and_then(Result::ok)
        .filter(|numbers| (1..=3).contains(&numbers.len()))
    else {
        return false;
    };
    let mut version = [0; 3];
    version[..numbers.len()].copy_from_slice(&numbers);
    version[0] < 100 && version >= ACP_SINCE
}

/// Grok Build's permission mode for an Aries mode: its name and the
/// `yoloMode` and `autoMode` of its sessions.
pub(super) fn permissions(mode: &str) -> (&'static str, bool, bool) {
    match mode {
        "bypassPermissions" => ("always-approve", true, false),
        "auto" => ("auto", false, true),
        _ => ("ask", false, false),
    }
}

/// What a session opened for `mode` says of its permissions, in its `_meta`.
pub(super) fn session_meta(client: &str, mode: &str) -> Value {
    let (_, yolo, auto) = permissions(mode);
    json!({"clientIdentifier":client,"yoloMode":yolo,"autoMode":auto})
}

/// The notification that changes the permission mode of the sessions of
/// `client` while they run.
pub(super) fn permissions_changed(client: &str, mode: &str) -> Value {
    let (name, yolo, auto) = permissions(mode);
    json!({"jsonrpc":"2.0","method":"_x.ai/yolo_mode_changed",
        "params":{"clientIdentifier":client,"permission_mode":name,"yolo_mode":yolo,"auto_mode":auto}})
}

/// A plan as Grok Build gives it to approve, without the front matter
/// (its name, overview and todos) that heads it.
pub(super) fn plan_text(content: &str) -> String {
    let body = content
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---\n"))
        .map_or(content, |(_, body)| body);
    body.trim().to_owned()
}

/// The session mode of Grok Build an Aries mode is.
pub(super) fn session_mode(mode: &str) -> &'static str {
    if mode == "plan" { "plan" } else { "default" }
}

/// The context window of `model`, as the session's model list says.
pub(super) fn context_window(session: &Value, model: Option<&str>) -> Option<u64> {
    let models = &session["models"];
    let model = model
        .filter(|model| !model.is_empty())
        .or_else(|| models["currentModelId"].as_str())?;
    models["availableModels"]
        .as_array()?
        .iter()
        .find(|entry| entry["modelId"] == model)?["_meta"]["totalContextTokens"]
        .as_u64()
}

/// Whether a call is Grok Build's own bookkeeping, not shown as a row: its
/// todo list (shown as the plan it updates) and its search for tools.
pub(super) fn hidden(call: &Value) -> bool {
    matches!(
        call["_meta"]["x.ai/tool"]["name"].as_str(),
        Some("todo_write" | "search_tool")
    ) || call["rawInput"]["variant"] == "TodoWrite"
}

/// A call as Grok Build gives it, made ready for a row: its title without
/// the code marks around its target, and no words while it runs that are
/// only its description said again as output.
pub(super) fn tidy(call: &Value) -> Value {
    let mut call = call.clone();
    if let Some(title) = call["title"].as_str() {
        call["title"] = json!(title.replace('`', ""));
    }
    // Its listing and finding of files: searches, by what they look for.
    if matches!(
        call["_meta"]["x.ai/tool"]["name"].as_str(),
        Some("glob" | "list_dir")
    ) && call["kind"] != "search"
    {
        call["kind"] = json!("search");
        let input = &call["rawInput"];
        if input["pattern"].is_null() && input["query"].is_null() {
            let target = input["glob_pattern"]
                .as_str()
                .or_else(|| input["target_directory"].as_str())
                .map(str::to_owned);
            if let Some(target) = target {
                call["rawInput"]["pattern"] = json!(target);
            }
        }
    }
    let description = call["rawInput"]["description"].as_str().map(str::to_owned);
    if call["kind"] == "execute"
        && !matches!(call["status"].as_str(), Some("completed" | "failed"))
        && let Some(description) = description
        && let Some(content) = call["content"].as_array()
        && content
            .iter()
            .all(|block| block["content"]["text"].as_str() == Some(description.as_str()))
    {
        call["content"] = json!([]);
    }
    call
}

pub(super) fn choice<'a>(session: &'a Value, kind: &str) -> Option<&'a Value> {
    session["configOptions"].as_array()?.iter().find(|option| {
        option["category"] == kind
            || option["id"] == kind
            || (kind == "thought_level" && option["id"] == "reasoning_effort")
    })
}

pub(super) fn values(option: &Value) -> impl Iterator<Item = &Value> {
    option["options"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|option| {
            option["options"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(option))
        })
}

pub(super) fn remember(settings: &Value, session: &Value, refresh: bool) -> bool {
    let Some(model) = choice(session, "model") else {
        return false;
    };
    let effort = choice(session, "thought_level");
    let mut list: Vec<_> = values(model)
        .filter_map(|entry| {
            let id = entry["value"].as_str()?;
            let current = model["currentValue"] == id;
            if !current && !included(id) {
                return None;
            }
            let thinking: Vec<_> = effort.filter(|_| current).into_iter().flat_map(values)
                .filter_map(|choice| {
                    let id = choice["value"].as_str()?;
                    Some(json!({"id":id,"label":choice["name"].as_str().unwrap_or(id),"description":choice["description"]}))
                })
                .collect();
            Some(json!({"id":id,"label":entry["name"].as_str().unwrap_or(id),
                "description":entry["description"],"isDefault":current,
                "thinkingOptions":thinking,"defaultThinkingOptionId":effort.filter(|_| current).and_then(|option| option["currentValue"].as_str())}))
        })
        .collect();
    if list.is_empty() {
        return false;
    }
    with_models(|models| {
        let key = profile(settings);
        if let Some(previous) = models.get(&key) {
            let default = previous.iter().find(|model| model["isDefault"] == true);
            let keep_default = !refresh
                && default
                    .is_some_and(|default| list.iter().any(|model| model["id"] == default["id"]));
            for current in &mut list {
                if keep_default {
                    current["isDefault"] =
                        json!(default.is_some_and(|model| model["id"] == current["id"]));
                }
                if model["currentValue"] != current["id"]
                    && let Some(known) = previous.iter().find(|known| known["id"] == current["id"])
                {
                    current["thinkingOptions"] = known["thinkingOptions"].clone();
                    current["defaultThinkingOptionId"] = known["defaultThinkingOptionId"].clone();
                }
            }
            if *previous == list {
                return false;
            }
        }
        models.insert(key, list);
        keep(models);
        true
    })
}

async fn reply(
    process: &mut Option<Process>,
    id: u64,
    method: &str,
    params: Value,
) -> io::Result<Value> {
    process
        .as_mut()
        .expect("Grok process")
        .send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
        .await?;
    while let Some(line) = super::line(process).await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message["id"] == id && message["method"].is_null() {
            if message["error"]["code"] == -32000 {
                return Err(io::Error::other(SIGN_IN));
            }
            if let Some(error) = message["error"]["message"].as_str() {
                return Err(io::Error::other(error));
            }
            return Ok(message["result"].clone());
        }
        if message["method"].is_string() && !message["id"].is_null() {
            process
                .as_mut()
                .expect("Grok process")
                .send(&json!({"jsonrpc":"2.0","id":message["id"],
                "error":{"code":-32601,"message":"Not supported during provider discovery"}}))
                .await?;
        }
    }
    let why = process.take().expect("Grok process").ended().await;
    Err(io::Error::other(format!("Grok Build stopped ({why})")))
}

pub async fn refresh(settings: &Value, cwd: &str) -> io::Result<bool> {
    tokio::time::timeout(Duration::from_secs(25), async {
        let mut process = Some(spawn(settings, cwd, &[]).await?);
        reply(&mut process, 1, "initialize", initialize()).await?;
        let opened = reply(
            &mut process,
            2,
            "session/new",
            json!({"cwd":cwd,"mcpServers":[]}),
        )
        .await?;
        if !process.as_ref().is_some_and(Process::current)
            || !choice(&opened, "model")
                .is_some_and(|model| values(model).any(|entry| entry["value"].is_string()))
        {
            return Err(io::Error::other(
                "Grok Build did not return a current model list",
            ));
        }
        Ok(remember(settings, &opened, true))
    })
    .await
    .map_err(|_| io::Error::other("Grok Build model discovery timed out"))?
}

// ------------------------------------------------------------------ Sign-in

/// How a Grok Build is signed in, as `grok models` says it first: with an
/// account (`grok.com`, or a team's sign-in), a key, or not at all.
#[derive(Debug, PartialEq)]
enum Sign {
    In(String),
    Out,
}

fn sign(said: &str) -> Option<Sign> {
    said.lines().map(str::trim).find_map(|line| {
        if let Some(with) = line.strip_prefix("You are logged in with ") {
            let with = with.trim_end_matches('.').trim();
            Some(Sign::In(
                if with.is_empty() { "grok.com" } else { with }.to_owned(),
            ))
        } else if line.starts_with("You are using XAI_API_KEY") {
            Some(Sign::In("xai-api-key".to_owned()))
        } else if line.starts_with("You are authenticated via deployment key") {
            Some(Sign::In("deployment-key".to_owned()))
        } else if line.starts_with("You are not authenticated")
            || line.starts_with("You are not logged in")
        {
            Some(Sign::Out)
        } else {
            None
        }
    })
}

/// What `grok models` says of the sign-in, when it ends cleanly: the text
/// of a CLI that failed is never read as an answer.
async fn signed(program: &Path, settings: &Value) -> Option<Sign> {
    let out = tokio::time::timeout(
        Duration::from_secs(15),
        asked(program, settings, &["models"]).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    sign(&String::from_utf8_lossy(&out.stdout))
        .or_else(|| sign(&String::from_utf8_lossy(&out.stderr)))
}

/// The sign-in of provider `name`, as its diagnostic's `Auth`: how the CLI
/// says it is signed in, its folder, and the plan its usage last named.
/// Its credentials are never read: when the CLI cannot say, only whether
/// their file is there.
pub(crate) async fn account(name: &str, settings: &Value) -> Option<Value> {
    let program = super::executable("grok", settings)?;
    check(&program, settings).await.ok()?;
    let mut said = signed(&program, settings).await;
    // A run that finds its token expired says it is signed out and then
    // renews it: asked again, it says how it is (as T3 Code asks).
    if said == Some(Sign::Out) {
        said = signed(&program, settings).await.or(said);
    }
    let mut account = match said {
        Some(Sign::In(method)) => {
            json!({"loggedIn":true,"authStatus":"authenticated","authMethod":method})
        }
        Some(Sign::Out) => json!({"loggedIn":false,"authStatus":"unauthenticated"}),
        None => {
            json!({"loggedIn":super::local_signed_in("grok", settings),"authStatus":"unknown"})
        }
    };
    let home = crate::models::kept(settings, "GROK_HOME", ".grok");
    account["configDirectory"] = json!(home.display().to_string());
    if let Some(plan) = crate::agent_usage::cached(name)
        .and_then(|usage| usage["planLabel"].as_str().map(str::to_owned))
    {
        account["planTier"] = json!(plan);
    }
    Some(account)
}

/// What a CLI writes on both its streams, line by line as it comes, as a
/// person reads it: without colours, and only the last of a line written
/// over itself.
struct Said {
    out: Option<Lines<BufReader<ChildStdout>>>,
    err: Option<Lines<BufReader<ChildStderr>>>,
}

impl Said {
    async fn next(&mut self) -> Option<String> {
        loop {
            let (line, from_out) = match (self.out.as_mut(), self.err.as_mut()) {
                (None, None) => return None,
                (Some(out), None) => (out.next_line().await, true),
                (None, Some(err)) => (err.next_line().await, false),
                (Some(out), Some(err)) => tokio::select! {
                    line = out.next_line() => (line, true),
                    line = err.next_line() => (line, false),
                },
            };
            match line {
                Ok(Some(line)) => return Some(plain(&line)),
                _ if from_out => self.out = None,
                _ => self.err = None,
            }
        }
    }
}

fn plain(line: &str) -> String {
    let line = line.rsplit('\r').next().unwrap_or(line);
    let mut text = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // A CSI sequence ends at its final byte, `@` to `~`.
            if chars.next() == Some('[') {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
        } else if !c.is_control() {
            text.push(c);
        }
    }
    text.trim().to_owned()
}

/// Whether `url` is xAI's page to sign in to Grok with a code on
/// (`https://accounts.x.ai/oauth2/device…`). No other site's address is
/// ever shown or opened, so output that changed or was forged cannot send
/// a person anywhere else (as Lody checks it).
fn trusted(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if url.len() > 2048 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host = rest[..end].to_ascii_lowercase();
    let path = &rest[end..];
    !host.contains(['@', ':'])
        && (host == "x.ai" || host.ends_with(".x.ai"))
        && (path.starts_with("/oauth2/device") || path.starts_with("/device"))
}

/// A code `grok login` shows to confirm in the browser: `ABCD-EFGH`.
fn code(text: &str) -> Option<&str> {
    let mut parts = text.split('-');
    let ok = text.len() <= 24
        && text.contains('-')
        && parts.all(|part| {
            (4..=8).contains(&part.len())
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
        });
    ok.then_some(text)
}

/// The code in a sign-in page's address (`…?user_code=ABCD-EFGH`).
fn code_in(url: &str) -> Option<String> {
    let query = url.split_once('?')?.1.split('#').next()?;
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix("user_code="))
        .and_then(code)
        .map(str::to_owned)
}

/// The page and code `grok login --device-auth` gives: as soon as the page
/// is known with its code. `Err` with the last it said when it ends first.
async fn prompt(said: &mut Said) -> Result<(String, Option<String>), String> {
    let mut page: Option<String> = None;
    let mut last = String::new();
    while let Some(line) = said.next().await {
        if line.is_empty() {
            continue;
        }
        if let Some(found) = &page {
            if let Some(shown) = code(&line) {
                return Ok((found.clone(), Some(shown.to_owned())));
            }
            if line.starts_with("Waiting for authorization") {
                return Ok((found.clone(), None));
            }
        } else {
            page = line
                .split_whitespace()
                .find(|word| trusted(word))
                .map(str::to_owned);
            if let Some(found) = &page
                && let Some(shown) = code_in(found)
            {
                return Ok((found.clone(), Some(shown)));
            }
        }
        last = line;
    }
    Err(if last.is_empty() || page.is_some() {
        "Grok Build stopped before it gave a page to sign in on".to_owned()
    } else {
        last
    })
}

/// Starts Grok Build's own sign-in with a code (`grok login --device-auth`,
/// in the provider's folder): the page to confirm it on, which works from
/// any device (`verificationUrl`, `userCode`). The CLI waits there for the
/// person and keeps what it is given in its own folder; the sign-in ends
/// with the future (dropped, the CLI ends and the sign-in with it).
pub async fn login(
    settings: &Value,
) -> io::Result<(
    Value,
    impl std::future::Future<Output = Result<(), String>> + use<>,
)> {
    let program = installed(settings)?;
    check(&program, settings).await?;
    // Another account's own folder: made for it, and for it alone.
    if let Some(home) = settings.pointer("/env/GROK_HOME").and_then(Value::as_str) {
        let mut folder = std::fs::DirBuilder::new();
        folder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
        folder.create(home)?;
    }
    let mut child = asked(&program, settings, &["login", "--device-auth"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut said = Said {
        out: child.stdout.take().map(|out| BufReader::new(out).lines()),
        err: child.stderr.take().map(|err| BufReader::new(err).lines()),
    };
    let (page, code) = tokio::time::timeout(Duration::from_secs(30), prompt(&mut said))
        .await
        .map_err(|_| {
            io::Error::other(
                "Grok Build gave no xAI page to sign in on: run `grok login` on the host instead",
            )
        })?
        .map_err(io::Error::other)?;
    let done = async move {
        let mut last = String::new();
        while let Some(line) = said.next().await {
            if !line.is_empty() {
                last = line;
            }
        }
        match child.wait().await {
            Ok(status) if status.success() => Ok(()),
            Ok(_) if !last.is_empty() && !last.starts_with("Waiting for authorization") => {
                Err(last)
            }
            Ok(_) => Err("The sign-in did not finish".to_owned()),
            Err(error) => Err(error.to_string()),
        }
    };
    Ok((json!({"verificationUrl":page,"userCode":code}), done))
}

/// Signs the Grok Build out by its own `grok logout`: its credentials leave
/// its folder.
pub async fn logout(settings: &Value) -> Result<(), String> {
    let program = installed(settings).map_err(|error| error.to_string())?;
    check(&program, settings)
        .await
        .map_err(|error| error.to_string())?;
    let out = tokio::time::timeout(
        Duration::from_secs(30),
        asked(&program, settings, &["logout"]).output(),
    )
    .await
    .map_err(|_| "Grok Build did not sign out in time".to_owned())?
    .map_err(|error| error.to_string())?;
    if out.status.success() {
        with_models(|models| {
            if models.remove(&profile(settings)).is_some() {
                keep(models);
            }
        });
        return Ok(());
    }
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Err(text
        .lines()
        .map(plain)
        .rfind(|line| !line.is_empty())
        .unwrap_or_else(|| "Grok Build could not sign out".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_only_a_grok_cli_whose_acp_command_is_there() {
        assert!(supported_version("grok 2.0.5 (abc123)\n"));
        assert!(supported_version(
            "grok 2.0.9 (a43f92cc35ed, public 1.0.100) [unified]\n"
        ));
        assert!(supported_version("2.1.0\n"));
        assert!(supported_version("grok 1.0.100 (a43f92cc35ed) [stable]\n"));
        assert!(supported_version("grok 1.1.0 (abc) [stable]\n"));
        assert!(!supported_version("grok 1.0.98 (abc123)\n"));
        assert!(!supported_version("grok 0.9.150\n"));
        assert!(!supported_version("2026.12.02-5c6ebdc\n"));
        assert!(!supported_version("grok\n"));
        assert!(!supported_version(""));
    }

    #[test]
    fn the_sign_in_is_what_grok_models_says_first() {
        let said = "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n";
        assert_eq!(sign(said), Some(Sign::In("grok.com".to_owned())));
        assert_eq!(
            sign("You are using XAI_API_KEY.\n"),
            Some(Sign::In("xai-api-key".to_owned()))
        );
        assert_eq!(
            sign("You are authenticated via deployment key.\n"),
            Some(Sign::In("deployment-key".to_owned()))
        );
        assert_eq!(
            sign("You are not authenticated.\n\nDefault model: grok-4.6\n"),
            Some(Sign::Out)
        );
        // A model list, or help, says nothing of it.
        assert_eq!(sign("Available models:\n  * grok-4.7 (default)\n"), None);
        assert_eq!(sign("Usage: grok [OPTIONS] [PROMPT]...\n"), None);
    }

    #[test]
    fn only_xai_s_own_device_page_is_trusted() {
        assert!(trusted(
            "https://accounts.x.ai/oauth2/device?user_code=XBWT-HB38"
        ));
        assert!(trusted("https://accounts.x.ai/device"));
        assert!(trusted("https://auth.x.ai/oauth2/device"));
        for forged in [
            "http://accounts.x.ai/oauth2/device",
            "https://accounts.x.ai.evil.com/oauth2/device",
            "https://evilx.ai/oauth2/device",
            "https://x.ai@evil.com/oauth2/device",
            "https://accounts.x.ai:8443/oauth2/device",
            "https://accounts.x.ai/oauth2/authorize?next=/device",
            "https://evil.com/oauth2/device?u=https://accounts.x.ai/oauth2/device",
        ] {
            assert!(!trusted(forged), "{forged}");
        }
    }

    #[test]
    fn a_line_is_read_as_a_person_sees_it() {
        assert_eq!(
            plain("\r\u{1b}[K\u{2713} Signed in as a@b.c"),
            "\u{2713} Signed in as a@b.c"
        );
        assert_eq!(
            plain("\u{1b}[90mOnly continue with a code you requested.\u{1b}[0m"),
            "Only continue with a code you requested."
        );
        assert_eq!(plain("  XBWT-HB38  "), "XBWT-HB38");
    }

    #[test]
    fn a_sign_in_code_looks_like_one() {
        assert_eq!(code("XBWT-HB38"), Some("XBWT-HB38"));
        assert_eq!(code("ABCD-EFGH-1234"), Some("ABCD-EFGH-1234"));
        assert_eq!(code("Waiting for authorization..."), None);
        assert_eq!(code("abcd-efgh"), None);
        assert_eq!(code("ABCDEFGH"), None);
        assert_eq!(code("AB-CD"), None);
        assert_eq!(
            code_in("https://accounts.x.ai/oauth2/device?user_code=XBWT-HB38"),
            Some("XBWT-HB38".to_owned())
        );
        assert_eq!(
            code_in("https://accounts.x.ai/oauth2/device?user_code=<b>"),
            None
        );
        assert_eq!(code_in("https://accounts.x.ai/oauth2/device"), None);
    }

    /// What `prompt` reads of a CLI that runs `script` (it writes as
    /// `grok login --device-auth` does, on its error stream).
    async fn prompt_of(script: &str) -> Result<(String, Option<String>), String> {
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut said = Said {
            out: child.stdout.take().map(|out| BufReader::new(out).lines()),
            err: child.stderr.take().map(|err| BufReader::new(err).lines()),
        };
        prompt(&mut said).await
    }

    #[tokio::test]
    async fn the_page_and_its_code_are_read_as_the_cli_gives_them() {
        let page = "https://accounts.x.ai/oauth2/device?user_code=XBWT-HB38";
        // As Grok Build 1.0.100 says it, then waits for the person.
        let given = prompt_of(&format!(
            "printf '\\nTo sign in, open this URL in your browser:\\n\\n  {page}\\n\\nConfirm this code in your browser:\\n\\n  XBWT-HB38\\n\\n\\033[90mOnly continue with a code you requested.\\033[0m\\n\\nWaiting for authorization...\\n' >&2; sleep 5"
        ))
        .await;
        assert_eq!(given, Ok((page.to_owned(), Some("XBWT-HB38".to_owned()))));
        // A page without its code in it: the code shown after it.
        let given = prompt_of(
            "printf 'Open this URL in your browser to approve:\\n  https://accounts.x.ai/oauth2/device\\nThen enter this code:\\n  ABCD-EFGH\\n' >&2; sleep 5",
        )
        .await;
        assert_eq!(
            given,
            Ok((
                "https://accounts.x.ai/oauth2/device".to_owned(),
                Some("ABCD-EFGH".to_owned())
            ))
        );
    }

    #[tokio::test]
    async fn no_other_page_is_given_and_a_refusal_is_said() {
        let refused = prompt_of(
            "echo 'Device-code login is not available for this deployment. Try `grok login` or set XAI_API_KEY instead.' >&2; exit 1",
        )
        .await;
        assert_eq!(
            refused,
            Err("Device-code login is not available for this deployment. Try `grok login` or set XAI_API_KEY instead.".to_owned())
        );
        let forged = prompt_of(
            "printf 'To sign in, open this URL in your browser:\\n  https://accounts.x.ai.evil.com/oauth2/device?user_code=XBWT-HB38\\n  XBWT-HB38\\nWaiting for authorization...\\n' >&2",
        )
        .await;
        assert!(forged.is_err(), "{forged:?}");
    }

    #[test]
    fn modes_are_grok_permission_and_session_modes() {
        assert_eq!(
            permissions("bypassPermissions"),
            ("always-approve", true, false)
        );
        assert_eq!(permissions("auto"), ("auto", false, true));
        assert_eq!(permissions("acceptEdits"), ("ask", false, false));
        assert_eq!(session_mode("plan"), "plan");
        assert_eq!(session_mode("auto"), "default");
        assert_eq!(
            permissions_changed("aries:1", "bypassPermissions")["params"],
            json!({"clientIdentifier":"aries:1","permission_mode":"always-approve","yolo_mode":true,"auto_mode":false})
        );
    }

    #[test]
    fn bookkeeping_is_hidden_and_titles_tidied() {
        let todo = json!({"_meta":{"x.ai/tool":{"name":"todo_write"}}});
        assert!(hidden(&todo));
        assert!(hidden(
            &json!({"kind":"think","rawInput":{"variant":"TodoWrite"}})
        ));
        assert!(!hidden(&json!({"_meta":{"x.ai/tool":{"name":"write"}}})));
        let running = tidy(&json!({"kind":"execute","title":"Execute `ls`",
            "rawInput":{"command":"ls","description":"List"},
            "content":[{"type":"content","content":{"type":"text","text":"List"}}]}));
        assert_eq!(running["title"], "Execute ls");
        assert_eq!(running["content"], json!([]));
        let done = tidy(
            &json!({"kind":"execute","status":"completed","rawInput":{"description":"List"},
            "content":[{"type":"content","content":{"type":"text","text":"a\n"}}]}),
        );
        assert_eq!(done["content"][0]["content"]["text"], "a\n");
        let listed = tidy(&json!({"kind":"other","title":"List `/w`",
            "rawInput":{"target_directory":"/w"},"_meta":{"x.ai/tool":{"name":"glob"}}}));
        assert_eq!(
            (&listed["kind"], &listed["rawInput"]["pattern"]),
            (&json!("search"), &json!("/w"))
        );
    }

    #[test]
    fn only_models_the_subscription_covers_are_offered() {
        let session = json!({"configOptions":[{"id":"model","category":"model","currentValue":"grok-4.7",
            "options":[{"value":"default","name":"Auto"},{"value":"grok-4.7","name":"Grok 4.7"},
                {"value":"composer-2.5","name":"Composer 2.5"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"},
                {"value":"gpt-5.5","name":"GPT-5.5"}]}]});
        let settings = json!({"command":"only-models-test"});
        assert!(remember(&settings, &session, true));
        let ids: Vec<_> = models(&settings)
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, ["default", "grok-4.7", "composer-2.5"]);
        // A conversation already on another keeps it listed.
        let mut on_gpt = session.clone();
        on_gpt["configOptions"][0]["currentValue"] = json!("gpt-5.5");
        remember(&settings, &on_gpt, true);
        assert!(models(&settings).iter().any(|m| m["id"] == "gpt-5.5"));
    }

    #[test]
    fn the_models_outlive_the_service() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("grok").join("models.json");
        TEST_STORE.set(Some(path.clone()));
        MODELS.set(None);
        let settings = json!({"command":"outlive-test","env":{"XAI_API_KEY":"secret"}});
        let session = json!({"configOptions":[{"id":"model","category":"model","currentValue":"grok-4.7",
            "options":[{"value":"default","name":"Auto"},{"value":"grok-4.7","name":"Grok 4.7"}]}]});
        assert!(remember(&settings, &session, true));
        let kept = std::fs::read_to_string(&path).unwrap();
        assert!(!kept.contains("secret"));
        // A new service reads them back before Grok Build is asked.
        MODELS.set(None);
        let ids: Vec<_> = models(&settings).iter().map(|m| m["id"].clone()).collect();
        assert_eq!(ids, [json!("default"), json!("grok-4.7")]);
        assert_eq!(profile(&settings), profile(&settings.clone()));
        TEST_STORE.set(None);
        MODELS.set(None);
    }

    #[test]
    fn a_plan_is_shown_without_its_front_matter() {
        assert_eq!(
            plan_text("---\nname: A\ntodos: []\n---\n\n# Add b\n\n- do it\n"),
            "# Add b\n\n- do it"
        );
        assert_eq!(plan_text("# Plain\n"), "# Plain");
    }

    #[test]
    fn the_context_window_is_the_models() {
        let session = json!({"models":{"currentModelId":"grok-4.7","availableModels":[
            {"modelId":"grok-4.7","_meta":{"totalContextTokens":256000}},
            {"modelId":"gpt-5.5","_meta":{"totalContextTokens":400000}}]}});
        assert_eq!(context_window(&session, None), Some(256000));
        assert_eq!(context_window(&session, Some("gpt-5.5")), Some(400000));
        assert_eq!(context_window(&session, Some("nope")), None);
    }
}
