//! Gemini CLI, Grok Build and DeepSeek Harness, through the Agent Client Protocol:
//! JSON-RPC over the process's input and output, a session for the
//! conversation and a prompt request for each turn, which is answered
//! once the turn is over.
//!
//! Its sign-in is Gemini CLI's own (`~/.gemini`): the variables of its
//! `.env` (an API key, an endpoint), which the CLI does not read itself
//! in this mode, are handed to it, and the way of signing in its
//! settings name is the one asked for.

use super::{
    Command, Emit, Event, FailureKind, IDLE, Outcome, Process, Start, diff, dsh, grok, tool,
};
use serde_json::{Value, json};
use std::{collections::HashMap, io, path::PathBuf, time::Duration};
use tokio::sync::mpsc::UnboundedReceiver;

/// What stands for a plan to approve among the permissions asked.
const PLAN: &str = "plan";
/// What a question of Grok Build's (`_x.ai/ask_user_question`) is kept as.
const QUESTION: &str = "question";

/// What a request of ours was, for when its answer comes.
enum Sent {
    Prompt,
    Suggestion(u64),
    Other,
}

struct Acp {
    experiments: crate::experiments::LiveExperiments,
    start: Start,
    outdated: crate::models::watch::Outdated,
    emit: Emit,
    process: Option<Process>,
    session: Option<String>,
    busy: bool,
    stopping: bool,
    restart: bool,
    outcome: Outcome,
    next: u64,
    sent: HashMap<u64, Sent>,
    /// Prompts sent while a turn was underway: each a turn of its own
    /// once the one before it is over (a turn takes nothing more).
    held: Vec<Value>,
    /// Permissions asked, by the id the client knows them by: the
    /// request to answer and the options it offered.
    asks: HashMap<String, (Value, Value)>,
    /// Each call as it stands, its updates laid over it.
    calls: HashMap<String, Value>,
    /// The message the reply's last words were of.
    message: Option<String>,
    spoke: bool,
    fresh: bool,
    retries: u32,
    /// The modes the session has, by id.
    modes: Vec<String>,
    grok_options: Value,
    /// Who this host is to Grok Build, for its permission mode.
    grok_client: String,
    /// The session mode Grok Build is in (`default`, `plan`…).
    grok_mode: String,
    /// The sandbox DeepSeek Harness was started under: its process's for
    /// its life, so another mode's starts it again.
    dsh_sandbox: &'static str,
    /// Whether the agent takes pictures in a prompt (DeepSeek Harness says).
    images: bool,
    /// Portable parent context prepended once on the first prompt when the ACP
    /// server lacks both `session/fork` and system-prompt append support (e.g. Gemini CLI).
    pending_context_prefix: Option<String>,
    compaction: super::compaction::AcpCommands,
}

pub async fn run(
    start: Start,
    experiments: crate::experiments::LiveExperiments,
    mut inbox: UnboundedReceiver<Command>,
    emit: Emit,
    outdated: crate::models::watch::Outdated,
) {
    let mut acp = Acp {
        experiments,
        session: start.session.clone(),
        start,
        outdated,
        emit,
        process: None,
        busy: false,
        stopping: false,
        restart: false,
        outcome: Outcome::Completed,
        next: 0,
        sent: HashMap::new(),
        held: Vec::new(),
        asks: HashMap::new(),
        calls: HashMap::new(),
        message: None,
        spoke: false,
        fresh: false,
        retries: 0,
        modes: Vec::new(),
        grok_options: Value::Null,
        grok_client: format!("aries:{}", crate::state::id()),
        grok_mode: String::new(),
        dsh_sandbox: "",
        images: true,
        pending_context_prefix: None,
        compaction: Default::default(),
    };
    loop {
        tokio::select! {
            command = inbox.recv() => {
                let Some(command) = command else { break };
                if let Err(error) = acp.command(command).await {
                    acp.fail(error.to_string());
                }
            }
            line = super::line(&mut acp.process) => match line {
                Some(line) => {
                    if let Err(error) = acp.read(&line).await {
                        acp.fail(error.to_string());
                    }
                }
                None => acp.stopped().await,
            },
            _ = tokio::time::sleep(IDLE), if acp.process.is_some() && !acp.busy => acp.close(),
        }
    }
}

/// Gemini CLI's folder: `GEMINI_CLI_HOME` (its `.gemini` inside) if the
/// provider's settings or the host name one, else `~/.gemini`.
pub(crate) fn folder(settings: &Value) -> Option<PathBuf> {
    let named = settings
        .pointer("/env/GEMINI_CLI_HOME")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("GEMINI_CLI_HOME").map(PathBuf::from));
    Some(match named {
        Some(home) => home.join(".gemini"),
        None => PathBuf::from(std::env::var_os("HOME")?).join(".gemini"),
    })
}

/// What Gemini CLI's lowest layer of settings (its system defaults, under
/// the user's and the project's) says with `AGENTS.md` among the files of
/// instructions it reads: the file every agent reads, as Codex does
/// (`GEMINI.md` alone otherwise). `existing`: what that layer says now.
/// `None`: it reads it already, or was told what to read and not this.
fn with_agents_md(mut existing: Value) -> Option<Value> {
    const AGENTS: &str = "AGENTS.md";
    let files = match &existing["context"]["fileName"] {
        Value::Null => vec![json!(AGENTS), json!("GEMINI.md")],
        Value::String(name) if name == AGENTS => return None,
        Value::String(name) => vec![json!(AGENTS), json!(name)],
        Value::Array(names) if names.iter().any(|name| name == AGENTS) => return None,
        Value::Array(names) => std::iter::once(json!(AGENTS))
            .chain(names.iter().cloned())
            .collect(),
        _ => return None,
    };
    if !existing.is_object() {
        existing = json!({});
    }
    if !existing["context"].is_object() {
        existing["context"] = json!({});
    }
    existing["context"]["fileName"] = json!(files);
    Some(existing)
}

/// A file of Gemini CLI's system defaults that reads `AGENTS.md`, for
/// `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`: the host's own defaults (if any)
/// with it added, written where the service keeps such things. `None`
/// when that variable is named already or nothing needs adding.
fn system_defaults(settings: &Value, env: &[(&str, &str)]) -> Option<PathBuf> {
    let named = |name: &str| {
        env.iter()
            .find(|(own, _)| *own == name)
            .map(|(_, value)| value.to_string())
            .or_else(|| {
                settings
                    .pointer(&format!("/env/{name}"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| std::env::var(name).ok())
            .filter(|value| !value.is_empty())
    };
    if named("GEMINI_CLI_SYSTEM_DEFAULTS_PATH").is_some() {
        return None;
    }
    // Where Gemini CLI looks for them: beside its system settings.
    let system = named("GEMINI_CLI_SYSTEM_SETTINGS_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(if cfg!(target_os = "macos") {
                "/Library/Application Support/GeminiCli/settings.json"
            } else if cfg!(windows) {
                "C:\\ProgramData\\gemini-cli\\settings.json"
            } else {
                "/etc/gemini-cli/settings.json"
            })
        });
    let existing = system
        .parent()
        .and_then(|dir| std::fs::read_to_string(dir.join("system-defaults.json")).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(json!({}));
    let defaults = with_agents_md(existing)?;
    let path = std::env::temp_dir()
        .join("aries")
        .join("gemini-system-defaults.json");
    std::fs::create_dir_all(path.parent()?).ok()?;
    std::fs::write(&path, defaults.to_string()).ok()?;
    Some(path)
}

/// The variables of a `.env` file: `NAME=value` lines, a value in quotes
/// without them; comments and blank lines are not.
fn dotenv(text: &str) -> Vec<(String, String)> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (name, value) = line.split_once('=')?;
            let name = name.trim();
            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
                .unwrap_or(value);
            (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
                .then(|| (name.to_owned(), value.to_owned()))
        })
        .collect()
}

