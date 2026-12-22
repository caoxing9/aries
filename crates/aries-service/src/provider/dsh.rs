//! DeepSeek Harness (`dsh`) serves the Agent Client Protocol on its `acp`
//! profile (`dsh --profile acp`, from 0.3.0-rc.3 on): sessions it keeps
//! in its own home (`DSH_HOME`, `~/.dsh`), listed, resumed and closed
//! over the protocol, a model and a reasoning effort as the session's
//! options.
//!
//! Its key is its own: saved by its web app (`dsh web`, Settings → Models)
//! in its home, or `DEEPSEEK_API_KEY` in the provider's environment. Aries
//! never reads it.
//!
//! It asks nothing before a tool runs: its file sandbox is the boundary
//! (`DSH_PERMISSION_MODE`, the process's for its life), and it asks only
//! when the model wants one operation run outside it.

use super::Process;
use serde_json::{Value, json};
use std::{cell::RefCell, collections::HashMap, io, path::PathBuf, time::Duration};

pub(super) const NAME: &str = "DeepSeek Harness";
pub(super) const DEFAULT_MODEL: &str = "default";

thread_local! {
    /// The models each profile offered when a session last opened, kept
    /// in `store` so a restarted service lists them before `dsh` is asked.
    static MODELS: RefCell<Option<HashMap<String, Vec<Value>>>> = const { RefCell::new(None) };
    #[cfg(test)]
    static TEST_STORE: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

/// Where the models are kept, by profile: `~/.aries/providers/dsh/models.json`.
fn store() -> Option<PathBuf> {
    #[cfg(test)]
    return TEST_STORE.with_borrow(Clone::clone);
    #[cfg(not(test))]
    Some(PathBuf::from(std::env::var_os("HOME")?).join(".aries/providers/dsh/models.json"))
}

/// A `dsh` profile (its CLI, command and environment's names and home),
/// as a key that stays the same across runs.
pub(crate) fn profile(settings: &Value) -> String {
    let said = format!(
        "{:?}\0{}\0{}",
        super::executable("dsh", settings),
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

pub fn models(settings: &Value) -> Vec<Value> {
    with_models(|models| models.get(&profile(settings)).cloned()).unwrap_or_else(|| {
        vec![
            json!({"id":DEFAULT_MODEL,"label":"CLI default","isDefault":true,"thinkingOptions":[]}),
        ]
    })
}

/// Keeps the models a session's options offer, each with the efforts the
/// session offers (it names them for the model it is on; DeepSeek's
/// models take the same). Whether that changed what is listed.
pub(super) fn remember(settings: &Value, session: &Value) -> bool {
    let Some(model) = super::grok::choice(session, "model") else {
        return false;
    };
    let effort = super::grok::choice(session, "thought_level");
    let thinking: Vec<Value> = effort
        .into_iter()
        .flat_map(super::grok::values)
        .filter_map(|choice| {
            let id = choice["value"].as_str()?;
            Some(
                json!({"id":id,"label":choice["name"].as_str().unwrap_or(id),
                "description":choice["description"]}),
            )
        })
        .collect();
    let level = effort.and_then(|option| option["currentValue"].as_str());
    let list: Vec<Value> = super::grok::values(model)
        .filter_map(|entry| {
            let id = entry["value"].as_str()?;
            Some(json!({"id":id,"label":entry["name"].as_str().unwrap_or(id),
                "description":entry["description"],"isDefault":false,
                "thinkingOptions":thinking,"defaultThinkingOptionId":level}))
        })
        .collect();
    if list.is_empty() {
        return false;
    }
    with_models(|models| {
        let key = profile(settings);
        let mut list = list;
        // The default stays the one first listed as it, while it is offered:
        // a session on another model does not move it.
        let default = models
            .get(&key)
            .and_then(|known| known.iter().find(|model| model["isDefault"] == true))
            .map(|model| model["id"].clone())
            .filter(|id| list.iter().any(|model| model["id"] == *id))
            .unwrap_or_else(|| model["currentValue"].clone());
        for entry in &mut list {
            entry["isDefault"] = json!(entry["id"] == default);
        }
        if models.get(&key) == Some(&list) {
            return false;
        }
        models.insert(key, list);
        let Some(path) = store() else { return true };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let staged = path.with_extension("json.tmp");
        if serde_json::to_vec_pretty(models)
            .ok()
            .is_some_and(|bytes| std::fs::write(&staged, bytes).is_ok())
        {
            let _ = std::fs::rename(&staged, &path);
        }
        true
    })
}

/// Its home: `DSH_HOME` of the provider's settings or the host, else `~/.dsh`.
pub(crate) fn home(settings: &Value) -> PathBuf {
    crate::models::kept(settings, "DSH_HOME", ".dsh")
}

/// Whether a key is there for it, without reading one: named in the
/// provider's or the host's environment, or its home keeps credentials
/// (or a `.env`, which it reads). Only how big those files are is looked at.
pub(super) fn signed_in(settings: &Value) -> bool {
    let named = settings
        .pointer("/env/DEEPSEEK_API_KEY")
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty())
        || std::env::var_os("DEEPSEEK_API_KEY").is_some_and(|key| !key.is_empty());
    let dir = home(settings);
    named
        || [".credentials.yaml", ".env"].iter().any(|name| {
            std::fs::metadata(dir.join(name)).is_ok_and(|file| file.is_file() && file.len() > 8)
        })
}

/// The sandbox its process runs under (`DSH_PERMISSION_MODE`) for an
/// Aries mode: a read-only conversation's is read-only whatever its mode.
pub(super) fn permission(mode: &str, read_only: bool) -> &'static str {
    match mode {
        _ if read_only => "read-only",
        "read-only" | "plan" => "read-only",
        "full-access" | "bypassPermissions" => "danger-full-access",
        _ => "workspace-write",
    }
}

pub(crate) fn initialize() -> Value {
    json!({"protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}})
}

pub(super) fn spawn(settings: &Value, cwd: &str, env: &[(&str, &str)]) -> io::Result<Process> {
    if super::executable("dsh", settings).is_none() {
        return Err(io::Error::other(
            "DeepSeek Harness is not installed on this host: `npm install -g @deepseek-ai/dsh`",
        ));
    }
    let args = ["--profile".to_owned(), "acp".to_owned()];
    Process::spawn("dsh", settings, cwd, &args, env)
}

/// What a failure of its says to do, where it is one of the key's.
pub(super) fn explained(error: &str) -> Option<&'static str> {
    (error.contains("no API key for provider route")
        || error.contains("MISSING_CREDENTIAL")
        || error.contains("INVALID_CREDENTIAL"))
    .then_some(
        "DeepSeek Harness has no usable API key: add one in `dsh web` (Settings → Models) on the host, or set DEEPSEEK_API_KEY for this agent, then try again",
    )
}

/// Whether a call is its own bookkeeping, shown another way: its todo
/// list (the plan it updates).
pub(super) fn todos(call: &Value) -> Option<Value> {
    if call["title"] != "todo_write" {
        return None;
    }
    let items: Vec<Value> = call["rawInput"]["todos"]
        .as_array()?
        .iter()
        .map(|todo| {
            let status = todo["status"].as_str().unwrap_or("pending");
            json!({"text":todo["content"],"completed":status == "completed","status":status})
        })
        .collect();
    Some(json!({"type":"todo","items":items,"tasks":true}))
}

/// A call as `dsh` gives it (its tool's name for a title, no kind), made
/// ready for a row: the kind of thing its tool does, and for a patch the
/// file it first names.
pub(super) fn tidy(call: &Value) -> Value {
    let mut call = call.clone();
    let name = call["title"].as_str().unwrap_or_default().to_owned();
    let kind = match name.as_str() {
        "bash" | "pwsh" => "execute",
        "read" | "read_image" => "read",
        "write" | "edit" | "apply_patch" => "edit",
        "glob" | "grep" | "web_search" => "search",
        "web_fetch" => "fetch",
        _ => return call,
    };
    call["kind"] = json!(kind);
    let input = &call["rawInput"];
    match name.as_str() {
        "bash" | "pwsh" => {
            if let Some(dir) = input["workdir"].as_str().map(str::to_owned) {
                call["rawInput"]["cwd"] = json!(dir);
            }
        }
        "apply_patch" => {
            let file = input["input"].as_str().and_then(|patch| {
                patch.lines().find_map(|line| {
                    ["*** Update File: ", "*** Add File: ", "*** Delete File: "]
                        .iter()
                        .find_map(|mark| line.strip_prefix(mark))
                        .map(|path| path.trim().to_owned())
                })
            });
            if let Some(file) = file {
                call["rawInput"]["file_path"] = json!(file);
            }
        }
        "web_search" => {
            let asked = input["queries"].as_array().map(|queries| {
                queries
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            if let Some(asked) = asked {
                call["rawInput"]["query"] = json!(asked);
            }
        }
        _ => {}
    }
    call
}

async fn reply(
    process: &mut Option<Process>,
    id: u64,
    method: &str,
    params: Value,
) -> io::Result<Value> {
    process
        .as_mut()
        .expect("dsh process")
        .send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
        .await?;
    while let Some(line) = super::line(process).await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message["id"] == id && message["method"].is_null() {
            if let Some(error) = message["error"]["message"].as_str() {
                return Err(io::Error::other(error));
            }
            return Ok(message["result"].clone());
        }
    }
    let why = process.take().expect("dsh process").ended().await;
    Err(io::Error::other(format!("{NAME} stopped ({why})")))
}

/// Asks `dsh` what it offers now, through a session opened in `cwd` and
/// closed again. Whether that changed what is listed.
pub async fn refresh(settings: &Value, cwd: &str) -> io::Result<bool> {
    tokio::time::timeout(Duration::from_secs(40), async {
        let mut process = Some(spawn(
            settings,
            cwd,
            &[("DSH_PERMISSION_MODE", "read-only")],
        )?);
        reply(&mut process, 1, "initialize", initialize()).await?;
        let opened = reply(
            &mut process,
            2,
            "session/new",
            json!({"cwd":cwd,"mcpServers":[]}),
        )
        .await?;
        if let Some(session) = opened["sessionId"].as_str() {
            let _ = reply(
                &mut process,
                3,
                "session/close",
                json!({"sessionId":session}),
            )
            .await;
        }
        if !process.as_ref().is_some_and(Process::current) {
            return Err(io::Error::other(
                "DeepSeek Harness changed while it was asked",
            ));
        }
        Ok(remember(settings, &opened))
    })
    .await
    .map_err(|_| io::Error::other("DeepSeek Harness model discovery timed out"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(current: &str) -> Value {
        json!({"configOptions":[
            {"id":"model","category":"model","currentValue":current,"options":[
                {"group":"deepseek-official","name":"DeepSeek API","options":[
                    {"value":"[\"deepseek-official\",\"deepseek-flash\"]","name":"DeepSeek-V4.1-Flash"},
                    {"value":"[\"deepseek-official\",\"deepseek-v4-pro\"]","name":"DeepSeek-V4-Pro","description":"Stronger"}]}]},
            {"id":"reasoning_effort","category":"thought_level","currentValue":"high","options":[
                {"value":"off","name":"Off"},{"value":"high","name":"High"}]}]})
    }

    #[test]
    fn the_models_a_session_offers_are_kept_with_its_efforts() {
        let dir = tempfile::tempdir().unwrap();
        TEST_STORE.set(Some(dir.path().join("dsh").join("models.json")));
        MODELS.set(None);
        let settings = json!({});
        assert_eq!(models(&settings)[0]["id"], DEFAULT_MODEL);
        let flash = "[\"deepseek-official\",\"deepseek-flash\"]";
        let pro = "[\"deepseek-official\",\"deepseek-v4-pro\"]";
        assert!(remember(&settings, &session(flash)));
        assert!(!remember(&settings, &session(flash)), "nothing changed");
        // A session on another model does not move the default.
        assert!(!remember(&settings, &session(pro)));
        let list = models(&settings);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["label"], "DeepSeek-V4.1-Flash");
        assert_eq!(list[0]["isDefault"], true);
        assert_eq!(list[1]["isDefault"], false);
        assert_eq!(list[1]["thinkingOptions"][1]["id"], "high");
        assert_eq!(list[1]["defaultThinkingOptionId"], "high");
        // Kept for a service started again.
        MODELS.set(None);
        assert_eq!(models(&settings), list);
        TEST_STORE.set(None);
        MODELS.set(None);
    }

    #[test]
    fn a_call_is_the_kind_its_tool_does() {
        let bash = tidy(
            &json!({"title":"bash","kind":"other","rawInput":{"command":"ls","workdir":"/w"}}),
        );
        assert_eq!(bash["kind"], "execute");
        assert_eq!(bash["rawInput"]["cwd"], "/w");
        assert_eq!(
            tidy(&json!({"title":"write","rawInput":{"file_path":"/a"}}))["kind"],
            "edit"
        );
        assert_eq!(tidy(&json!({"title":"grep"}))["kind"], "search");
        let patch = tidy(&json!({"title":"apply_patch","rawInput":{
            "input":"*** Begin Patch\n*** Update File: src/a.rs\n@@\n-x\n+y\n*** End Patch"}}));
        assert_eq!(patch["rawInput"]["file_path"], "src/a.rs");
        let search = tidy(&json!({"title":"web_search","rawInput":{"queries":["a","b"]}}));
        assert_eq!(search["rawInput"]["query"], "a, b");
        assert_eq!(
            tidy(&json!({"title":"subagent","kind":"other"}))["kind"],
            "other"
        );
        let todo = todos(&json!({"title":"todo_write","rawInput":{"todos":[
            {"content":"A","status":"completed"},{"content":"B","status":"in_progress"}]}}))
        .unwrap();
        assert_eq!(todo["items"][0]["completed"], true);
        assert_eq!(todo["items"][1]["status"], "in_progress");
        assert!(todos(&json!({"title":"bash"})).is_none());
    }

    #[test]
    fn the_sandbox_is_the_modes() {
        assert_eq!(permission("auto", false), "workspace-write");
        assert_eq!(permission("read-only", false), "read-only");
        assert_eq!(permission("full-access", false), "danger-full-access");
        assert_eq!(permission("full-access", true), "read-only");
        assert!(explained("llm: MISSING_CREDENTIAL for DEEPSEEK_API_KEY").is_some());
        let none = explained(
            "turn failed: llm-deepseek: no API key for provider route \"deepseek-official\"",
        );
        assert_eq!(
            super::super::classify_failure(None, none.unwrap()),
            super::super::FailureKind::Auth
        );
        assert!(explained("rate limited").is_none());
    }
}
