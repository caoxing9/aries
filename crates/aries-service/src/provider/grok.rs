//! Grok Build 2.x exposes ACP on the local `grok acp` command.

use super::Process;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    process::Stdio,
    time::Duration,
};

pub(super) const DEFAULT_MODEL: &str = "default";
pub(super) const SIGN_IN: &str = "Sign in on the host with `grok login`, then try again";

thread_local! {
    static MODELS: RefCell<HashMap<u64, Vec<Value>>> = RefCell::new(HashMap::new());
}

fn profile(settings: &Value) -> u64 {
    let mut key = DefaultHasher::new();
    super::executable("grok", settings).hash(&mut key);
    settings["command"].hash(&mut key);
    settings["env"].hash(&mut key);
    key.finish()
}

pub fn models(settings: &Value) -> Vec<Value> {
    MODELS
        .with_borrow(|models| models.get(&profile(settings)).cloned())
        .unwrap_or_else(|| vec![json!({"id":DEFAULT_MODEL,"label":"CLI default","isDefault":true})])
}

pub(super) fn initialize() -> Value {
    json!({"protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}})
}

pub(super) async fn spawn(
    settings: &Value,
    cwd: &str,
    env: &[(&str, &str)],
) -> io::Result<Process> {
    let executable = super::executable("grok", settings)
        .ok_or_else(|| io::Error::other("Grok Build is not installed on this host"))?;
    let mut command = tokio::process::Command::new(executable);
    command
        .arg("--version")
        .current_dir(cwd)
        .envs(env.iter().copied())
        .envs(
            settings["env"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(key, value)| Some((key, value.as_str()?))),
        )
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let version = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .map_err(|_| io::Error::other("Grok Build did not report its version in time"))??;
    let output = String::from_utf8_lossy(&version.stdout);
    if !version.status.success() || !supported_version(&output) {
        return Err(io::Error::other(
            "Aries requires Grok Build 2.x or later on the host",
        ));
    }
    Process::spawn("grok", settings, cwd, &["acp".to_owned()], env)
}

fn supported_version(output: &str) -> bool {
    let version = output
        .split_whitespace()
        .next()
        .and_then(|first| match first {
            "grok" => output.split_whitespace().nth(1),
            version => Some(version),
        });
    version
        .and_then(|version| version.trim_start_matches('v').split_once('.'))
        .and_then(|(major, _)| major.parse::<u16>().ok())
        .is_some_and(|major| (2..100).contains(&major))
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
    MODELS.with_borrow_mut(|models| {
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
        Ok(remember(settings, &opened, true))
    })
    .await
    .map_err(|_| io::Error::other("Grok Build model discovery timed out"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_the_unified_grok_cli_version() {
        assert!(supported_version("grok 2.0.5 (abc123)\n"));
        assert!(supported_version("2.1.0\n"));
        assert!(!supported_version("grok 1.0.98 (abc123)\n"));
        assert!(!supported_version("2026.12.02-5c6ebdc\n"));
    }
}
