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

/// Whether a model Grok Build lists is one its subscription's weekly
/// usage covers: its own Grok models, Cursor's Composer and Auto. The
/// rest of what it lists (Claude, GPT, Gemini…) needs credits bought on
/// top, and a turn on one fails ("not included in your weekly usage"),
/// so they are not offered.
fn included(id: &str) -> bool {
    id == DEFAULT_MODEL || id.starts_with("grok-") || id.starts_with("composer-")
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
        let ids: Vec<_> = models(&settings).iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect();
        assert_eq!(ids, ["default", "grok-4.7", "composer-2.5"]);
        // A conversation already on another keeps it listed.
        let mut on_gpt = session.clone();
        on_gpt["configOptions"][0]["currentValue"] = json!("gpt-5.5");
        remember(&settings, &on_gpt, true);
        assert!(models(&settings).iter().any(|m| m["id"] == "gpt-5.5"));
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