/// The way of signing in Gemini CLI's settings name, else the one its
/// variables point to; `None` to take the first it offers.
fn sign_in(settings: &Value, env: &[(String, String)]) -> Option<String> {
    let chosen = folder(settings)
        .and_then(|dir| std::fs::read(dir.join("settings.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|kept| {
            kept.pointer("/security/auth/selectedType")
                .or_else(|| kept.get("selectedAuthType"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    chosen.or_else(|| {
        let has = |name: &str| {
            env.iter()
                .any(|(key, value)| key == name && !value.is_empty())
                || std::env::var(name).is_ok_and(|value| !value.is_empty())
        };
        if has("GEMINI_API_KEY") {
            Some("gemini-api-key".to_owned())
        } else if has("GOOGLE_API_KEY") || has("GOOGLE_CLOUD_PROJECT") {
            Some("vertex-ai".to_owned())
        } else {
            None
        }
    })
}

fn status(update: &Value) -> &'static str {
    match update["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled") => "canceled",
        _ => "running",
    }
}

/// The words of a call's content blocks, one after another.
fn content_text(call: &Value) -> String {
    call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["content"]["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Extracts Antigravity's `ArtifactMetadata` from a file-writing tool call.
fn artifact_metadata(input: &Value) -> Option<Value> {
    let meta = input
        .get("ArtifactMetadata")
        .or_else(|| input.get("artifactMetadata"))
        .and_then(Value::as_object)?;
    let summary = meta
        .get("Summary")
        .or_else(|| meta.get("summary"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let user_facing = meta
        .get("UserFacing")
        .or_else(|| meta.get("userFacing"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let request_feedback = meta
        .get("RequestFeedback")
        .or_else(|| meta.get("requestFeedback"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if summary.is_empty() && !user_facing && !request_feedback {
        return None;
    }
    Some(json!({
        "summary": summary,
        "userFacing": user_facing,
        "requestFeedback": request_feedback,
    }))
}

pub(super) fn merge_call_update(target: &mut Value, update: &Value) {
    let (Some(dst), Some(src)) = (target.as_object_mut(), update.as_object()) else {
        return;
    };
    for (key, value) in src {
        if value.is_null() || key == "sessionUpdate" {
            continue;
        }
        if key == "rawInput"
            && value.as_object().is_some_and(serde_json::Map::is_empty)
            && dst.get("rawInput").is_some_and(|existing| {
                !existing.is_null() && existing.as_object().is_none_or(|m| !m.is_empty())
            })
        {
            continue;
        }
        if key == "_meta"
            && let (Some(dst_meta), Some(src_meta)) = (
                dst.get_mut("_meta").and_then(Value::as_object_mut),
                value.as_object(),
            )
        {
            for (meta_key, meta_value) in src_meta {
                if !meta_value.is_null() {
                    dst_meta.insert(meta_key.clone(), meta_value.clone());
                }
            }
            continue;
        }
        dst.insert(key.clone(), value.clone());
    }
}

fn has_shell_command(input: &Value) -> bool {
    input["command"].as_str().is_some_and(|s| !s.is_empty())
        || input["CommandLine"].as_str().is_some_and(|s| !s.is_empty())
        || input["command_line"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
        || input["commandLine"].as_str().is_some_and(|s| !s.is_empty())
}

fn is_mcp_wrapper_object(obj: &serde_json::Map<String, Value>) -> bool {
    let has_server = obj.get("ServerName").is_some_and(Value::is_string)
        || obj.get("server_name").is_some_and(Value::is_string);
    let has_tool = obj.get("ToolName").is_some_and(Value::is_string)
        || obj.get("tool_name").is_some_and(Value::is_string);
    has_server && has_tool
}

pub(super) fn is_mcp_call(call: &Value) -> bool {
    if call["_meta"]["is_mcp_tool_call"] == true {
        return true;
    }
    let input = &call["rawInput"];
    if has_shell_command(input) {
        return false;
    }
    let title = call["title"].as_str().unwrap_or_default().trim();
    title.starts_with("MCP Tool ") || input.as_object().is_some_and(is_mcp_wrapper_object)
}

fn mcp_input(input: &Value) -> Value {
    let parsed_string = input
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    let candidate = parsed_string.as_ref().unwrap_or(input);
    if let Some(obj) = candidate.as_object()
        && is_mcp_wrapper_object(obj)
        && let Some(raw_args) = obj.get("Arguments").or_else(|| obj.get("arguments"))
    {
        if raw_args.is_object() {
            return raw_args.clone();
        }
        if let Some(text) = raw_args.as_str()
            && let Ok(parsed) = serde_json::from_str::<Value>(text)
            && parsed.is_object()
        {
            return parsed;
        }
    }
    candidate.clone()
}

fn is_generic_mcp_wrapper_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed == "call_mcp_tool"
        || trimmed == "default_api:call_mcp_tool"
        || trimmed == "Run call_mcp_tool"
        || trimmed == "MCP Tool call_mcp_tool"
}

fn mcp_display_name(title: &str, input: &Value) -> Option<String> {
    if !is_generic_mcp_wrapper_title(title) {
        return None;
    }
    let parsed_string = input
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    let candidate = parsed_string.as_ref().unwrap_or(input);
    let server = candidate["ServerName"]
        .as_str()
        .or_else(|| candidate["server_name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tool = candidate["ToolName"]
        .as_str()
        .or_else(|| candidate["tool_name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(match server {
        Some(server) => format!("{server}/{tool}"),
        None => tool.to_owned(),
    })
}

/// A call as the timeline shows it: by what kind of thing it does, with
/// what it was given and what came of it.
pub(super) fn row(id: &str, call: &Value) -> Value {
    let input = &call["rawInput"];
    let title = call["title"].as_str().unwrap_or_default();
    let path = call["locations"][0]["path"]
        .as_str()
        .or_else(|| input["file_path"].as_str())
        .or_else(|| input["absolute_path"].as_str())
        .or_else(|| input["path"].as_str())
        .or_else(|| input["Path"].as_str());
    let output = content_text(call);
    let diffs: Vec<&Value> = call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "diff")
        .collect();
    let mcp = is_mcp_call(call);
    let (name, mut detail) = if mcp {
        let mut d = json!({"type":"unknown","input":mcp_input(input),
            "output":if output.is_empty() { call["rawOutput"].clone() } else { json!(output) }});
        if call["rawOutput"]["isError"] == true {
            d["outputIsError"] = json!(true);
        }
        ("tool", d)
    } else {
        match call["kind"].as_str() {
            Some("execute") => {
                let command = input["command"]
                    .as_str()
                    .or_else(|| input["CommandLine"].as_str())
                    .or_else(|| input["command_line"].as_str())
                    .or_else(|| input["commandLine"].as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(title);
                let cwd = input["dir_path"]
                    .as_str()
                    .or_else(|| input["directory"].as_str())
                    .or_else(|| input["Cwd"].as_str())
                    .or_else(|| input["cwd"].as_str())
                    .filter(|s| !s.is_empty());
                (
                    "shell",
                    json!({"type":"shell","command":command,"cwd":cwd,
                    "output":if output.is_empty() { call["rawOutput"].clone() } else { json!(output) }}),
                )
            }
            Some("read") => (
                "read",
                json!({"type":"read","filePath":path.unwrap_or(title)}),
            ),
            Some("edit" | "write" | "delete" | "move") => match diffs.as_slice() {
                [block] if block["oldText"].is_null() => (
                    "write",
                    diff::write_detail(
                        block["path"].clone(),
                        block["newText"].as_str().unwrap_or_default(),
                    ),
                ),
                [block] => (
                    "edit",
                    diff::edit_from_texts(
                        block["path"].clone(),
                        block["oldText"].as_str().unwrap_or_default(),
                        block["newText"].as_str().unwrap_or_default(),
                    ),
                ),
                many if !many.is_empty() => {
                    let first_path = many[0]["path"].clone();
                    let multi_path = many.iter().skip(1).any(|block| block["path"] != first_path);
                    let mut combined = String::new();
                    let mut total_added = 0u64;
                    let mut total_removed = 0u64;
                    for block in many {
                        let old = block["oldText"].as_str().unwrap_or_default();
                        let new = block["newText"].as_str().unwrap_or_default();
                        let (chunk, added, removed) = diff::unified_diff(old, new);
                        total_added += added;
                        total_removed += removed;
                        if !chunk.is_empty() {
                            if multi_path && let Some(p) = block["path"].as_str() {
                                combined.push_str(&format!("--- a/{p}\n+++ b/{p}\n"));
                            }
                            combined.push_str(&chunk);
                        }
                    }
                    (
                        "edit",
                        json!({
                            "type": "edit",
                            "filePath": first_path,
                            "unifiedDiff": diff::clip(&combined),
                            "addedLines": total_added,
                            "removedLines": total_removed,
                        }),
                    )
                }
                _ => {
                    let target = input["Target"]
                        .as_str()
                        .or_else(|| input["old_string"].as_str());
                    let replacement = input["Replacement"]
                        .as_str()
                        .or_else(|| input["new_string"].as_str());
                    let content = input["Content"]
                        .as_str()
                        .or_else(|| input["content"].as_str());
                    let file_path = json!(path.unwrap_or(title));
                    if let (Some(old), Some(new)) = (target, replacement) {
                        ("edit", diff::edit_from_texts(file_path, old, new))
                    } else if call["kind"] != "delete"
                        && let Some(text) = content
                    {
                        ("write", diff::write_detail(file_path, text))
                    } else {
                        ("edit", json!({"type":"edit","filePath":file_path}))
                    }
                }
            },
            Some("search") => (
                "search",
                json!({"type":"search","query":input["pattern"]
                .as_str()
                .or_else(|| input["query"].as_str())
                .or_else(|| input["Pattern"].as_str())
                .or_else(|| input["Query"].as_str())
                .unwrap_or(title)}),
            ),
            Some("fetch") => (
                "fetch",
                json!({"type":"fetch","url":input["url"].as_str().or(input["prompt"].as_str()).unwrap_or(title)}),
            ),
            _ => (
                "tool",
                json!({"type":"unknown","input":input,
                "output":if output.is_empty() { call["rawOutput"].clone() } else { json!(output) }}),
            ),
        }
    };
    if matches!(detail["type"].as_str(), Some("write" | "edit"))
        && let Some(artifact) = artifact_metadata(input)
    {
        detail["artifact"] = artifact;
    }
    let resolved_mcp_name = mcp.then(|| mcp_display_name(title, input)).flatten();
    let name = resolved_mcp_name
        .as_deref()
        .unwrap_or(if title.is_empty() { name } else { title });
    let failed = call["status"] == "failed";
    tool(
        id,
        name,
        status(call),
        detail,
        failed
            .then_some(output.as_str())
            .filter(|said| !said.is_empty()),
    )
}

impl Acp {
    fn item(&mut self, item: Value) {
        super::emit_item(&mut self.emit, &mut self.spoke, item);
    }

    fn reply(&mut self, text: &str) {
        super::emit_reply(&mut self.emit, &mut self.fresh, &mut self.spoke, text);
    }

    async fn send(&mut self, message: Value) -> io::Result<()> {
        super::send(&mut self.process, &message).await
    }

    async fn request(&mut self, method: &str, params: Value, sent: Sent) -> io::Result<u64> {
        self.next += 1;
        let id = self.next;
        self.sent.insert(id, sent);
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        Ok(id)
    }

    /// A request answered before anything else is done: the answer, or
    /// the error Gemini gave (its code and words). What comes meanwhile
    /// (a loaded session's history said again) is not this
    /// conversation's news: it has it already.
    async fn call(
        &mut self,
        method: &str,
        params: Value,
    ) -> io::Result<Result<Value, (i64, String)>> {
        if matches!(method, "session/load" | "session/new" | "session/fork") {
            self.compaction.reset(&mut self.emit);
        }
        let id = self.request(method, params, Sent::Other).await?;
        self.sent.remove(&id);
        loop {
            let Some(line) = super::line(&mut self.process).await else {
                let why = self.process.take().expect("ACP process").ended().await;
                return Err(io::Error::other(format!(
                    "{} stopped ({why})",
                    self.cli_name()
                )));
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["id"] != id || !message["method"].is_null() {
                // A request of its own meanwhile is refused, so it does
                // not wait.
                if !message["method"].is_null() && !message["id"].is_null() {
                    self.send(json!({"jsonrpc":"2.0","id":message["id"],
                        "error":{"code":-32601,"message":"Not supported by this host"}}))
                        .await?;
                }
                if message["method"] == "session/update" {
                    let update = &message["params"]["update"];
                    if update["sessionUpdate"] == "available_commands_update" {
                        self.update(update);
                    }
                }
                continue;
            }
            return Ok(match message.get("error") {
                Some(error) if !error.is_null() => Err((
                    error["code"].as_i64().unwrap_or(0),
                    error["message"]
                        .as_str()
                        .unwrap_or("The ACP request failed")
                        .to_owned(),
                )),
                _ => Ok(message["result"].clone()),
            });
        }
    }

    fn close(&mut self) {
        self.process = None;
        self.sent.clear();
        self.calls.clear();
        self.restart = false;
        self.grok_options = Value::Null;
        self.compaction.reset(&mut self.emit);
    }

    fn spawn_gemini(&self) -> io::Result<(Process, Option<String>)> {
        let settings = &self.start.settings;
        let mut args = vec!["--acp".to_owned()];
        if let Some(model) = self.start.model.clone().filter(|model| !model.is_empty()) {
            args.extend(["--model".to_owned(), model]);
        }
        // Its `.env`, under what the host and the agent's run already say.
        let kept = folder(settings)
            .and_then(|dir| std::fs::read_to_string(dir.join(".env")).ok())
            .map(|text| dotenv(&text))
            .unwrap_or_default();
        let given: Vec<(String, String)> = kept
            .into_iter()
            .filter(|(name, _)| std::env::var_os(name).is_none())
            .filter(|(name, _)| !self.start.env.iter().any(|(own, _)| own == name))
            .collect();
        let way = sign_in(settings, &given);
        let mut env: Vec<_> = given
            .iter()
            .chain(self.start.env.iter())
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        // The project's `AGENTS.md`, read as every other agent reads it.
        let defaults = system_defaults(settings, &env);
        let defaults = defaults.as_deref().and_then(|path| path.to_str());
        if let Some(path) = defaults {
            env.push(("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", path));
        }
        let process = Process::spawn("gemini", settings, &self.start.cwd, &args, &env)?;
        Ok((process, way))
    }

    /// Opens the conversation once for the lifetime of the process.
    async fn open(&mut self) -> io::Result<()> {
        if self.process.is_some() {
            return Ok(());
        }
        if self.start.family == "grok" {
            return self.open_grok().await;
        }
        if self.start.family == "dsh" {
            return self.open_dsh().await;
        }
        let (process, way) = self.spawn_gemini()?;
        self.process = Some(process);
        let cwd = self.start.cwd.clone();
        let wanted = self.session.clone();
        let opening = async {
            let started = self
                .call(
                    "initialize",
                    json!({"protocolVersion":1,
                        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"session":{"compaction":{}}},
                        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}),
                )
                .await?
                .map_err(|(_, said)| io::Error::other(said))?;
            let offered: Vec<String> = started["authMethods"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|method| method["id"].as_str().map(str::to_owned))
                .collect();
            let loads = started["agentCapabilities"]["loadSession"] == true;
            let supports_fork = started
                .pointer("/agentCapabilities/sessionCapabilities/fork")
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
            let supports_additional_dirs = started
                .pointer("/agentCapabilities/sessionCapabilities/additionalDirectories")
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
            let mut extra_dirs: Vec<String> = Vec::new();
            if supports_additional_dirs {
                let mut push_dir = |dir: &str| {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty()
                        && trimmed != cwd.trim()
                        && !extra_dirs.iter().any(|existing| existing == trimmed)
                    {
                        extra_dirs.push(trimmed.to_owned());
                    }
                };
                for dir in &self.start.additional_directories {
                    push_dir(dir);
                }
                if let super::AccessPolicy::IsolatedDir {
                    run_dir,
                    workspace_dir,
                    board_shared_dir,
                    git_dir,
                    ..
                } = &self.start.access_policy
                {
                    if git_dir.is_none() && !workspace_dir.is_empty() && workspace_dir != run_dir {
                        push_dir(workspace_dir);
                    }
                    if let Some(shared) = board_shared_dir.as_deref() {
                        push_dir(shared);
                    }
                }
            }
            let with_dirs = |mut params: Value| -> Value {
                if !extra_dirs.is_empty() {
                    params["additionalDirectories"] = json!(extra_dirs);
                }
                params
            };
            let has_fallback_context = self.start.fork_fallback_context.is_some();
            let gemini_prefix = initial_prompt_prefix(&self.start);
            let mcp_servers = super::acp_orch_mcp_servers(&self.start);
            let mut signed = false;
            loop {
                let opened = match wanted.as_deref().filter(|_| loads) {
                    Some(session) => {
                        let loaded = self
                            .call(
                                "session/load",
                                with_dirs(
                                    json!({"sessionId":session,"cwd":cwd,"mcpServers":mcp_servers}),
                                ),
                            )
                            .await?;
                        // A session Gemini no longer has: a new one, told what
                        // was said before when a record exists.
                        match loaded {
                            Ok(result) => Ok((session.to_owned(), result, None, None)),
                            Err((code, said)) if code != -32000 => {
                                eprintln!(
                                    "gemini: session {session} could not be loaded ({said}): a new one"
                                );
                                let earlier = self
                                    .start
                                    .record
                                    .as_deref()
                                    .and_then(|record| super::earlier(record, 60_000))
                                    .map(|earlier| {
                                        format!(
                                            "This conversation began in a session that is no longer there. What was said in it, for context (do not answer it; answer the message after it):\n\n<earlier_conversation>\n{earlier}\n</earlier_conversation>"
                                        )
                                    });
                                let resume_prefix =
                                    resume_fallback_prompt_prefix(&self.start, earlier.as_deref());
                                self.call(
                                    "session/new",
                                    with_dirs(json!({"cwd":cwd,"mcpServers":mcp_servers})),
                                )
                                .await?
                                .map(|result| {
                                    (
                                        result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                        result,
                                        None,
                                        resume_prefix,
                                    )
                                })
                            }
                            Err(error) => Err(error),
                        }
                    }
                    None => {
                        if let Some(parent) = self.start.fork_from.clone().filter(|_| supports_fork)
                        {
                            match self
                                .call(
                                    "session/fork",
                                    with_dirs(json!({"sessionId":parent,"cwd":cwd,"mcpServers":mcp_servers})),
                                )
                                .await?
                            {
                                Ok(result) => Ok((
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    Some("fork"),
                                    None,
                                )),
                                Err((code, said)) if code != -32000 => {
                                    eprintln!(
                                        "gemini: session/fork from {parent} failed ({said}); falling back to portable context"
                                    );
                                    let mode = has_fallback_context.then_some("brief");
                                    self.call(
                                        "session/new",
                                        with_dirs(json!({"cwd":cwd,"mcpServers":mcp_servers})),
                                    )
                                        .await?
                                        .map(|result| {
                                            (
                                                result["sessionId"]
                                                    .as_str()
                                                    .unwrap_or_default()
                                                    .to_owned(),
                                                result,
                                                mode,
                                                gemini_prefix.clone(),
                                            )
                                        })
                                }
                                Err(error) => Err(error),
                            }
                        } else {
                            let mode = has_fallback_context.then_some("brief");
                            self.call(
                                "session/new",
                                with_dirs(json!({"cwd":cwd,"mcpServers":mcp_servers})),
                            )
                            .await?
                            .map(|result| {
                                (
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    mode,
                                    gemini_prefix.clone(),
                                )
                            })
                        }
                    }
                };
                match opened {
                    Ok(opened) => return Ok(opened),
                    // Not signed in yet: once, the way its settings name.
                    Err((-32000, _)) if !signed && !offered.is_empty() => {
                        signed = true;
                        let method = way
                            .clone()
                            .filter(|way| offered.contains(way))
                            .unwrap_or_else(|| offered[0].clone());
                        self.call("authenticate", json!({"methodId":method}))
                            .await?
                            .map_err(|(_, said)| io::Error::other(said))?;
                    }
                    Err((_, said)) => return Err(io::Error::other(said)),
                }
            }
        };
        let (session, opened, context_mode, pending_prefix) =
            tokio::time::timeout(Duration::from_secs(60), opening)
                .await
                .map_err(|_| io::Error::other("Gemini CLI did not start in time"))??;
        if session.is_empty() {
            return Err(io::Error::other("Gemini CLI opened no session"));
        }
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        self.pending_context_prefix = pending_prefix;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        self.modes = opened["modes"]["availableModes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|mode| mode["id"].as_str().map(str::to_owned))
            .collect();
        if self.start.session.as_deref() != Some(session.as_str()) {
            self.start.session = Some(session.clone());
            (self.emit)(Event::Session(session.clone()));
        }
        self.session = Some(session);
        // The mode it is in is the conversation's.
        let current = opened["modes"]["currentModeId"]
            .as_str()
            .unwrap_or_default();
        if !self.start.mode.is_empty() && current != self.start.mode {
            self.set_mode().await?;
        }
        Ok(())
    }

    fn cli_name(&self) -> &'static str {
        match self.start.family {
            "grok" => "Grok Build",
            "dsh" => dsh::NAME,
            _ => "Gemini CLI",
        }
    }

    /// Whether the session's model and effort are options of its own, set
    /// while it runs (Grok Build, DeepSeek Harness).
    fn has_options(&self) -> bool {
        matches!(self.start.family, "grok" | "dsh")
    }

    /// DeepSeek Harness on its `acp` profile: the session it keeps under
    /// the conversation's id resumed (it says nothing of it again), else
    /// a new one. It takes no instructions of the host's over the
    /// protocol: they head the first prompt.
    async fn open_dsh(&mut self) -> io::Result<()> {
        let read_only = self.start.access_policy == super::AccessPolicy::ReadOnly;
        let sandbox = dsh::permission(&self.start.mode, read_only);
        let mut env: Vec<_> = self
            .start
            .env
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        env.push(("DSH_PERMISSION_MODE", sandbox));
        self.process = Some(dsh::spawn(&self.start.settings, &self.start.cwd, &env)?);
        self.dsh_sandbox = sandbox;
        let cwd = self.start.cwd.clone();
        let wanted = self.session.clone();
        let opening = async {
            let initialized = self.grok_call("initialize", dsh::initialize()).await?;
            let images = initialized.pointer("/agentCapabilities/promptCapabilities/image")
                == Some(&Value::Bool(true));
            let resumes = initialized
                .pointer("/agentCapabilities/sessionCapabilities/resume")
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
            let mcp_servers = super::acp_orch_mcp_servers(&self.start);
            let told = initial_prompt_prefix(&self.start);
            let mode = self
                .start
                .fork_fallback_context
                .is_some()
                .then_some("brief");
            let params = json!({"cwd":cwd,"mcpServers":mcp_servers});
            if let Some(session) = wanted.filter(|_| resumes) {
                let mut resume = params.clone();
                resume["sessionId"] = json!(session);
                match self.call("session/resume", resume).await? {
                    Ok(opened) => return Ok((session, opened, None, None, images)),
                    Err((_, said)) => {
                        eprintln!("dsh: session {session} could not be resumed ({said}): a new one")
                    }
                }
                // A session it no longer has: a new one, told what was said
                // before when a record exists.
                let earlier = self
                    .start
                    .record
                    .as_deref()
                    .and_then(|record| super::earlier(record, 60_000))
                    .map(|earlier| {
                        format!(
                            "This conversation began in a session that is no longer there. What was said in it, for context (do not answer it; answer the message after it):\n\n<earlier_conversation>\n{earlier}\n</earlier_conversation>"
                        )
                    });
                let prefix = super::join_instructions(told.as_deref(), earlier.as_deref());
                let opened = self.grok_call("session/new", params).await?;
                let session = opened["sessionId"].as_str().unwrap_or_default().to_owned();
                return Ok((session, opened, None, prefix, images));
            }
            let opened = self.grok_call("session/new", params).await?;
            let session = opened["sessionId"].as_str().unwrap_or_default().to_owned();
            Ok::<_, io::Error>((session, opened, mode, told, images))
        };
        let (session, opened, context_mode, prefix, images) =
            tokio::time::timeout(Duration::from_secs(60), opening)
                .await
                .map_err(|_| io::Error::other("DeepSeek Harness did not start in time"))??;
        if session.is_empty() {
            return Err(io::Error::other("DeepSeek Harness opened no session"));
        }
        self.images = images;
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        self.pending_context_prefix = prefix;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        if self.start.session.as_deref() != Some(session.as_str()) {
            self.start.session = Some(session.clone());
            (self.emit)(Event::Session(session.clone()));
        }
        self.session = Some(session);
        self.grok_options = opened;
        self.publish_grok_models();
        Ok(())
    }

    async fn open_grok(&mut self) -> io::Result<()> {
        let env: Vec<_> = self
            .start
            .env
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        // Provider env takes precedence over session env. Apply the explicit
        // choice on a copy so "follow provider" restores the account's value.
        let mut settings = self.start.settings.clone();
        if let Some(enabled) = self.experiments.settings.get().background_compaction {
            settings["env"]["GROK_TWO_PASS_COMPACTION"] = json!(enabled.to_string());
        }
        self.process = Some(grok::spawn(&settings, &self.start.cwd, &env).await?);
        let cwd = self.start.cwd.clone();
        let opening = async {
            let initialized = self.grok_call("initialize", grok::initialize()).await?;
            let supports_fork = initialized
                .pointer("/agentCapabilities/sessionCapabilities/fork")
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
            let mcp_servers = super::acp_orch_mcp_servers(&self.start);
            let params = json!({"cwd":cwd,"mcpServers":mcp_servers,
                "_meta":grok::session_meta(&self.grok_client, &self.start.mode)});
            let (session, opened, context_mode) = if let Some(session) = self.session.clone() {
                if initialized["agentCapabilities"]["loadSession"] != true {
                    return Err(io::Error::other(
                        "This Grok Build CLI cannot reload the conversation",
                    ));
                }
                let load_params = grok_load_params(params, &session, &self.start);
                let opened = self.grok_call("session/load", load_params).await?;
                (session, opened, None)
            } else if let Some(parent) = self.start.fork_from.clone().filter(|_| supports_fork) {
                let mut fork_params = params.clone();
                fork_params["sessionId"] = json!(parent);
                match self.grok_call("session/fork", fork_params).await {
                    Ok(opened) => {
                        let session = opened["sessionId"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| io::Error::other("Grok Build opened no session"))?;
                        (session.to_owned(), opened, Some("fork"))
                    }
                    Err(error) => {
                        eprintln!(
                            "grok: session/fork from {parent} failed ({error}); falling back to portable context"
                        );
                        let has_brief = self.start.fork_fallback_context.is_some();
                        let new_params = grok_new_params(params, &self.start);
                        let opened = self.grok_call("session/new", new_params).await?;
                        let session = opened["sessionId"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| io::Error::other("Grok Build opened no session"))?;
                        (session.to_owned(), opened, has_brief.then_some("brief"))
                    }
                }
            } else {
                let has_brief = self.start.fork_fallback_context.is_some();
                let new_params = grok_new_params(params, &self.start);
                let opened = self.grok_call("session/new", new_params).await?;
                let session = opened["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| io::Error::other("Grok Build opened no session"))?;
                (session.to_owned(), opened, has_brief.then_some("brief"))
            };
            self.grok_options = opened;
            Ok::<_, io::Error>((session, context_mode))
        };
        let (session, context_mode) = tokio::time::timeout(Duration::from_secs(45), opening)
            .await
            .map_err(|_| io::Error::other("Grok Build did not start in time"))??;
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        if self.start.session.as_deref() != Some(&session) {
            self.start.session = Some(session.clone());
            (self.emit)(Event::Session(session.clone()));
        }
        self.session = Some(session);
        self.grok_mode = self.grok_options["modes"]["currentModeId"]
            .as_str()
            .unwrap_or("default")
            .to_owned();
        self.modes = self.grok_options["modes"]["availableModes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|mode| mode["id"].as_str().map(str::to_owned))
            .collect();
        self.publish_grok_models();
        self.set_grok_mode().await
    }

    /// The session mode the conversation's mode is, if Grok Build is in
    /// another.
    async fn set_grok_mode(&mut self) -> io::Result<()> {
        let wanted = grok::session_mode(&self.start.mode);
        if self.session.is_none()
            || self.grok_mode == wanted
            || !self.modes.iter().any(|mode| mode == wanted)
        {
            return Ok(());
        }
        self.grok_mode = wanted.to_owned();
        let params = json!({"sessionId":self.session,"modeId":wanted});
        self.request("session/set_mode", params, Sent::Other)
            .await
            .map(drop)
    }

    async fn grok_call(&mut self, method: &str, params: Value) -> io::Result<Value> {
        match self.call(method, params).await? {
            Ok(value) => Ok(value),
            Err((-32000, _)) if self.start.family == "grok" => Err(io::Error::other(grok::SIGN_IN)),
            Err((_, message)) if self.start.family == "dsh" => Err(io::Error::other(
                dsh::explained(&message).map_or(message, str::to_owned),
            )),
            Err((_, message)) => Err(io::Error::other(message)),
        }
    }

    fn publish_grok_models(&mut self) {
        if !self.outdated.get()
            && self.process.as_ref().is_some_and(Process::current)
            && if self.start.family == "dsh" {
                dsh::remember(&self.start.settings, &self.grok_options)
            } else {
                grok::remember(&self.start.settings, &self.grok_options, false)
            }
        {
            (self.emit)(Event::ProviderModels);
        }
    }

    async fn apply_grok_options(&mut self) -> io::Result<()> {
        for (kind, wanted) in [
            (
                "model",
                self.start
                    .model
                    .clone()
                    .filter(|model| model != grok::DEFAULT_MODEL),
            ),
            ("thought_level", self.start.thinking.clone()),
        ] {
            let Some(option) = grok::choice(&self.grok_options, kind) else {
                continue;
            };
            if let Some(wanted) = wanted.filter(|value| option["currentValue"] != *value) {
                let available = grok::values(option).any(|entry| entry["value"] == wanted);
                if !available && kind == "model" {
                    return Err(io::Error::other(format!(
                        "{} does not offer model {wanted} in this session",
                        self.cli_name()
                    )));
                }
                if available {
                    let params =
                        json!({"sessionId":self.session,"configId":option["id"],"value":wanted});
                    let result = self.grok_call("session/set_config_option", params).await?;
                    if result["configOptions"].is_array() {
                        self.grok_options["configOptions"] = result["configOptions"].clone();
                        self.publish_grok_models();
                    }
                }
            }
        }
        self.report_grok_options();
        Ok(())
    }

    fn report_grok_options(&mut self) {
        for (kind, field, event) in [
            (
                "model",
                &mut self.start.model,
                Event::Model as fn(String) -> Event,
            ),
            ("thought_level", &mut self.start.thinking, Event::Thinking),
        ] {
            if let Some(value) = grok::choice(&self.grok_options, kind)
                .and_then(|option| option["currentValue"].as_str())
                .filter(|value| field.as_deref() != Some(*value))
            {
                *field = Some(value.to_owned());
                (self.emit)(event(value.to_owned()));
            }
        }
    }

    async fn set_mode(&mut self) -> io::Result<()> {
        if self.session.is_none() || !self.modes.contains(&self.start.mode) {
            return Ok(());
        }
        let params = json!({"sessionId":self.session,"modeId":self.start.mode});
        self.request("session/set_mode", params, Sent::Other)
            .await
            .map(drop)
    }

    fn begin(&mut self) {
        self.sent
            .retain(|_, sent| !matches!(sent, Sent::Suggestion(_)));
        self.busy = true;
        self.stopping = false;
        self.outcome = Outcome::Completed;
        self.retries = 0;
        self.message = None;
        (self.emit)(Event::Busy);
    }

    fn idle(&mut self) {
        if !self.busy {
            return;
        }
        self.busy = false;
        self.spoke = false;
        self.calls.clear();
        for id in std::mem::take(&mut self.asks).into_keys() {
            (self.emit)(Event::Settled(id));
        }
        (self.emit)(Event::Idle(std::mem::replace(
            &mut self.outcome,
            Outcome::Completed,
        )));
        if self.restart {
            self.close();
        }
    }

    fn fail(&mut self, error: String) {
        self.close();
        self.held.clear();
        self.busy = true;
        self.outcome = Outcome::failed(error);
        self.idle();
    }

    async fn stopped(&mut self) {
        let Some(process) = self.process.take() else {
            return;
        };
        let why = process.ended().await;
        self.close();
        if self.busy {
            self.held.clear();
            self.outcome = if self.stopping {
                Outcome::Canceled
            } else {
                Outcome::failed(format!("{} stopped ({why})", self.cli_name()))
            };
            self.idle();
        }
    }

    /// A turn of its own for `prompt`.
    async fn prompt(&mut self, mut prompt: Value) -> io::Result<()> {
        self.open().await?;
        if let Some(prefix) = self.pending_context_prefix.take()
            && let Some(parts) = prompt.as_array_mut()
        {
            parts.insert(0, json!({"type": "text", "text": prefix}));
        }
        if self.has_options() {
            let name = self.cli_name();
            tokio::time::timeout(Duration::from_secs(20), self.apply_grok_options())
                .await
                .map_err(|_| {
                    io::Error::other(format!("{name} did not apply session settings in time"))
                })??;
        }
        // Pictures it cannot take are said to be left out, not sent to fail.
        if !self.images
            && let Some(parts) = prompt.as_array_mut()
        {
            for part in parts.iter_mut().filter(|part| part["type"] == "image") {
                *part = json!({"type":"text",
                    "text":"[A picture was attached here, but the model this session is on does not take pictures: say so if it matters.]"});
            }
        }
        self.begin();
        if self.compaction.requested(&prompt) {
            self.item(super::compaction::manual());
        }
        let params = json!({"sessionId":self.session,"prompt":prompt});
        self.request("session/prompt", params, Sent::Prompt)
            .await
            .map(drop)
    }

    async fn command(&mut self, command: Command) -> io::Result<()> {
        match command {
            Command::KeepAlive => Ok(()),
            Command::Prompt { text, images, .. } => {
                // Words and pictures in the order they were written.
                let mut prompt = Vec::new();
                for piece in super::pieces(&text, &images) {
                    prompt.push(match piece {
                        super::Piece::Text(words) => json!({"type":"text","text":words}),
                        super::Piece::Image(image) => {
                            let (mime, _, data) = super::image(image)?;
                            json!({"type":"image","data":data,"mimeType":mime})
                        }
                    });
                }
                if prompt.is_empty() {
                    prompt.push(json!({"type":"text","text":text}));
                }
                if self.busy {
                    self.held.push(json!(prompt));
                    return Ok(());
                }
                self.prompt(json!(prompt)).await
            }
            Command::Interrupt => {
                if !self.busy {
                    return Ok(());
                }
                self.stopping = true;
                self.held.clear();
                // What it waits on is answered as cancelled, as the
                // protocol asks of a client that cancels.
                for (id, (request, options)) in std::mem::take(&mut self.asks) {
                    (self.emit)(Event::Settled(id));
                    let result = if options == PLAN || options["kind"] == QUESTION {
                        json!({"outcome":"cancelled"})
                    } else {
                        json!({"outcome":{"outcome":"cancelled"}})
                    };
                    self.send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                        .await?;
                }
                let session = self.session.clone();
                self.send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}}))
                    .await
            }
            Command::Answer { id, response } => {
                let Some((request, options)) = self.asks.remove(&id) else {
                    return Ok(());
                };
                let allowed = response["behavior"] == "allow";
                // A question: its answers, under each question as asked;
                // unanswered, Grok Build goes on by its own judgment.
                if options["kind"] == QUESTION {
                    let given = &response["updatedInput"]["answers"];
                    let mut answers = serde_json::Map::new();
                    for question in options["questions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .filter(|_| allowed)
                    {
                        if let Some(answer) =
                            given[question].as_str().filter(|a| !a.trim().is_empty())
                        {
                            answers.insert(question.to_owned(), json!(answer));
                        }
                    }
                    let result = if answers.is_empty() {
                        json!({"outcome":"cancelled"})
                    } else {
                        json!({"outcome":"accepted","answers":answers})
                    };
                    (self.emit)(Event::Settled(id));
                    return self
                        .send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                        .await;
                }
                // A plan: carried out, or planned on (with what was said
                // of it, if anything).
                if options == PLAN {
                    let mut result =
                        json!({"outcome":if allowed { "approved" } else { "cancelled" }});
                    if let Some(said) = response["message"]
                        .as_str()
                        .filter(|said| !allowed && !said.trim().is_empty())
                    {
                        result["feedback"] = json!(said);
                    }
                    (self.emit)(Event::Settled(id));
                    return self
                        .send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                        .await;
                }
                let wanted = match (allowed, response["selectedActionId"].as_str()) {
                    (false, _) => ["reject_once", "reject_always"],
                    (true, Some("allow_always")) => ["allow_always", "allow_once"],
                    (true, _) => ["allow_once", "allow_always"],
                };
                let options: Vec<&Value> = options.as_array().into_iter().flatten().collect();
                let chosen = wanted
                    .iter()
                    .find_map(|kind| options.iter().find(|option| option["kind"] == *kind))
                    .and_then(|option| option["optionId"].as_str());
                let outcome = match chosen {
                    Some(option) => json!({"outcome":"selected","optionId":option}),
                    None => json!({"outcome":"cancelled"}),
                };
                (self.emit)(Event::Settled(id));
                self.send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                    .await
            }
            Command::Mode(mode) => {
                self.start.sync_mode(&mode);
                (self.emit)(Event::Mode(mode.clone()));
                if self.process.is_some() && self.start.family == "grok" {
                    self.send(grok::permissions_changed(&self.grok_client, &mode))
                        .await?;
                    self.set_grok_mode().await?;
                } else if self.process.is_some() && self.start.family == "dsh" {
                    // Its sandbox is its process's: another one's starts it
                    // again, on the session it has.
                    let read_only = self.start.access_policy == super::AccessPolicy::ReadOnly;
                    if dsh::permission(&mode, read_only) != self.dsh_sandbox {
                        if self.busy {
                            self.restart = true;
                        } else {
                            self.close();
                        }
                    }
                } else if self.process.is_some() {
                    self.set_mode().await?;
                }
                Ok(())
            }
            // Gemini CLI takes its model as it starts: the next turn starts
            // it again on the session it has.
            Command::Model(model) => {
                self.start.model = model;
                if self.has_options() {
                    return Ok(());
                }
                if self.busy {
                    self.restart = true;
                } else {
                    self.close();
                }
                Ok(())
            }
            Command::Thinking(thinking) => {
                self.start.thinking = thinking;
                Ok(())
            }
            Command::StopTask(_) => Ok(()),
            Command::Rewind { .. } => {
                let message = format!(
                    "{} cannot go back in a conversation from here",
                    self.cli_name()
                );
                (self.emit)(Event::Rewound(Err(message)));
                Ok(())
            }
        }
    }

    async fn read(&mut self, line: &str) -> io::Result<()> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Ok(());
        };
        let params = &message["params"];
        match (message["method"].as_str(), message["id"].is_null()) {
            (Some(method), false) => self.asked(method, &message["id"], params).await,
            (Some("session/update"), true) => {
                self.update(&params["update"]);
                Ok(())
            }
            (Some(_), true) => Ok(()),
            (None, _) => {
                let Some(sent) = message["id"].as_u64().and_then(|id| self.sent.remove(&id)) else {
                    return Ok(());
                };
                if let Sent::Suggestion(generation) = sent {
                    let result = &message["result"];
                    if !self.busy
                        && self.experiments.should_predict()
                        && result["generation"] == generation
                        && let Some(text) = crate::experiments::draft(&result["suggestion"])
                    {
                        (self.emit)(Event::Suggestion(text));
                    }
                    return Ok(());
                }
                let Sent::Prompt = sent else { return Ok(()) };
                if self.start.family == "grok"
                    && let Some(used) = message["result"]["_meta"]["totalTokens"].as_u64()
                {
                    let model = message["result"]["_meta"]["modelId"].as_str();
                    let window = grok::context_window(&self.grok_options, model);
                    (self.emit)(Event::Usage(
                        json!({"contextWindowUsedTokens":used,"contextWindowMaxTokens":window}),
                    ));
                }
                // What went wrong as it says it in full, where it does
                // (`Rate limited`: why, and what to do).
                let error = message["error"]["data"]
                    .as_str()
                    .filter(|said| !said.trim().is_empty())
                    .or_else(|| message["error"]["message"].as_str());
                let code = message["error"]["code"].as_i64().unwrap_or_default();
                self.outcome = match (error, message["result"]["stopReason"].as_str()) {
                    (Some(error), _) if self.start.family == "grok" && code == -32000 => {
                        Outcome::failed_with(FailureKind::Auth, error)
                    }
                    (Some(error), _) if self.start.family == "dsh" => {
                        Outcome::failed(dsh::explained(error).unwrap_or(error))
                    }
                    (Some(error), _) => Outcome::failed(error),
                    (None, Some("cancelled")) => Outcome::Canceled,
                    (None, Some("refusal")) => Outcome::failed_with(
                        FailureKind::RateLimited,
                        format!("{} refused to go on", self.cli_name()),
                    ),
                    _ if self.stopping => Outcome::Canceled,
                    _ => std::mem::replace(&mut self.outcome, Outcome::Completed),
                };
                let suggest = self.start.family == "grok"
                    && self.busy
                    && self.spoke
                    && !self.restart
                    && !self.stopping
                    && self.held.is_empty()
                    && matches!(self.outcome, Outcome::Completed)
                    && message["result"]["stopReason"] == "end_turn";
                self.idle();
                if suggest && self.experiments.should_predict() {
                    // The completed prompt's request id is unique within this
                    // session. Grok echoes it even if another turn has begun.
                    let generation = message["id"].as_u64().unwrap_or_default();
                    let params = json!({"sessionId":self.session,"generation":generation});
                    let _ = self
                        .request("_x.ai/suggestPrompt", params, Sent::Suggestion(generation))
                        .await;
                }
                // The next of those sent meanwhile, as a turn of its own.
                if !self.held.is_empty() && (self.process.is_some() || self.has_options()) {
                    let next = self.held.remove(0);
                    self.prompt(next).await?;
                }
                Ok(())
            }
        }
    }

    /// A question of Grok Build's, shown as a question card. Answered
    /// by the question as asked; outside plan mode it goes on unanswered
    /// after a while (`autoResolveAt`), as Codex's questions do.
    fn ask_question(&mut self, request: &Value, params: &Value) -> io::Result<()> {
        let asked: Vec<&Value> = params["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .collect();
        let questions: Vec<Value> = asked
            .iter()
            .map(|question| {
                let text = question["question"].as_str().unwrap_or_default();
                json!({"id":text,"header":text,"question":text,
                    "options":question["options"].as_array().cloned().unwrap_or_default(),
                    "multiSelect":question["multiSelect"] == true})
            })
            .collect();
        let texts: Vec<Value> = asked
            .iter()
            .map(|question| question["question"].clone())
            .collect();
        let id = crate::state::id();
        let mut payload = json!({"id":id,"provider":"grok","name":"AskUserQuestion","kind":"question",
            "title":"Question","input":{"questions":questions},"detail":Value::Null,"actions":[]});
        let planning = params["mode"] == PLAN || self.start.mode == PLAN;
        if !planning {
            payload["autoResolveAt"] = json!(super::auto_resolve_at());
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            id,
            (request.clone(), json!({"kind":QUESTION,"questions":texts})),
        );
        Ok(())
    }

    /// A request of Gemini's: a permission, shown as one; anything else is
    /// refused (this host offers it no files or terminals of its own:
    /// it uses its own), so Gemini does not wait.
    async fn asked(&mut self, method: &str, request: &Value, params: &Value) -> io::Result<()> {
        if self.start.family == "grok"
            && matches!(method, "_x.ai/exit_plan_mode" | "x.ai/exit_plan_mode")
        {
            if self.start.access_policy == super::AccessPolicy::ReadOnly {
                return self
                    .send(json!({"jsonrpc":"2.0","id":request,"result":{
                        "outcome":"cancelled",
                        "feedback":"Read-only side/review session: reply directly with your findings in text instead of calling ExitPlanMode."
                    }}))
                    .await;
            }
            let plan = grok::plan_text(params["planContent"].as_str().unwrap_or_default());
            let asked = crate::state::id();
            (self.emit)(Event::Asked(
                json!({"id":asked,"provider":"grok","name":"ExitPlanMode",
                "kind":"plan","title":"Plan","input":{"plan":plan},
                "detail":{"type":"plan","text":plan},
                "actions":[{"id":"reject","label":"Reject","behavior":"deny"},
                    {"id":"implement","label":"Implement","behavior":"allow"}]}),
            ));
            self.asks.insert(asked, (request.clone(), json!(PLAN)));
            return Ok(());
        }
        if self.start.family == "grok"
            && matches!(method, "_x.ai/ask_user_question" | "x.ai/ask_user_question")
        {
            return self.ask_question(request, params);
        }
        if method != "session/request_permission" {
            return self
                .send(json!({"jsonrpc":"2.0","id":request,
                    "error":{"code":-32601,"message":"Not supported by this host"}}))
                .await;
        }
        let call = &params["toolCall"];
        let id = call["toolCallId"].as_str().unwrap_or_default();
        // What is known of the call: its update laid over it.
        let mut known = self.calls.get(id).cloned().unwrap_or_else(|| json!({}));
        merge_call_update(&mut known, call);
        // Normalize Grok tool metadata (e.g., `glob`/`list_dir` -> `kind: "search"`)
        // BEFORE running the unified permission policy so searches aren't misclassified.
        let known = match self.start.family {
            "grok" => grok::tidy(&known),
            "dsh" => dsh::tidy(&known),
            _ => known,
        };
        let shown = row(id, &known);
        match super::policy::evaluate_acp(&self.start, &known, &shown, false) {
            super::policy::Decision::Allow => {
                let pick = ["allow_once", "allow_always"].iter().find_map(|kind| {
                    params["options"]
                        .as_array()?
                        .iter()
                        .find(|option| option["kind"] == *kind)?["optionId"]
                        .as_str()
                });
                let outcome = match pick {
                    Some(option) => json!({"outcome":"selected","optionId":option}),
                    None => json!({"outcome":"cancelled"}),
                };
                return self
                    .send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                    .await;
            }
            super::policy::Decision::Deny { message } => {
                (self.emit)(Event::PolicyDenied {
                    tool: shown["name"]
                        .as_str()
                        .or_else(|| known["title"].as_str())
                        .unwrap_or("unknown")
                        .to_owned(),
                    reason: "policy_denied".to_owned(),
                    message,
                });
                let pick = ["reject_once", "reject_always"].iter().find_map(|kind| {
                    params["options"]
                        .as_array()?
                        .iter()
                        .find(|option| option["kind"] == *kind)?["optionId"]
                        .as_str()
                });
                let outcome = match pick {
                    Some(option) => json!({"outcome":"selected","optionId":option}),
                    None => json!({"outcome":"cancelled"}),
                };
                return self
                    .send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                    .await;
            }
            super::policy::Decision::Ask => {}
        }
        let input = &known["rawInput"];
        let asked = crate::state::id();
        let always = params["options"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|option| option["kind"] == "allow_always");
        let mut actions = vec![json!({"id":"allow","label":"Allow","behavior":"allow"})];
        if always {
            actions.push(json!({"id":"allow_always","label":"Always allow","behavior":"allow"}));
        }
        actions.push(json!({"id":"deny","label":"Deny","behavior":"deny"}));
        (self.emit)(Event::Asked(
            json!({"id":asked,"provider":self.start.family,"name":shown["name"],
            "kind":"tool","input":if input.is_object() { input.clone() } else { json!({"description":known["title"]}) },
            "detail":shown["detail"],"actions":actions}),
        ));
        self.asks
            .insert(asked, (request.clone(), params["options"].clone()));
        Ok(())
    }

    fn update(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk") => {
                let message = update["messageId"].as_str().map(str::to_owned);
                if message.is_some() && message != self.message {
                    self.fresh = true;
                    self.message = message;
                }
                if let Some(text) = update["content"]["text"].as_str() {
                    self.reply(text);
                }
            }
            Some("agent_thought_chunk") => {
                let Some(text) = update["content"]["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                else {
                    return;
                };
                // Its retries are said as thoughts: normalize into a structured
                // retry row instead of showing as reasoning.
                if self.start.family == "gemini" && text.starts_with("[Retry ") {
                    self.retries = self.retries.saturating_add(1);
                    let (header, why) = text
                        .strip_prefix("[Retry ")
                        .and_then(|rest| rest.split_once("] "))
                        .unwrap_or(("", text));
                    let (attempt, max) = header
                        .split_once('/')
                        .and_then(|(a, b)| {
                            Some((a.trim().parse::<u32>().ok()?, b.trim().parse::<u32>().ok()?))
                        })
                        .unwrap_or((self.retries, 0));
                    self.item(super::retry_item(
                        attempt, max, None, why, 0, "gemini", false,
                    ));
                    return;
                }
                self.fresh = true;
                self.item(json!({"type":"reasoning","text":text}));
            }
            Some(kind @ ("tool_call" | "tool_call_update")) => {
                let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
                    return;
                };
                let terminal = {
                    let call = self.calls.entry(id.clone()).or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *call = json!({});
                    }
                    merge_call_update(call, update);
                    matches!(
                        call["status"].as_str(),
                        Some("completed" | "failed" | "cancelled" | "canceled")
                    )
                };
                let owned_call = if terminal {
                    self.calls.remove(&id)
                } else {
                    None
                };
                let call = owned_call.as_ref().unwrap_or_else(|| &self.calls[&id]);
                if self.start.family == "grok" && grok::hidden(call) {
                    return;
                }
                let shown = if self.start.family == "grok" && call["title"] == "CreatePlan" {
                    let plan = grok::plan_text(&content_text(call));
                    tool(
                        &id,
                        "ExitPlanMode",
                        status(call),
                        json!({"type":"plan","text":plan}),
                        None,
                    )
                } else if self.start.family == "grok" {
                    row(&id, &grok::tidy(call))
                } else if self.start.family == "dsh" {
                    if let Some(todo) = dsh::todos(call) {
                        if kind == "tool_call" {
                            self.item(todo);
                        }
                        return;
                    }
                    row(&id, &dsh::tidy(call))
                } else {
                    row(&id, call)
                };
                self.fresh = true;
                self.item(shown);
            }
            Some("plan") => {
                let items: Vec<_> = update["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| {
                        let status = entry["status"].as_str();
                        json!({
                            "text": entry["content"],
                            "completed": status == Some("completed"),
                            "status": status.unwrap_or("pending"),
                        })
                    })
                    .collect();
                self.item(json!({"type":"todo","items":items,"tasks":true}));
            }
            Some("available_commands_update") => {
                if let Some(list) = super::antigravity::acp_commands(update, self.start.family) {
                    self.compaction.set(&list);
                    (self.emit)(Event::SessionCommands(Some(list)));
                }
            }
            Some("compaction_update" | "compaction_summary_chunk") => {
                if let Some(item) = self.compaction.update(update) {
                    self.item(item);
                }
            }
            Some("config_option_update") if self.has_options() => {
                self.grok_options["configOptions"] = update["configOptions"].clone();
                self.publish_grok_models();
            }
            Some("session_info_update") if self.start.family == "grok" => {
                if let Some(title) = update["title"].as_str().filter(|title| !title.is_empty()) {
                    (self.emit)(Event::Title(title.to_owned()));
                }
            }
            Some("current_mode_update") if self.start.family == "grok" => {
                let Some(mode) = update["currentModeId"].as_str() else {
                    return;
                };
                self.grok_mode = mode.to_owned();
                if self.start.access_policy == super::AccessPolicy::ReadOnly {
                    return;
                }
                // Out of planning once its plan is carried out; into it
                // as Grok Build goes there itself.
                let shown = match (mode, self.start.mode.as_str()) {
                    ("plan", current) if current != "plan" => Some("plan"),
                    (other, "plan") if other != "plan" => Some("default"),
                    _ => None,
                };
                if let Some(shown) = shown {
                    self.start.sync_mode(shown);
                    (self.emit)(Event::Mode(shown.to_owned()));
                }
            }
            Some("current_mode_update") => {
                if self.start.access_policy == super::AccessPolicy::ReadOnly {
                    return;
                }
                if let Some(mode) = update["currentModeId"].as_str() {
                    self.start.sync_mode(mode);
                    (self.emit)(Event::Mode(mode.to_owned()));
                }
            }
            Some("usage_update") => {
                (self.emit)(Event::Usage(
                    json!({"contextWindowUsedTokens":update["used"],"contextWindowMaxTokens":update["size"]}),
                ));
            }
            _ => {}
        }
    }
}

fn initial_prompt_prefix(start: &Start) -> Option<String> {
    super::join_instructions(
        start.append_system_prompt.as_deref(),
        start.fork_fallback_context.as_deref(),
    )
}

fn resume_fallback_prompt_prefix(start: &Start, earlier: Option<&str>) -> Option<String> {
    super::join_instructions(start.append_system_prompt.as_deref(), earlier)
}

fn attach_grok_rules(
    params: &mut Value,
    append_system_prompt: Option<&str>,
    fallback_context: Option<&str>,
) {
    if let Some(rules) = super::join_instructions(append_system_prompt, fallback_context) {
        params["_meta"]["rules"] = json!(rules);
    }
}

fn grok_load_params(mut params: Value, session: &str, start: &Start) -> Value {
    params["sessionId"] = json!(session);
    attach_grok_rules(&mut params, start.append_system_prompt.as_deref(), None);
    params
}

fn grok_new_params(mut params: Value, start: &Start) -> Value {
    attach_grok_rules(
        &mut params,
        start.append_system_prompt.as_deref(),
        start.fork_fallback_context.as_deref(),
    );
    params
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agents_md_is_added_to_what_gemini_reads_unless_it_is_there() {
        assert_eq!(
            with_agents_md(json!({})),
            Some(json!({"context":{"fileName":["AGENTS.md","GEMINI.md"]}}))
        );
        assert_eq!(
            with_agents_md(json!({"ui":{"theme":"x"},"context":{"fileName":"RULES.md"}})),
            Some(json!({"ui":{"theme":"x"},"context":{"fileName":["AGENTS.md","RULES.md"]}}))
        );
        assert_eq!(
            with_agents_md(json!({"context":{"fileName":["GEMINI.md","AGENTS.md"]}})),
            None
        );
        assert_eq!(
            with_agents_md(json!({"context":{"fileName":"AGENTS.md"}})),
            None
        );
    }

    #[test]
    fn a_dotenv_file_is_its_variables() {
        let text = "# keys\nGEMINI_API_KEY=\"k-1\"\nexport GOOGLE_GEMINI_BASE_URL=https://g.example\n\nbad line\nEMPTY=\n";
        assert_eq!(
            dotenv(text),
            [
                ("GEMINI_API_KEY".into(), "k-1".into()),
                ("GOOGLE_GEMINI_BASE_URL".into(), "https://g.example".into()),
                ("EMPTY".into(), String::new()),
            ]
        );
    }

    #[test]
    fn a_call_is_a_row_by_what_it_does() {
        let ran = row(
            "c1",
            &json!({"title":"ls -la","kind":"execute","status":"completed","rawInput":{"command":"ls -la"},
                "content":[{"type":"content","content":{"type":"text","text":"a\nb"}}]}),
        );
        assert_eq!(ran["status"], "completed");
        assert_eq!(ran["detail"]["type"], "shell");
        assert_eq!(ran["detail"]["command"], "ls -la");
        assert_eq!(ran["detail"]["output"], "a\nb");
        let wrote = row(
            "c2",
            &json!({"title":"hello.txt","kind":"edit","status":"pending",
                "content":[{"type":"diff","path":"/w/hello.txt","oldText":null,"newText":"hi\n"}]}),
        );
        assert_eq!(
            (&wrote["status"], &wrote["detail"]),
            (
                &json!("running"),
                &json!({"type":"write","filePath":"/w/hello.txt","content":"hi\n","addedLines":1,"removedLines":0})
            )
        );
        let edited = row(
            "c3",
            &json!({"kind":"edit","status":"failed","content":[{"type":"diff","path":"/w/a","oldText":"ctx\nx\nend\n","newText":"ctx\ny\nz\nend\n"},
                {"type":"content","content":{"type":"text","text":"no such file"}}]}),
        );
        assert_eq!(edited["detail"]["addedLines"], 2);
        assert_eq!(edited["detail"]["removedLines"], 1);
        assert!(edited["detail"].get("oldString").is_none());
        assert!(edited["detail"].get("newString").is_none());
        assert_eq!(
            edited["detail"]["unifiedDiff"],
            "@@ -1,3 +1,4 @@\n ctx\n-x\n+y\n+z\n end\n"
        );
        assert_eq!(edited["error"], "no such file");
        let read = row(
            "c4",
            &json!({"kind":"read","locations":[{"path":"/w/a.rs"}]}),
        );
        assert_eq!(read["detail"], json!({"type":"read","filePath":"/w/a.rs"}));
    }

    #[test]
    fn acp_full_file_and_multi_diff_edits_keep_only_real_diff_and_counts() {
        let old_lines: Vec<String> = (1..=800).map(|i| format!("line {i}")).collect();
        let mut new_lines = old_lines.clone();
        new_lines[400] = "line 401 updated".into();
        new_lines.insert(401, "brand new line".into());
        let big = row(
            "c5",
            &json!({"kind":"edit","status":"completed","content":[{"type":"diff","path":"/w/big.rs",
                "oldText":format!("{}\n", old_lines.join("\n")),
                "newText":format!("{}\n", new_lines.join("\n"))}]}),
        );
        assert_eq!(big["detail"]["addedLines"], 2);
        assert_eq!(big["detail"]["removedLines"], 1);
        assert!(big["detail"].get("oldString").is_none());
        assert!(big["detail"].get("newString").is_none());
        assert!(
            big["detail"]["unifiedDiff"]
                .as_str()
                .unwrap()
                .lines()
                .count()
                < 15
        );

        let multi = row(
            "c6",
            &json!({"kind":"edit","status":"completed","content":[
                {"type":"diff","path":"/w/one.rs","oldText":"a\nb\n","newText":"a\nc\n"},
                {"type":"diff","path":"/w/two.rs","oldText":null,"newText":"x\ny\n"}
            ]}),
        );
        assert_eq!(multi["detail"]["addedLines"], 3);
        assert_eq!(multi["detail"]["removedLines"], 1);
        let diff = multi["detail"]["unifiedDiff"].as_str().unwrap();
        assert!(
            diff.contains("--- a//w/one.rs\n+++ b//w/one.rs\n"),
            "{diff}"
        );
        assert!(
            diff.contains("--- a//w/two.rs\n+++ b//w/two.rs\n"),
            "{diff}"
        );
    }

    #[test]
    fn antigravity_pascal_case_raw_inputs_populate_shell_and_edit_details() {
        let shell = row(
            "ag1",
            &json!({"title":"Run tests","kind":"execute","status":"pending",
                "rawInput":{"CommandLine":"cargo test --all","Cwd":"/w/repo"}}),
        );
        assert_eq!(shell["detail"]["type"], "shell");
        assert_eq!(shell["detail"]["command"], "cargo test --all");
        assert_eq!(shell["detail"]["cwd"], "/w/repo");

        let edit = row(
            "ag2",
            &json!({"title":"edit_file","kind":"edit","status":"pending",
                "rawInput":{"Path":"/w/a.ts","Target":"const a = 1\n","Replacement":"const a = 2\n"}}),
        );
        assert_eq!(edit["detail"]["type"], "edit");
        assert_eq!(edit["detail"]["filePath"], "/w/a.ts");
        assert_eq!(edit["detail"]["addedLines"], 1);
        assert_eq!(edit["detail"]["removedLines"], 1);
        assert!(
            edit["detail"]["unifiedDiff"]
                .as_str()
                .unwrap()
                .contains("-const a = 1")
        );
        assert!(
            edit["detail"]["unifiedDiff"]
                .as_str()
                .unwrap()
                .contains("+const a = 2")
        );

        let write = row(
            "ag3",
            &json!({"title":"write_file","kind":"edit","status":"pending",
                "rawInput":{"Path":"/w/new.txt","Content":"hello\nworld\n"}}),
        );
        assert_eq!(write["detail"]["type"], "write");
        assert_eq!(write["detail"]["filePath"], "/w/new.txt");
        assert_eq!(write["detail"]["content"], "hello\nworld\n");
        assert_eq!(write["detail"]["addedLines"], 2);
    }

    fn test_start(family: &'static str) -> Start {
        Start {
            family,
            cwd: "/repo".into(),
            settings: json!({}),
            session: None,
            model: None,
            thinking: None,
            mode: "default".into(),
            cost: 0.0,
            env: Vec::new(),
            plugins: Vec::new(),
            record: None,
            append_system_prompt: None,
            additional_directories: Vec::new(),
            features: json!({}),
            fork_from: None,
            fork_fallback_context: None,
            access_policy: super::super::AccessPolicy::Standard,
            orchestration: super::super::OrchestrationContext::default(),
        }
    }

    #[test]
    fn gemini_and_dsh_preserve_root_system_prompt_on_initial_and_resume_fallback() {
        for family in ["gemini", "dsh"] {
            let mut start = test_start(family);
            start.append_system_prompt = Some("  orchestration skill hint  ".into());

            assert_eq!(
                initial_prompt_prefix(&start).as_deref(),
                Some("orchestration skill hint")
            );
            assert_eq!(
                resume_fallback_prompt_prefix(&start, None).as_deref(),
                Some("orchestration skill hint")
            );
            assert_eq!(
                resume_fallback_prompt_prefix(
                    &start,
                    Some("<earlier_conversation>hi</earlier_conversation>")
                )
                .as_deref(),
                Some("orchestration skill hint\n\n<earlier_conversation>hi</earlier_conversation>")
            );

            start.fork_fallback_context = Some("portable brief".into());
            assert_eq!(
                initial_prompt_prefix(&start).as_deref(),
                Some("orchestration skill hint\n\nportable brief")
            );

            start.append_system_prompt = Some("   ".into());
            start.fork_fallback_context = None;
            assert_eq!(initial_prompt_prefix(&start), None);
            assert_eq!(
                resume_fallback_prompt_prefix(&start, Some("earlier only")).as_deref(),
                Some("earlier only")
            );
        }
    }

    #[test]
    fn grok_load_and_new_params_preserve_system_prompt_rules() {
        let mut start = test_start("grok");
        start.append_system_prompt = Some("  root orchestration rules  ".into());
        start.fork_fallback_context = Some("portable brief".into());

        let base = json!({
            "cwd": "/repo",
            "mcpServers": [],
            "_meta": grok::session_meta("aries:test", "auto"),
        });

        let loaded = grok_load_params(base.clone(), "sess-42", &start);
        assert_eq!(loaded["sessionId"], "sess-42");
        assert_eq!(loaded["_meta"]["rules"], "root orchestration rules");
        assert_eq!(loaded["_meta"]["autoMode"], true);

        let created = grok_new_params(base.clone(), &start);
        assert_eq!(
            created["_meta"]["rules"],
            "root orchestration rules\n\nportable brief"
        );

        start.append_system_prompt = Some("   ".into());
        let loaded_empty = grok_load_params(base, "sess-42", &start);
        assert_eq!(loaded_empty["sessionId"], "sess-42");
        assert!(loaded_empty["_meta"].get("rules").is_none());
    }

    #[test]
    fn mcp_tool_calls_with_execute_kind_preserve_input_and_avoid_shell_projection() {
        let direct = row(
            "m1",
            &json!({
                "title": "MCP Tool aries_orch",
                "kind": "execute",
                "status": "completed",
                "_meta": {"is_mcp_tool_call": true},
                "rawInput": {"action": "delegate", "to": "codex", "label": "pr6-wave1a"},
                "content": [{"type": "content", "content": {"type": "text", "text": "{\"workerId\":\"w1\"}"}}]
            }),
        );
        assert_eq!(direct["name"], "MCP Tool aries_orch");
        assert_eq!(direct["detail"]["type"], "unknown");
        assert_eq!(direct["detail"]["input"]["action"], "delegate");
        assert_eq!(direct["detail"]["input"]["to"], "codex");
        assert_eq!(direct["detail"]["input"]["label"], "pr6-wave1a");
        assert_eq!(direct["detail"]["output"], "{\"workerId\":\"w1\"}");

        let wrapped = row(
            "m2",
            &json!({
                "title": "call_mcp_tool",
                "kind": "execute",
                "status": "completed",
                "rawInput": {
                    "ServerName": "aries_orch",
                    "ToolName": "aries_orch",
                    "Arguments": "{\"action\":\"targets\"}"
                },
                "content": [{"type": "content", "content": {"type": "text", "text": "{\"providers\":[]}"}}]
            }),
        );
        assert_eq!(wrapped["name"], "aries_orch/aries_orch");
        assert_eq!(wrapped["detail"]["type"], "unknown");
        assert_eq!(wrapped["detail"]["input"]["action"], "targets");

        let by_title = row(
            "m3",
            &json!({
                "title": "MCP Tool aries_orch",
                "kind": "execute",
                "status": "running",
                "rawInput": {"action": "wait", "workerId": "w1"}
            }),
        );
        assert_eq!(by_title["detail"]["type"], "unknown");
        assert_eq!(by_title["detail"]["input"]["action"], "wait");

        let shell = row(
            "s1",
            &json!({
                "title": "MCP Tool echo",
                "kind": "execute",
                "status": "completed",
                "rawInput": {"CommandLine": "echo hi"}
            }),
        );
        assert_eq!(shell["detail"]["type"], "shell");
        assert_eq!(shell["detail"]["command"], "echo hi");

        let mut merged = json!({
            "title": "MCP Tool aries_orch",
            "kind": "execute",
            "status": "in_progress",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": {"action": "delegate", "to": "codex", "label": "wave-1"}
        });
        merge_call_update(
            &mut merged,
            &json!({
                "sessionUpdate": "tool_call_update",
                "status": "completed",
                "_meta": {"latencyMs": 42},
                "rawInput": {},
                "content": [{"type": "content", "content": {"type": "text", "text": "{\"workerId\":\"w9\"}"}}]
            }),
        );
        let projected = row("m4", &merged);
        assert_eq!(projected["detail"]["type"], "unknown");
        assert_eq!(projected["detail"]["input"]["action"], "delegate");
        assert_eq!(projected["detail"]["input"]["label"], "wave-1");
        assert_eq!(merged["_meta"]["is_mcp_tool_call"], true);
        assert_eq!(merged["_meta"]["latencyMs"], 42);

        let string_wrapped = row(
            "m5",
            &json!({
                "title": "default_api:call_mcp_tool",
                "kind": "execute",
                "status": "completed",
                "_meta": {"is_mcp_tool_call": true},
                "rawInput": "{\"ServerName\":\"aries_orch\",\"ToolName\":\"aries_orch\",\"Arguments\":\"{\\\"action\\\":\\\"targets\\\"}\"}"
            }),
        );
        assert_eq!(string_wrapped["name"], "aries_orch/aries_orch");
        assert_eq!(string_wrapped["detail"]["input"]["action"], "targets");

        let err_with_content = row(
            "m6",
            &json!({
                "title": "MCP Tool aries_orch",
                "kind": "execute",
                "status": "completed",
                "_meta": {"is_mcp_tool_call": true},
                "rawInput": {"action": "wait", "workerId": "w1"},
                "content": [{"type": "content", "content": {"type": "text", "text": "rate limited"}}],
                "rawOutput": {"isError": true}
            }),
        );
        assert_eq!(err_with_content["detail"]["outputIsError"], true);
        assert_eq!(err_with_content["detail"]["orchActions"], json!(["wait"]));
        assert!(err_with_content["detail"].get("orchWorkers").is_none());
    }
}
