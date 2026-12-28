//! Agents: the host's own coding CLIs,
//! each driven over the protocol its CLI speaks to a program (Claude
//! Code's stream of JSON with its control requests, Codex's app server,
//! the Agent Client Protocol of Gemini CLI, Grok Build, DeepSeek Harness and
//! Antigravity CLI).
//!
//! An agent here is a session that outlives its process: it is given
//! commands (a prompt, a stop, an answer to what it asked) and says what
//! happens as events, and starts its CLI when there is something to do,
//! resuming the conversation the CLI keeps under the session's id. The
//! process goes after a while with nothing to do and comes back with the
//! next prompt.

pub(crate) mod acp;
pub(crate) mod antigravity;
pub(crate) mod claude;
pub(crate) mod codex;
pub(crate) mod compaction;
pub(crate) mod complete;
pub(crate) mod diff;
pub(crate) mod dsh;
pub(crate) mod elicitation;
pub(crate) mod grok;
pub(crate) mod install;
pub(crate) mod policy;

pub use policy::{AccessPolicy, OrchestrationContext};

use serde_json::{Value, json};
use std::{
    cell::RefCell, collections::VecDeque, env, io, path::PathBuf, process::Stdio, rc::Rc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout},
    sync::mpsc,
};

/// How long an agent's process stays with nothing running in it.
const IDLE: Duration = Duration::from_secs(15 * 60);

/// How long a question that need not hold the agent up waits for an
/// answer before the agent goes on without one: as Codex's own client
/// does, a minute unremarked and then a minute counted down.
pub const QUESTION_GRACE: Duration = Duration::from_secs(120);

/// What the agent is told when no one answered its question in time.
pub const UNANSWERED: &str = "The user did not answer within 2 minutes and may be away. \
Do not ask again or wait: go on with the option you recommended (or your best judgment), \
and say in your reply which assumption you made so the user can correct it.";

/// When a question asked now goes unanswered (Unix milliseconds): the
/// `autoResolveAt` of a question that need not hold the agent up.
/// `ARIES_QUESTION_GRACE_MS` sets another grace (tests).
pub fn auto_resolve_at() -> i64 {
    let grace = env::var("ARIES_QUESTION_GRACE_MS")
        .ok()
        .and_then(|ms| ms.trim().parse::<i64>().ok())
        .unwrap_or(QUESTION_GRACE.as_millis() as i64);
    chrono::Utc::now().timestamp_millis() + grace
}

pub enum Command {
    /// Into the turn underway if there is one, else a new turn. `id`:
    /// the message's own, which a later rewind names it by.
    Prompt {
        id: String,
        text: String,
        images: Vec<Value>,
    },
    /// Back to before the message `message`: the files it and what
    /// followed changed, the conversation from it on, or both. `turns`:
    /// how many of the person's messages that is, counted from the end.
    Rewind {
        message: String,
        turns: u64,
        files: bool,
        conversation: bool,
    },
    /// Stops something the agent left running, by the id it was told
    /// of under.
    StopTask(String),
    Interrupt,
    /// The client's answer to the permission `id`.
    Answer {
        id: String,
        response: Value,
    },
    Mode(String),
    Model(Option<String>),
    Thinking(Option<String>),
    /// Keeps an idle CLI process warm while Aries-orchestrated child workers are still running.
    KeepAlive,
}

pub enum Event {
    /// The id the CLI keeps the conversation under.
    Session(String),
    /// One item of the timeline's stream.
    Item(Value),
    /// The agent waits on this.
    Asked(Value),
    /// It no longer waits on the permission of this id.
    Settled(String),
    Usage(Value),
    Mode(String),
    Model(String),
    Thinking(String),
    Title(String),
    /// The commands the CLI has where the agent runs.
    Commands(Value),
    SessionCommands(Option<Value>),
    /// The provider discovered its model catalog.
    ProviderModels,
    /// An agent this one started, by its id: what is known of it now
    /// (`title`, `subtitle`, `status`), to add to what was.
    Subagent(Value),
    /// An item of that agent's own timeline.
    Sub {
        id: String,
        item: Value,
    },
    /// What the agent has running in the background now: each with an
    /// `id`, a `kind` and a `description`.
    Background(Value),
    /// A rewind is done, or why it could not be.
    Rewound(Result<(), String>),
    /// What the user will likely say next, as the CLI guesses it once a
    /// turn is over.
    Suggestion(String),
    /// Resolved parent-context inheritance mode for a supervised child session
    /// (`"fork"` when native session/thread forking succeeded, `"brief"` when
    /// portable context fallback was used).
    ContextMode(String),
    /// A turn is underway.
    Busy,
    /// Live forward progress (e.g. streaming command output or native subagent
    /// deltas) that does not produce a timeline item of its own.
    Activity,
    /// A provider adapter rejected a tool request under the compiled execution
    /// policy. This structured signal lets orchestration classify the turn
    /// without parsing provider-specific English error strings.
    PolicyDenied {
        tool: String,
        reason: String,
        message: String,
    },
    /// Nothing is; how what was underway ended.
    Idle(Outcome),
}

/// Semantic classification of a failed turn, normalized by each provider adapter
/// from protocol error codes, HTTP status, or transport diagnostics so the host's
/// generic recovery state machine can decide whether automatic recovery is safe.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    /// Transient transport/network/upstream availability failure (offline, DNS,
    /// connection reset, SSE/WebSocket drop, HTTP 5xx/529, gateway timeout).
    TransientNetwork,
    /// Quota or rate limit (429, quota exhausted, plan limit).
    RateLimited,
    /// The plan's usage limit, which lifts at `lifts` (Unix seconds): the
    /// conversation goes on by itself then (`limits`).
    UsageLimit { lifts: i64 },
    /// Authentication / sign-in required. Never auto-retried.
    Auth,
    /// Non-recoverable request/tool/context/runtime failure. Never auto-retried.
    Fatal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Canceled,
    Failed { kind: FailureKind, message: String },
}

impl Outcome {
    pub fn failed(message: impl Into<String>) -> Self {
        let message = message.into();
        let kind = classify_failure(None, &message);
        Self::Failed { kind, message }
    }

    pub fn failed_with(kind: FailureKind, message: impl Into<String>) -> Self {
        Self::Failed {
            kind,
            message: message.into(),
        }
    }

    pub fn failure_message(&self) -> Option<&str> {
        match self {
            Self::Failed { message, .. } => Some(message.as_str()),
            _ => None,
        }
    }

    pub fn is_transient_network(&self) -> bool {
        matches!(
            self,
            Self::Failed {
                kind: FailureKind::TransientNetwork,
                ..
            }
        )
    }
}

/// Classifies a turn failure into a normalized `FailureKind` from an optional HTTP
/// status code and error message. Auth and quota errors take precedence so they are
/// never misclassified as transient network failures.
pub fn classify_failure(status: Option<u64>, message: &str) -> FailureKind {
    let lower = message.to_ascii_lowercase();
    if matches!(status, Some(401 | 403))
        || [
            "not signed in",
            "sign in",
            "unauthorized",
            "invalid api key",
            "authentication",
            "token expired",
            "login required",
            "grok login",
            "claude login",
            "codex login",
            "no usable api key",
            "access denied",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return FailureKind::Auth;
    }
    if status == Some(429)
        || [
            "rate limit",
            "too many requests",
            "quota",
            "credit",
            "billing",
            "usage limit",
            "weekly usage",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return FailureKind::RateLimited;
    }
    // Local CLI startup timeouts are not remote network disconnects.
    if lower.contains("did not start in time")
        || lower.contains("did not report its version in time")
    {
        return FailureKind::Fatal;
    }
    if matches!(status, Some(408 | 500 | 502 | 503 | 504 | 520..=529))
        || [
            "network issue",
            "network error",
            "network is unreachable",
            "no internet",
            "offline",
            "econnreset",
            "econnrefused",
            "etimedout",
            "enotfound",
            "eai_again",
            "ehostunreach",
            "enetunreach",
            "econnaborted",
            "connection reset",
            "connection refused",
            "connection closed",
            "connection lost",
            "connection error",
            "connection timed out",
            "failed to connect",
            "could not connect",
            "unable to connect",
            "socket hang up",
            "unexpected eof",
            "broken pipe",
            "stream disconnected",
            "stream ended unexpectedly",
            "stream interrupted",
            "fetch failed",
            "dns",
            "timed out",
            "timeout",
            "tls handshake",
            "ssl handshake",
            "bad gateway",
            "service unavailable",
            "gateway timeout",
            "temporarily unavailable",
            "overloaded_error",
            "http 500",
            "http 502",
            "http 503",
            "http 504",
            "http 529",
            "status 502",
            "status 503",
            "status 504",
            "status 529",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return FailureKind::TransientNetwork;
    }
    FailureKind::Fatal
}

/// Detects a synthetic warning message emitted as assistant text when a provider
/// CLI reports a transient network failure without returning a protocol error
/// (e.g. `⚠ There was a network issue connecting to the server, please try again.`).
/// Returns the cleaned error message if it is a synthetic transient network warning.
pub fn synthetic_network_warning(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let rest = trimmed
        .strip_prefix("⚠\u{fe0f}")
        .or_else(|| trimmed.strip_prefix('⚠'))?
        .trim();
    if rest.is_empty() || rest.contains('\n') || rest.chars().count() > 300 {
        return None;
    }
    (classify_failure(None, rest) == FailureKind::TransientNetwork).then(|| rest.to_owned())
}

/// Builds a structured `retry` timeline item shared by provider-native retries
/// and host-level network recovery.
pub fn retry_item(
    attempt: u32,
    max: u32,
    status: Option<u64>,
    error: &str,
    delay_ms: u64,
    source: &str,
    waiting_for_network: bool,
) -> Value {
    let mut item = json!({
        "type": "retry",
        "attempt": attempt,
        "max": max,
        "error": error,
        "delayMs": delay_ms,
        "source": source,
    });
    if let Some(code) = status {
        item["status"] = json!(code);
    }
    if waiting_for_network {
        item["waitingForNetwork"] = json!(true);
    }
    item
}

/// Builds a structured `retry` timeline item indicating that host recovery has
/// dispatched the retry/continuation and is waiting for the provider's response.
pub fn resuming_item(attempt: u32, max: u32, error: &str) -> Value {
    json!({
        "type": "retry",
        "attempt": attempt,
        "max": max,
        "error": error,
        "delayMs": 0,
        "source": "aries",
        "resuming": true,
    })
}

/// What an agent starts as: its record's settings and its provider's.
pub struct Start {
    pub family: &'static str,
    pub cwd: String,
    pub settings: Value,
    pub session: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub mode: String,
    pub cost: f64,
    /// What its CLI's environment has over the service's: an automation's
    /// run is told which run it is, and where `aries` is.
    pub env: Vec<(String, String)>,
    /// Folders its CLI loads as plugins of its own kind (Claude Code's
    /// `--plugin-dir`): the skills the plugin of an automation brings.
    pub plugins: Vec<String>,
    /// The service's own record of the conversation (its timeline's log):
    /// what was said is taken from it when the CLI has lost its own.
    pub record: Option<std::path::PathBuf>,
    /// Extra instructions appended to the agent's system prompt (`appendSystemPrompt` in config).
    pub append_system_prompt: Option<String>,
    /// Extra directories the agent may access (`--add-dir` / ACP `additionalDirectories`).
    pub additional_directories: Vec<String>,
    /// Provider-specific feature values (e.g. Antigravity `sandbox`, `agent`).
    pub features: Value,
    /// Parent provider session / thread ID to natively fork on initial open
    /// (Claude `--resume <id> --fork-session`, Codex `thread/fork`, ACP `session/fork`).
    /// Consumed once: after the child obtains its own session ID, subsequent restarts
    /// resume `Start.session` directly.
    pub fork_from: Option<String>,
    /// Portable parent context brief injected automatically when native forking
    /// is unsupported or fails at runtime (or for cross-provider side chats / reviews).
    pub fork_fallback_context: Option<String>,
    /// Native execution & permission policy enforced by every provider adapter.
    pub access_policy: AccessPolicy,
    /// Orchestration identity & home directory for source-level auto-approval of
    /// Aries's own delegation CLI / MCP tool / skill reads.
    pub orchestration: OrchestrationContext,
}

impl Start {
    /// Updates `self.mode` and keeps policy autonomy aligned when the user
    /// changes a live worker's permission mode.
    pub(crate) fn sync_mode(&mut self, mode: &str) {
        self.mode = mode.to_owned();
        if let AccessPolicy::IsolatedDir {
            ref mut autonomous, ..
        } = self.access_policy
        {
            *autonomous = mode_rank(self.family, mode) >= 2;
        }
    }
}

/// Host-managed stdio MCP server spec for `aries mcp-orch`, injected ONLY for
/// sessions where `start.orchestration.can_orchestrate` is `true`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OrchMcpSpec {
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// Resolves the host-managed `aries mcp-orch` stdio MCP server config for an
/// eligible session: the whole tool with `can_orchestrate`, only messages to
/// mentioned conversations with `can_message` alone. Returns `None` for read-only
/// workers, side chats, or agents at `MAX_DEPTH`.
pub(crate) fn orch_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    if !start.orchestration.can_orchestrate && !start.orchestration.can_message {
        return None;
    }
    let home = start.orchestration.aries_home.as_deref()?;
    let bin = aries_bin(home);
    let home_str = home.display().to_string();
    let mut env = Vec::new();
    for key in ["ARIES_AGENT_TOKEN", "ARIES_AGENT_ID", "ARIES_SERVICE_HOME"] {
        if let Some((_, val)) = start.env.iter().find(|(k, _)| k == key) {
            env.push((key.to_owned(), val.clone()));
        } else if key == "ARIES_SERVICE_HOME" {
            env.push((key.to_owned(), home_str.clone()));
        }
    }
    let mut args = vec!["mcp-orch".to_owned(), "--home".to_owned(), home_str];
    if !start.orchestration.can_orchestrate {
        args.push(crate::orchestration::MESSAGES_ONLY.to_owned());
    }
    Some(OrchMcpSpec {
        command: bin.display().to_string(),
        args,
        env,
    })
}

/// The `aries` program the agents run: `<home>/bin/aries`.
pub(crate) fn aries_bin(home: &std::path::Path) -> std::path::PathBuf {
    let candidate = home.join("bin").join("aries");
    #[cfg(unix)]
    {
        candidate
    }
    #[cfg(not(unix))]
    {
        if candidate.is_file() {
            candidate
        } else {
            std::env::current_exe().unwrap_or(candidate)
        }
    }
}

/// The shared memory's stdio MCP server (`aries mcp-memory`), given every
/// session while memory is on; its token (`ARIES_MEMORY_TOKEN`) is passed
/// by name, kept out of the CLI's arguments.
pub(crate) fn memory_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    if !start.orchestration.memory {
        return None;
    }
    let home = start.orchestration.aries_home.as_deref()?;
    let token = start.env.iter().find(|(k, _)| k == "ARIES_MEMORY_TOKEN")?;
    let home_str = home.display().to_string();
    Some(OrchMcpSpec {
        command: aries_bin(home).display().to_string(),
        args: vec!["mcp-memory".to_owned(), "--home".to_owned(), home_str],
        env: vec![token.clone()],
    })
}

/// The follow-ups stdio MCP server (`aries mcp-todo`), given every session
/// while follow-ups are enabled; its token (`ARIES_TODO_TOKEN`) is passed
/// by name, kept out of the CLI's arguments.
pub(crate) fn todo_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    if !start.orchestration.todo {
        return None;
    }
    let home = start.orchestration.aries_home.as_deref()?;
    let token = start.env.iter().find(|(k, _)| k == "ARIES_TODO_TOKEN")?;
    let home_str = home.display().to_string();
    Some(OrchMcpSpec {
        command: aries_bin(home).display().to_string(),
        args: vec!["mcp-todo".to_owned(), "--home".to_owned(), home_str],
        env: vec![token.clone()],
    })
}

/// The computer-use stdio MCP server (Cua Driver, [`crate::computer`]),
/// given every session while computer use is on and the driver is here.
/// Its variables (telemetry off) are in the session's own environment too,
/// for the CLIs that pass on only what is named (Codex `env_vars`).
pub(crate) fn computer_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    let driver = start.orchestration.computer.as_deref()?;
    Some(OrchMcpSpec {
        command: driver.display().to_string(),
        args: crate::computer::args(),
        env: crate::computer::QUIET
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect(),
    })
}

/// OpenSkydive's stdio MCP server, given a session while web pages go
/// through it ([`crate::computer::skydive_for_session`]).
pub(crate) fn skydive_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    let program = start.orchestration.skydive.as_deref()?;
    Some(OrchMcpSpec {
        command: program.display().to_string(),
        args: crate::computer::SKYDIVE_ARGS.map(str::to_owned).to_vec(),
        env: Vec::new(),
    })
}

/// `skydive_mcp_spec(start)` as an ACP `mcpServers` stdio entry.
pub(crate) fn acp_skydive_mcp_server(start: &Start) -> Option<Value> {
    let spec = skydive_mcp_spec(start)?;
    Some(json!({
        "name": crate::computer::SKYDIVE,
        "command": spec.command,
        "args": spec.args,
        "env": [],
    }))
}

/// `computer_mcp_spec(start)` as an ACP `mcpServers` stdio entry.
pub(crate) fn acp_computer_mcp_server(start: &Start) -> Option<Value> {
    let spec = computer_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": crate::computer::SERVER,
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

/// `memory_mcp_spec(start)` as an ACP `mcpServers` stdio entry.
pub(crate) fn acp_memory_mcp_server(start: &Start) -> Option<Value> {
    let spec = memory_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": "aries_memory",
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

/// `todo_mcp_spec(start)` as an ACP `mcpServers` stdio entry.
pub(crate) fn acp_todo_mcp_server(start: &Start) -> Option<Value> {
    let spec = todo_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": "aries_todo",
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

/// Formats `orch_mcp_spec(start)` as an ACP `mcpServers` stdio entry.
pub(crate) fn acp_orch_mcp_server(start: &Start) -> Option<Value> {
    let spec = orch_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": "aries_orch",
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

/// ACP `mcpServers` list: `aries_orch` if eligible, `aries_memory` while
/// memory is on, and `cua-driver` while computer use is on (`openskydive`
/// with it, while web pages go through that).
pub(crate) fn acp_orch_mcp_servers(start: &Start) -> Vec<Value> {
    acp_orch_mcp_server(start)
        .into_iter()
        .chain(acp_memory_mcp_server(start))
        .chain(acp_todo_mcp_server(start))
        .chain(acp_computer_mcp_server(start))
        .chain(acp_skydive_mcp_server(start))
        .collect()
}

/// Combines two optional instruction fragments cleanly with a blank line separator.
pub(crate) fn join_instructions(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (
        a.map(str::trim).filter(|s| !s.is_empty()),
        b.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (Some(x), Some(y)) => Some(format!("{x}\n\n{y}")),
        (Some(x), None) => Some(x.to_owned()),
        (None, Some(y)) => Some(y.to_owned()),
        (None, None) => None,
    }
}

/// What was said in a conversation before its last message, from the
/// service's record, as text a new session can be told: as T3 Code hands
/// a conversation over when its CLI no longer has it. The most recent
/// part only, at most about `limit` characters.
pub fn earlier(record: &std::path::Path, limit: usize) -> Option<String> {
    let timeline = crate::timeline::Timeline::load(record.to_path_buf()).ok()?;
    let said: Vec<(&str, String)> = timeline
        .items()
        .filter_map(|item| match item["type"].as_str() {
            Some("user_message") => format_earlier_user_message(item).map(|text| ("User", text)),
            Some("assistant_message") => item["text"]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(|text| ("Assistant", text.to_owned())),
            _ => None,
        })
        .collect();
    let last = said.iter().rposition(|(who, _)| *who == "User")?;
    let mut lines = Vec::new();
    let mut length = 0;
    for (who, text) in said[..last].iter().rev() {
        let line = format!("{who}: {}", text.trim());
        length += line.chars().count();
        if length > limit && !lines.is_empty() {
            break;
        }
        lines.push(line);
    }
    if lines.is_empty() {
        return None;
    }
    lines.reverse();
    Some(lines.join("\n\n"))
}

fn format_diff_stat(diff: &Value) -> Option<String> {
    if let Some(text) = diff.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(text.to_owned());
    }
    let obj = diff.as_object()?;
    let additions = obj.get("additions").and_then(Value::as_u64).unwrap_or(0);
    let deletions = obj.get("deletions").and_then(Value::as_u64).unwrap_or(0);
    let files: Vec<&str> = obj
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .collect();
    if additions == 0 && deletions == 0 && files.is_empty() {
        return None;
    }
    if files.is_empty() {
        Some(format!("+{additions}/-{deletions}"))
    } else {
        let shown: Vec<&str> = files.iter().copied().take(8).collect();
        let more = files.len().saturating_sub(shown.len());
        if more > 0 {
            Some(format!(
                "+{additions}/-{deletions} ({}, +{more} more)",
                shown.join(", ")
            ))
        } else {
            Some(format!("+{additions}/-{deletions} ({})", shown.join(", ")))
        }
    }
}

fn format_orchestration_worker(worker: &Value) -> Option<String> {
    if !worker.is_object() {
        return None;
    }
    let label = worker["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            worker["workerId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("worker");
    let provider = worker["provider"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let status = worker["status"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let mut summary = match provider {
        Some(provider) => format!("- {label} ({provider}): {status}"),
        None => format!("- {label}: {status}"),
    };
    if let Some(diff) = worker.get("diffStat").and_then(format_diff_stat) {
        summary.push_str(&format!(" | diff: {diff}"));
    }
    if let Some(error) = worker["error"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        summary.push_str(&format!(" | error: {error}"));
    }
    Some(summary)
}

fn format_earlier_user_message(item: &Value) -> Option<String> {
    let base = item["text"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let workers: Vec<String> = if item["source"].as_str() == Some("orchestration") {
        item.pointer("/orchestration/workers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(format_orchestration_worker)
            .collect()
    } else {
        Vec::new()
    };
    if workers.is_empty() {
        return base.map(str::to_owned);
    }
    let worker_block = format!("[orchestration workers]\n{}", workers.join("\n"));
    match base {
        Some(text) => Some(format!("{text}\n{worker_block}")),
        None => Some(worker_block),
    }
}

pub type Emit = Box<dyn FnMut(Event)>;

/// Starts the agent's session on this thread's `LocalSet`; it ends when
/// the sender is dropped or the returned task handle is aborted, and its
/// process with it.
///
/// First the 1Password `references` (name, reference, account) are read into its
/// environment: what is said meanwhile waits in its inbox. One that
/// cannot be read is left out.
pub fn start(
    mut start: Start,
    experiments: crate::experiments::LiveExperiments,
    references: crate::vars::References,
    outdated: crate::models::watch::Outdated,
    emit: Emit,
) -> (mpsc::UnboundedSender<Command>, tokio::task::JoinHandle<()>) {
    let (commands, inbox) = mpsc::unbounded_channel();
    let task = tokio::task::spawn_local(async move {
        if !references.is_empty() {
            let (values, failed) =
                crate::vars::resolve(start.orchestration.aries_home.as_deref(), &references).await;
            for (name, why) in failed {
                eprintln!("Environment variable {name} not set from 1Password: {why}");
            }
            for (name, value) in values {
                match start.env.iter_mut().find(|(key, _)| *key == name) {
                    Some(entry) => entry.1 = value,
                    None => start.env.push((name, value)),
                }
            }
        }
        if start.family == "codex" {
            codex::run(start, experiments, inbox, emit).await
        } else if matches!(start.family, "gemini" | "grok" | "dsh") {
            acp::run(start, experiments, inbox, emit, outdated).await
        } else if start.family == "antigravity" {
            antigravity::run(start, inbox, emit, outdated).await
        } else {
            claude::run(start, experiments, inbox, emit).await
        }
    });
    (commands, task)
}

/// The commands `family`'s CLI offers in `cwd`, as a client lists them
/// when `/` is typed, and whether that is all of them: Codex's without
/// its skills (it did not list them) are not, and are asked for again
/// rather than kept.
pub async fn commands(
    family: &str,
    settings: &Value,
    cwd: &str,
    outdated: &crate::models::watch::Outdated,
) -> io::Result<(Value, bool)> {
    match family {
        "claude" => claude::commands(settings, cwd)
            .await
            .map(|list| (list, true)),
        "codex" => codex::commands(settings, cwd).await,
        "antigravity" => antigravity::commands(settings, cwd, outdated)
            .await
            .map(|list| (list, true)),
        _ => Ok((json!([]), true)),
    }
}

/// What can be said of a provider's CLI on this host, for a person to
/// read or paste into a report: where it is, its version, where it
/// keeps its files and what it would start on.
pub async fn diagnostic(provider: &str, settings: &Value) -> String {
    let Some(family) = family(provider, settings) else {
        return format!("{provider}\n  Not a provider this host runs");
    };
    let name = match family {
        "codex" => "Codex",
        "gemini" => "Gemini CLI",
        "grok" => "Grok Build",
        "dsh" => dsh::NAME,
        "antigravity" => "Antigravity CLI",
        _ => "Claude Code",
    };
    let Some(program) = executable(family, settings) else {
        return format!("{name}\n  Not installed on this host");
    };
    let version = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new(&program)
            .arg("--version")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
    .filter(|version| !version.is_empty())
    .unwrap_or_else(|| "did not answer".to_owned());
    let (variable, usual) = match family {
        "codex" => ("CODEX_HOME", ".codex"),
        "gemini" => ("GEMINI_CLI_HOME", ".gemini"),
        "grok" => ("GROK_HOME", ".grok"),
        "dsh" => ("DSH_HOME", ".dsh"),
        "antigravity" => (antigravity::HOME_VAR, antigravity::DEFAULT_HOME),
        _ => ("CLAUDE_CONFIG_DIR", ".claude"),
    };
    let models = crate::models::list(family, settings);
    let starts = models
        .iter()
        .find(|model| model["isDefault"] == true)
        .map(|model| {
            format!(
                "{} ({})",
                model["label"].as_str().unwrap_or_default(),
                model["defaultThinkingOptionId"]
                    .as_str()
                    .unwrap_or("default effort")
            )
        })
        .unwrap_or_else(|| "its own default".to_owned());
    let endpoint = settings["env"]
        .as_object()
        .into_iter()
        .flatten()
        .find(|(key, _)| key.ends_with("_BASE_URL"))
        .and_then(|(_, value)| value.as_str())
        .unwrap_or("its own");
    // Whether it is signed in, as a client reads it: Antigravity's sign-in
    // is its own folder's (its key in its settings, or its credentials
    // file, of which only the being there is looked at).
    // Codex's, as its app server says it (not through an endpoint of the
    // provider's own, which needs no sign-in). Grok Build's, as its CLI
    // says it (`grok models`), never read out of its credentials.
    let auth = if family == "antigravity" {
        format!("\n  Auth: {}", antigravity::auth_status(settings))
    } else if family == "codex" && settings["env"]["OPENAI_BASE_URL"].is_null() {
        codex::account(settings)
            .await
            .map(|auth| format!("\n  Auth: {auth}"))
            .unwrap_or_default()
    } else if family == "grok" {
        grok::account(provider, settings)
            .await
            .map(|auth| format!("\n  Auth: {auth}"))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let files = if family == "antigravity" {
        antigravity::home(settings)
            .unwrap_or_else(|| crate::models::kept(settings, variable, usual))
    } else {
        crate::models::kept(settings, variable, usual)
    };
    format!(
        "{name}\n  Binary: {}\n  Version: {version}\n  Files: {}\n  Models listed: {}\n  Starts on: {starts}\n  Endpoint: {endpoint}{auth}",
        program.display(),
        files.display(),
        models.len()
    )
}

pub(crate) fn binary(provider: &str) -> Option<PathBuf> {
    if !matches!(
        provider,
        "codex" | "claude" | "gemini" | "antigravity" | "grok" | "dsh"
    ) {
        return None;
    }
    // Antigravity's CLI is `agy` (`antigravity` may be its editor's).
    let provider = if provider == "antigravity" {
        antigravity::PROGRAM
    } else {
        provider
    };
    on_host(provider)
}

/// Where `provider` (a program's name) is on this host: on the service's
/// `PATH`, or where the CLIs and their tools are usually installed. On
/// Windows under any of the names a command runs by (`claude.exe`,
/// `gemini.cmd`), and in the folders its installers use.
pub(crate) fn on_host(provider: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .collect();
    // Where the CLIs are installed, for a service started with a bare
    // `PATH` (an app opened from the Finder has no shell's).
    let home = env::var_os("HOME").map(PathBuf::from);
    if let Some(home) = &home {
        for dir in [
            ".local/bin",
            ".claude/local",
            ".bun/bin",
            ".npm-global/bin",
            ".volta/bin",
        ] {
            dirs.push(home.join(dir));
        }
        if provider == "grok" {
            dirs.push(home.join(".grok/bin"));
        }
    }
    if cfg!(windows) {
        // npm's global folder (Gemini CLI, Codex from npm), and where the
        // PowerShell installers put Codex (`install.ps1`) and Antigravity's
        // `agy`.
        if let Some(roaming) = env::var_os("APPDATA").map(PathBuf::from) {
            dirs.push(roaming.join("npm"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            dirs.push(
                local
                    .join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin"),
            );
            dirs.push(local.join("agy").join("bin"));
        }
        if let Some(programs) = env::var_os("ProgramFiles").map(PathBuf::from) {
            dirs.push(programs.join("nodejs"));
        }
    } else {
        for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
            dirs.push(PathBuf::from(dir));
        }
    }
    // Installed with npm under nvm (Gemini CLI's own way): the newest
    // Node's first.
    if let Some(home) = &home {
        let mut nodes: Vec<PathBuf> = std::fs::read_dir(home.join(".nvm/versions/node"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join("bin"))
            .collect();
        nodes.sort_by_key(|path| std::cmp::Reverse(node_version(path)));
        dirs.extend(nodes);
    }
    if let Some(found) = dirs
        .iter()
        .find_map(|dir| crate::platform::in_dir(dir, provider))
    {
        return Some(found);
    }
    if cfg!(target_os = "macos") && provider == "codex" {
        for app in ["ChatGPT", "Codex"] {
            let path = PathBuf::from(format!(
                "/Applications/{app}.app/Contents/Resources/codex-cli/bin/codex"
            ));
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

/// The Node version a path under `~/.nvm/versions/node/v<version>/` is of.
fn node_version(path: &std::path::Path) -> Vec<u64> {
    path.components()
        .filter_map(|part| part.as_os_str().to_str()?.strip_prefix('v'))
        .find_map(|version| version.split('.').map(|n| n.parse().ok()).collect())
        .unwrap_or_default()
}

pub(crate) fn executable(family: &str, settings: &Value) -> Option<PathBuf> {
    let explicit = settings.pointer("/command/0").and_then(Value::as_str);
    if explicit.is_none() || explicit == Some(family) {
        return binary(family);
    }
    explicit
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
}

/// The CLI a provider is: itself, or the one its settings extend.
pub fn family(provider: &str, settings: &Value) -> Option<&'static str> {
    match settings["extends"].as_str().unwrap_or(provider) {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "gemini" => Some("gemini"),
        "grok" => Some("grok"),
        "dsh" => Some("dsh"),
        "antigravity" => Some("antigravity"),
        _ => None,
    }
}

/// The modes an agent of `family` can be in, the first the default.
pub fn modes(family: &str) -> Value {
    if family == "grok" {
        // Grok Build's own: plan is its session mode, auto and bypass the
        // auto and always-approve permission modes of its sessions
        // (`grok::permissions`); edits in the workspace are let through
        // here (`antigravity::answered`).
        return json!([
            {"id":"default","label":"Always Ask","description":"Prompts for approval before edits and commands"},
            {"id":"acceptEdits","label":"Accept File Edits","description":"Approves edits inside the workspace; asks before the rest"},
            {"id":"plan","label":"Plan Mode","description":"Plans before it changes anything"},
            {"id":"auto","label":"Auto mode","description":"Grok Build reviews its own permission requests"},
            {"id":"bypassPermissions","label":"Bypass","description":"Skip all permission prompts (use with caution)"},
        ]);
    }
    if family == "antigravity" {
        // As T3 Code runs it: Antigravity asks for each tool in its own
        // default mode and this host answers as the mode chosen here says
        // (`antigravity::answered`); plan and auto are Antigravity's own.
        return json!([
            {"id":"default","label":"Always Ask","description":"Prompts for approval before edits and commands"},
            {"id":"acceptEdits","label":"Accept File Edits","description":"Approves edits inside the workspace; asks before the rest"},
            {"id":"plan","label":"Plan Mode","description":"Plans before it changes anything"},
            {"id":"auto","label":"Auto","description":"Antigravity reviews its own requests where the account offers it"},
            {"id":"bypassPermissions","label":"Full Access","description":"Approves every tool without prompting (use with caution)"},
        ]);
    }
    if family == "dsh" {
        // DeepSeek Harness asks nothing before a tool runs: its file sandbox
        // is the boundary, and it asks when the model wants one operation
        // run outside it (`dsh::permission`).
        return json!([
            {"id":"auto","label":"Workspace","description":"Edits and runs inside the workspace; asks before reaching outside it"},
            {"id":"read-only","label":"Read Only","description":"Reads and answers; asks before any change"},
            {"id":"full-access","label":"Full Access","description":"No sandbox and no prompts (use with caution)"},
        ]);
    }
    if family == "gemini" {
        // Gemini CLI's approval modes, as its sessions name them.
        return json!([
            {"id":"default","label":"Always Ask","description":"Prompts for approval before edits and commands"},
            {"id":"autoEdit","label":"Accept File Edits","description":"Automatically approves edit tools"},
            {"id":"plan","label":"Plan Mode","description":"Read-only: plans without editing or running"},
            {"id":"yolo","label":"Bypass","description":"Approves every tool without prompting (use with caution)"},
        ]);
    }
    if family == "codex" {
        json!([
            {"id":"auto","label":"Default Permissions","description":"Edit files and run commands with Codex's own approval settings."},
            {"id":"read-only","label":"Read Only","description":"Read files and answer; edits and commands ask first."},
            {"id":"plan","label":"Plan Mode","description":"Plans before it changes anything"},
            {"id":"auto-review","label":"Auto mode","description":"A Codex reviewer approves or denies its requests by their risk"},
            {"id":"full-access","label":"Full Access","description":"Edit files, run commands, and access the network without additional prompts."},
        ])
    } else {
        json!([
            {"id":"default","label":"Always Ask","description":"Prompts for permission the first time a tool is used"},
            {"id":"acceptEdits","label":"Accept File Edits","description":"Automatically approves edit-focused tools without prompting"},
            {"id":"plan","label":"Plan Mode","description":"Analyze the codebase without executing tools or edits"},
            {"id":"auto","label":"Auto mode","description":"Uses a model classifier to review permission prompts automatically"},
            {"id":"bypassPermissions","label":"Bypass","description":"Skip all permission prompts (use with caution)"},
        ])
    }
}

/// The mode a new conversation is offered first: Claude Code's auto mode
/// (a classifier answers its permission prompts: it neither stops at each
/// nor skips them all), and for Codex its own default permissions. It is
/// on the composer, a press from any other; a request that names no mode
/// still gets the first, which asks ([`mode`]).
pub fn offered_mode(family: &str) -> &'static str {
    // Gemini CLI has no mode that reviews its own prompts, and
    // Antigravity's is not every account's: they ask. Grok Build's auto
    // mode reviews its own, as Claude Code's does.
    if matches!(family, "gemini" | "antigravity") {
        "default"
    } else {
        "auto"
    }
}

/// The read-only / non-mutating mode of `family`, used for shared-workspace
/// reviewers and `/btw` side chats so they never touch files unexpectedly.
pub fn read_only_mode(family: &str) -> &'static str {
    match family {
        "codex" | "dsh" => "read-only",
        "claude" | "antigravity" | "gemini" | "grok" => "plan",
        _ => "default",
    }
}

/// Families whose permission requests arrive through the Agent Client
/// Protocol. Keeping this capability boundary in the provider layer prevents
/// orchestration and clients from maintaining drifting family lists.
pub fn uses_acp_permission_protocol(family: &str) -> bool {
    matches!(family, "antigravity" | "gemini" | "grok" | "dsh")
}

/// Relative permissiveness of a mode (0 = read-only, 4 = full bypass), so
/// delegated child workers never exceed their parent agent's permission level.
pub fn mode_rank(family: &str, mode_id: &str) -> u8 {
    match (family, mode_id) {
        ("codex" | "dsh", "read-only") => 0,
        ("codex" | "dsh", "auto") => 2,
        ("codex", "auto-review") => 3,
        ("codex", "full-access") => 4,
        (_, "plan") => 0,
        (_, "default") => 1,
        (_, "acceptEdits" | "autoEdit") => 2,
        (_, "auto") => 3,
        (_, "bypassPermissions" | "yolo" | "full-access") => 4,
        _ => 1,
    }
}

/// Highest mode of `family` whose permission rank is at most `max_rank`.
pub fn mode_for_rank(family: &str, max_rank: u8) -> String {
    let list = modes(family);
    let mut best: Option<(u8, String)> = None;
    for entry in list.as_array().into_iter().flatten() {
        let Some(id) = entry["id"].as_str() else {
            continue;
        };
        let rank = mode_rank(family, id);
        if rank <= max_rank && best.as_ref().is_none_or(|(r, _)| rank > *r) {
            best = Some((rank, id.to_owned()));
        }
    }
    best.map(|(_, id)| id)
        .unwrap_or_else(|| read_only_mode(family).to_owned())
}

/// Resolves `wanted` for `family`, clamping down to at most `max_rank`.
pub fn cap_mode(family: &str, wanted: Option<&str>, max_rank: u8) -> String {
    let resolved = mode(family, wanted);
    if mode_rank(family, &resolved) <= max_rank {
        return resolved;
    }
    mode_for_rank(family, max_rank)
}

/// Default permission mode for an isolated git `worktree` worker spawned from a
/// parent at `parent_rank`:
/// - A read-only parent (`rank == 0`) stays read-only when agent-initiated.
/// - Any writable parent (`rank >= 1`, including Antigravity/Gemini in their
///   default `default` mode) grants at least rank 2 (`acceptEdits` / `autoEdit` /
///   Codex `auto`) inside the isolated worktree so Codex never collapses to
///   `read-only` and autonomous worktree policy engages cleanly.
pub fn worktree_mode_for_parent(family: &str, parent_rank: u8, human_initiated: bool) -> String {
    if !human_initiated && parent_rank == 0 {
        return read_only_mode(family).to_owned();
    }
    mode_for_rank(family, parent_rank.max(2))
}

/// Target permission mode when handing off from a conversation at `source_rank`
/// to `target_family`:
/// - `source_rank >= 2` preserves the user's permission tier across providers
///   instead of silently resetting to `default` (Always Ask) on Antigravity/Gemini.
/// - `source_rank == 0` in `new_conversation` ("Plan -> Clean Implement") uses
///   `offered_mode` so implementation can start cleanly; in-place handoff stays
///   in `read_only_mode`.
/// - `source_rank == 1` uses `offered_mode(target_family)` so handing off from
///   Antigravity/Gemini `default` to Claude/Codex keeps their sensible default.
pub fn inherit_handoff_mode(
    target_family: &str,
    source_rank: u8,
    new_conversation: bool,
) -> String {
    if source_rank >= 2 {
        mode_for_rank(target_family, source_rank)
    } else if source_rank == 0 && !new_conversation {
        read_only_mode(target_family).to_owned()
    } else {
        mode(target_family, Some(offered_mode(target_family)))
    }
}

/// Honest provider capabilities exposed to orchestration and clients so they
/// never branch on vendor names or fake missing guarantees.
pub fn capabilities(family: &str) -> Value {
    let ro = read_only_mode(family);
    let enforcement = if matches!(family, "codex" | "dsh") {
        "sandbox"
    } else if family == "claude" {
        "tool_strip"
    } else if uses_acp_permission_protocol(family) {
        "host_intercept"
    } else {
        "unknown"
    };
    let mode_ranks = modes(family)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|mode| mode["id"].as_str())
        .map(|id| (id.to_owned(), json!(mode_rank(family, id))))
        .collect::<serde_json::Map<_, _>>();
    json!({
        "readOnlyMode": ro,
        "enforcesReadOnly": matches!(family, "claude" | "codex" | "antigravity" | "gemini" | "grok" | "dsh"),
        "readOnlyEnforcement": enforcement,
        "supportsDenialMessage": family == "claude",
        "modeRanks": mode_ranks,
        "canSteer": matches!(family, "claude" | "codex" | "antigravity"),
        "canRewindConversation": matches!(family, "claude" | "codex"),
        "canRewindFiles": family == "claude",
        "supportsSubagents": matches!(family, "claude" | "codex" | "antigravity"),
        "supportsMcp": matches!(family, "claude" | "antigravity" | "codex" | "gemini" | "grok" | "dsh"),
        "supportsNativeFork": matches!(family, "claude" | "codex"),
        "hasReadOnlySandbox": matches!(family, "codex" | "dsh"),
        "hasNativeToolRestriction": family == "claude",
    })
}

/// `wanted` if `family` has that mode, else its default.
pub fn mode(family: &str, wanted: Option<&str>) -> String {
    let modes = modes(family);
    let ids = || {
        modes
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|mode| mode["id"].as_str())
    };
    wanted
        .filter(|wanted| ids().any(|id| id == *wanted))
        .or_else(|| ids().next())
        .unwrap_or_default()
        .to_owned()
}

fn non_empty_env(settings: &Value, key: &str) -> bool {
    settings
        .pointer(&format!("/env/{key}"))
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty())
        || env::var(key).is_ok_and(|v| !v.trim().is_empty())
}

fn non_empty_file(path: &std::path::Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn claude_json_has_oauth(path: &std::path::Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .is_some_and(|v| v["oauthAccount"].is_object())
}

/// Fast, purely local (zero-subprocess) check of whether a provider appears
/// configured and signed in on this host. Used by multi-provider onboarding UI
/// so hints appear only when ≥2 providers are actually ready to use.
pub(crate) fn local_signed_in(family: &str, settings: &Value) -> bool {
    match family {
        "claude" => {
            let env = crate::models::claude_env(settings);
            let on = |name| {
                env(name).is_some_and(|value| {
                    matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes")
                })
            };
            if [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_OAUTH_TOKEN",
            ]
            .into_iter()
            .any(|name| env(name).is_some())
                || on("CLAUDE_CODE_USE_BEDROCK")
                || on("CLAUDE_CODE_USE_VERTEX")
            {
                return true;
            }
            let dir = crate::models::kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
            if non_empty_file(&dir.join(".credentials.json"))
                || claude_json_has_oauth(&dir.join(".claude.json"))
            {
                return true;
            }
            let custom_dir = settings
                .pointer("/env/CLAUDE_CONFIG_DIR")
                .and_then(Value::as_str)
                .is_some_and(|v| !v.trim().is_empty())
                || env::var_os("CLAUDE_CONFIG_DIR").is_some_and(|v| !v.is_empty());
            if !custom_dir
                && let Some(home) = env::var_os("HOME").map(PathBuf::from)
                && claude_json_has_oauth(&home.join(".claude.json"))
            {
                return true;
            }
            false
        }
        "codex" => {
            if non_empty_env(settings, "OPENAI_API_KEY")
                || non_empty_env(settings, "OPENAI_BASE_URL")
            {
                return true;
            }
            let dir = crate::models::kept(settings, "CODEX_HOME", ".codex");
            non_empty_file(&dir.join("auth.json"))
                || non_empty_file(&dir.join("models_cache.json"))
                || non_empty_file(&dir.join(".codex-global-state.json"))
        }
        "antigravity" => antigravity::auth_status(settings)["loggedIn"] == true,
        "gemini" => {
            if non_empty_env(settings, "GEMINI_API_KEY")
                || non_empty_env(settings, "GOOGLE_API_KEY")
            {
                return true;
            }
            let dir = crate::models::kept(settings, "GEMINI_CLI_HOME", ".gemini");
            non_empty_file(&dir.join("oauth_creds.json"))
                || non_empty_file(&dir.join("google_accounts.json"))
        }
        "grok" => {
            if non_empty_env(settings, "XAI_API_KEY") || grok::models(settings).len() > 1 {
                return true;
            }
            // Only how big its credentials file is, never what is in it: the
            // `{}` `grok logout` leaves holds no sign-in.
            let dir = crate::models::kept(settings, "GROK_HOME", ".grok");
            let holds = |name: &str| {
                std::fs::metadata(dir.join(name)).is_ok_and(|m| m.is_file() && m.len() > 16)
            };
            holds("auth.json") || holds("credentials.json")
        }
        "dsh" => dsh::signed_in(settings),
        _ => false,
    }
}

pub(crate) fn names(config: &Value) -> std::collections::BTreeSet<&str> {
    let mut providers =
        std::collections::BTreeSet::from(["codex", "claude", "antigravity", "grok", "dsh"]);
    if let Some(settings) = config["providers"].as_object() {
        providers.extend(settings.keys().map(String::as_str));
    }
    providers
}

pub fn snapshot(config: &Value) -> Value {
    let entries: Vec<_> = names(config)
        .into_iter()
        .map(|provider| {
            let settings = &config["providers"][provider];
            let family = family(provider, settings);
            let ready = family.is_some_and(|family| executable(family, settings).is_some());
            let signed_in = ready && family.is_some_and(|family| local_signed_in(family, settings));
            let modes = family.map(modes).unwrap_or_else(|| json!([]));
            // The models its settings list, if they list any (a
            // provider set up for another endpoint names its own);
            // else what its CLI lists on this host.
            let mut models = match (settings["models"].as_array(), family) {
                (Some(named), _) if !named.is_empty() => settings["models"].clone(),
                (_, Some(family)) => json!(crate::models::list(family, settings)),
                _ => json!([]),
            };
            let default_model = settings["defaultModel"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let default_thinking = settings["defaultThinking"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let (Some(wanted), Some(list)) = (default_model, models.as_array_mut())
                && list.iter().any(|m| m["id"].as_str() == Some(wanted))
            {
                for m in list.iter_mut() {
                    let is_wanted = m["id"].as_str() == Some(wanted);
                    m["isDefault"] = json!(is_wanted);
                    if is_wanted && let Some(think) = default_thinking {
                        let ok = m["thinkingOptions"].as_array().is_none_or(|opts| {
                            opts.is_empty() || opts.iter().any(|o| o["id"].as_str() == Some(think))
                        });
                        if ok {
                            m["defaultThinkingOptionId"] = json!(think);
                        }
                    }
                }
            }
            let allow_auto_route = settings["allowAutoRoute"].as_bool().unwrap_or(true);
            let orchestration_note = settings["orchestrationNote"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let label = settings["label"].as_str().or(match provider {
                "grok" => Some("Grok Build"),
                "dsh" => Some(dsh::NAME),
                _ => None,
            });
            let caps = family.map(capabilities);
            let mut entry = json!({"provider":provider,"family":family,"label":label,
                "enabled":settings["enabled"].as_bool().unwrap_or(true),"models":models,
                "defaultModeId":family.map(offered_mode),"modes":modes,
                "capabilities":caps,
                "signedIn":signed_in,
                "allowAutoRoute":allow_auto_route,
                "status":if ready {"ready"} else {"unavailable"}});
            if let Some(dm) = default_model {
                entry["defaultModel"] = json!(dm);
            }
            if let Some(dt) = default_thinking {
                entry["defaultThinking"] = json!(dt);
            }
            if let Some(note) = orchestration_note {
                entry["orchestrationNote"] = json!(note);
            }
            if family == Some("antigravity")
                && let Some(plan) = antigravity::plan(settings)
            {
                entry["plan"] = plan;
            }
            entry
        })
        .collect();
    json!({"entries":entries})
}

/// A CLI running with its input and output held, and the last of what
/// it wrote to its error stream (why it stopped, when it stops).
struct Process {
    program: crate::models::Revision,
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    errors: Rc<RefCell<VecDeque<String>>>,
}

impl Process {
    fn current(&self) -> bool {
        self.program.current()
    }

    /// Starts `family`'s CLI in `cwd` as its provider's settings say:
    /// their command, then `args`, with `env` and then their own `env`
    /// over the service's.
    fn spawn(
        family: &str,
        settings: &Value,
        cwd: &str,
        args: &[String],
        env: &[(&str, &str)],
    ) -> io::Result<Self> {
        Self::spawn_without(family, settings, cwd, args, env, &[])
    }

    /// [`Self::spawn`], the service's variables `removed` left out first
    /// (what the CLI must not take from the service's environment).
    fn spawn_without(
        family: &str,
        settings: &Value,
        cwd: &str,
        args: &[String],
        env: &[(&str, &str)],
        removed: &[&str],
    ) -> io::Result<Self> {
        if settings["enabled"] == false {
            return Err(io::Error::other("This provider is disabled"));
        }
        let program = executable(family, settings)
            .ok_or_else(|| io::Error::other(format!("{family} is not installed on this host")))?;
        let mut command = tokio::process::Command::new(&program);
        let program = crate::models::Revision::read(program);
        if let Some(extra) = settings["command"].as_array() {
            command.args(extra.iter().skip(1).filter_map(Value::as_str));
        }
        for name in removed {
            command.env_remove(name);
        }
        command.args(args).envs(env.iter().copied());
        if let Some(env) = settings["env"].as_object() {
            command.envs(
                env.iter()
                    .filter_map(|(key, value)| Some((key, value.as_str()?))),
            );
        }
        let mut child = command
            .current_dir(cwd)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let errors = Rc::new(RefCell::new(VecDeque::new()));
        if let Some(stderr) = child.stderr.take() {
            let errors = errors.clone();
            let name = family.to_owned();
            tokio::task::spawn_local(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("{name}: {line}");
                    let mut kept = errors.borrow_mut();
                    if kept.len() == 8 {
                        kept.pop_front();
                    }
                    kept.push_back(line);
                }
            });
        }
        Ok(Self {
            program,
            input: child
                .stdin
                .take()
                .ok_or_else(|| io::Error::other("No CLI input"))?,
            output: BufReader::new(
                child
                    .stdout
                    .take()
                    .ok_or_else(|| io::Error::other("No CLI output"))?,
            )
            .lines(),
            child,
            errors,
        })
    }

    async fn send(&mut self, message: &Value) -> io::Result<()> {
        self.input
            .write_all(format!("{message}\n").as_bytes())
            .await?;
        self.input.flush().await
    }

    /// Why it stopped, once its output has ended: how it exited, and
    /// what it last said on its error stream.
    async fn ended(mut self) -> String {
        let status = match tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await {
            Ok(Ok(status)) => status.to_string(),
            _ => "no exit status".to_owned(),
        };
        // Its error stream ends with it; the reader gets a moment to
        // take what was written last.
        tokio::task::yield_now().await;
        let said = self
            .errors
            .borrow()
            .iter()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        if said.is_empty() {
            status
        } else {
            format!("{status}: {said}")
        }
    }
}

/// The next line of `process`'s output (`None` once it has ended), or
/// never while there is no process.
async fn line(process: &mut Option<Process>) -> Option<String> {
    match process {
        Some(process) => process.output.next_line().await.ok().flatten(),
        None => std::future::pending().await,
    }
}

async fn send(process: &mut Option<Process>, message: &Value) -> io::Result<()> {
    match process {
        Some(process) => process.send(message).await,
        None => Ok(()),
    }
}

fn emit_item(emit: &mut Emit, spoke: &mut bool, item: Value) {
    *spoke = false;
    emit(Event::Item(item));
}

fn emit_reply(emit: &mut Emit, fresh: &mut bool, spoke: &mut bool, text: &str) {
    if text.is_empty() {
        return;
    }
    let text = if *fresh && *spoke {
        format!("\n\n{text}")
    } else {
        text.to_owned()
    };
    *fresh = false;
    emit(Event::Item(json!({"type":"assistant_message","text":text})));
    *spoke = true;
}

/// An image a client attached: its type and its bytes in base64.
pub(crate) fn image(image: &Value) -> io::Result<(&str, &str, &str)> {
    let data = image["data"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing image data"))?;
    let mime = image["mimeType"].as_str().unwrap_or_default();
    let extension = match mime {
        "image/png" => ".png",
        "image/jpeg" => ".jpg",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        _ => return Err(io::Error::other("Unsupported image type")),
    };
    Ok((mime, extension, data))
}

/// A piece of a message as an agent is given it: words, or a picture.
#[derive(Debug, PartialEq)]
pub(crate) enum Piece<'a> {
    Text(&'a str),
    Image(&'a Value),
}

/// A message's words and pictures in the order they were written: each
/// picture right after its name in the text (`[shot.png]`, the composer's
/// chip), the words between them as they are, so "this [a.png] and that
/// [b.png]" reaches the agent as words, picture, words, picture. Pictures
/// are matched to names in order (two named `image.png` are the first and
/// the second); one whose name is not there (or none: an older client) comes
/// after the words. No piece of words is blank (an empty text block is
/// refused); together they are the whole text.
pub(crate) fn pieces<'a>(text: &'a str, images: &'a [Value]) -> Vec<Piece<'a>> {
    let mut out = Vec::new();
    let words = |out: &mut Vec<Piece<'a>>, s: &'a str| {
        if !s.trim().is_empty() {
            out.push(Piece::Text(s));
        }
    };
    let (mut at, mut after) = (0, Vec::new());
    for image in images {
        let end = image["name"]
            .as_str()
            .filter(|n| !n.trim().is_empty())
            .and_then(|name| {
                let mark = format!("[{}]", name.trim());
                text[at..].find(&mark).map(|i| at + i + mark.len())
            });
        match end {
            Some(end) => {
                words(&mut out, &text[at..end]);
                out.push(Piece::Image(image));
                at = end;
            }
            None => after.push(image),
        }
    }
    words(&mut out, &text[at..]);
    out.extend(after.into_iter().map(Piece::Image));
    out
}

pub(crate) fn tool(
    call: &str,
    name: &str,
    status: &str,
    mut detail: Value,
    error: Option<&str>,
) -> Value {
    crate::orchestration::brief::attach_orch_metadata_before_clip(name, status, &mut detail);
    let detail = diff::normalize_tool_detail(detail);
    json!({"type":"tool_call","callId":call,"name":name,"status":status,"detail":detail,"error":error})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_go_where_they_were_named() {
        let a = json!({"data":"A","mimeType":"image/png","name":"image.png"});
        let b = json!({"data":"B","mimeType":"image/png","name":"image.png"});
        let images = [a.clone(), b.clone()];
        let text = "this [image.png] button is off, unlike [image.png] here";
        assert_eq!(
            pieces(text, &images),
            vec![
                Piece::Text("this [image.png]"),
                Piece::Image(&a),
                Piece::Text(" button is off, unlike [image.png]"),
                Piece::Image(&b),
                Piece::Text(" here"),
            ]
        );
        // A picture first, then words; no blank words between.
        assert_eq!(
            pieces("[image.png]", &images[..1]),
            vec![Piece::Text("[image.png]"), Piece::Image(&a)]
        );
        // Unnamed (an older client) or not in the text: after the words.
        let old = json!({"data":"C","mimeType":"image/png"});
        assert_eq!(
            pieces("look", std::slice::from_ref(&old)),
            vec![Piece::Text("look"), Piece::Image(&old)]
        );
        assert_eq!(
            pieces("", std::slice::from_ref(&old)),
            vec![Piece::Image(&old)]
        );
    }

    #[test]
    fn a_mode_a_family_lacks_is_its_default() {
        assert_eq!(mode("claude", Some("plan")), "plan");
        assert_eq!(mode("claude", Some("full-access")), "default");
        assert_eq!(mode("codex", None), "auto");
        assert_eq!(family("work", &json!({"extends":"claude"})), Some("claude"));
        assert_eq!(family("opencode", &Value::Null), None);
    }

    #[test]
    fn a_new_conversation_is_offered_auto_mode_first() {
        let snapshot = snapshot(&json!({}));
        let names: Vec<&str> = snapshot["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["provider"].as_str())
            .collect();
        assert!(
            !names.contains(&"gemini"),
            "gemini is hidden from default list: {names:?}"
        );
        for entry in snapshot["entries"].as_array().unwrap() {
            let offered = entry["defaultModeId"].as_str().unwrap();
            // These providers start in their own default mode.
            let wanted = if matches!(entry["provider"].as_str(), Some("gemini" | "antigravity")) {
                "default"
            } else {
                "auto"
            };
            assert_eq!(offered, wanted);
            // One of the modes it lists, so a client can show it.
            assert!(
                entry["modes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|mode| mode["id"] == offered),
                "{entry}"
            );
        }
        // A request that names no mode is still given the one that asks.
        assert_eq!(mode("claude", None), "default");
    }

    #[test]
    fn local_signed_in_detects_isolated_credentials_without_subprocesses() {
        let dir = tempfile::tempdir().unwrap();
        let claude_dir = dir.path().join("claude");
        let codex_dir = dir.path().join("codex");
        let gemini_dir = dir.path().join("gemini");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::create_dir_all(&gemini_dir).unwrap();

        let claude_cfg = json!({"env":{"CLAUDE_CONFIG_DIR":claude_dir}});
        let codex_cfg = json!({"env":{"CODEX_HOME":codex_dir}});
        let gemini_cfg = json!({"env":{"GEMINI_CLI_HOME":gemini_dir}});

        // Empty isolated config dirs report signed out (unless host env overrides API keys).
        if env::var("ANTHROPIC_API_KEY").is_err() {
            assert!(!local_signed_in("claude", &claude_cfg));
        }
        if env::var("OPENAI_API_KEY").is_err() {
            assert!(!local_signed_in("codex", &codex_cfg));
        }
        if env::var("GEMINI_API_KEY").is_err() && env::var("GOOGLE_API_KEY").is_err() {
            assert!(!local_signed_in("gemini", &gemini_cfg));
        }

        // Adding local credentials flips signed-in to true.
        std::fs::write(
            claude_dir.join(".credentials.json"),
            "{\"claudeAiOauth\":{}}",
        )
        .unwrap();
        std::fs::write(codex_dir.join("auth.json"), "{\"tokens\":{}}").unwrap();
        std::fs::write(gemini_dir.join("oauth_creds.json"), "{}").unwrap();
        assert!(local_signed_in("claude", &claude_cfg));
        assert!(local_signed_in("codex", &codex_cfg));
        assert!(local_signed_in("gemini", &gemini_cfg));
        // Custom API endpoint also counts as configured/signed-in.
        assert!(local_signed_in(
            "claude",
            &json!({"env":{"CLAUDE_CONFIG_DIR":dir.path().join("empty"),"ANTHROPIC_BASE_URL":"https://example.test"}})
        ));

        // Grok Build's: the `{}` `grok logout` leaves is no sign-in; a
        // credentials file is (by its size only, never read).
        let grok_dir = dir.path().join("grok");
        std::fs::create_dir_all(&grok_dir).unwrap();
        let grok_cfg = json!({"env":{"GROK_HOME":grok_dir}});
        if env::var("XAI_API_KEY").is_err() {
            assert!(!local_signed_in("grok", &grok_cfg));
            std::fs::write(grok_dir.join("auth.json"), "{}").unwrap();
            assert!(!local_signed_in("grok", &grok_cfg));
        }
        std::fs::write(
            grok_dir.join("auth.json"),
            format!("{{\"k\":\"{}\"}}", "x".repeat(64)),
        )
        .unwrap();
        assert!(local_signed_in("grok", &grok_cfg));
    }

    #[test]
    fn classify_failure_distinguishes_network_auth_quota_and_fatal() {
        assert_eq!(
            classify_failure(
                None,
                "There was a network issue connecting to the server, please try again."
            ),
            FailureKind::TransientNetwork
        );
        assert_eq!(
            classify_failure(Some(503), "Service Unavailable"),
            FailureKind::TransientNetwork
        );
        assert_eq!(
            classify_failure(None, "stream disconnected before completion (ECONNRESET)"),
            FailureKind::TransientNetwork
        );
        assert_eq!(
            classify_failure(Some(401), "network error: unauthorized"),
            FailureKind::Auth
        );
        assert_eq!(
            classify_failure(None, "Claude Code stopped (not signed in)"),
            FailureKind::Auth
        );
        assert_eq!(
            classify_failure(Some(429), "rate limit exceeded"),
            FailureKind::RateLimited
        );
        assert_eq!(
            classify_failure(
                None,
                "Antigravity did not go on: the account's quota may be used up"
            ),
            FailureKind::RateLimited
        );
        assert_eq!(
            classify_failure(None, "Antigravity did not start in time"),
            FailureKind::Fatal
        );
        assert_eq!(
            classify_failure(None, "invalid_request_error: context length exceeded"),
            FailureKind::Fatal
        );
    }

    #[test]
    fn synthetic_network_warning_matches_only_single_line_network_alerts() {
        assert_eq!(
            synthetic_network_warning(
                "⚠ There was a network issue connecting to the server, please try again."
            )
            .as_deref(),
            Some("There was a network issue connecting to the server, please try again.")
        );
        assert_eq!(
            synthetic_network_warning("⚠ Be careful with database migrations."),
            None
        );
        assert_eq!(
            synthetic_network_warning("⚠ Network issue\n\nHere is my full analysis."),
            None
        );
    }

    #[test]
    fn earlier_preserves_structured_orchestration_worker_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("timeline.jsonl");
        let rows = [
            json!({
                "s": 1,
                "e": 1,
                "i": {
                    "type": "user_message",
                    "text": "Split API fix and test run"
                }
            }),
            json!({
                "s": 2,
                "e": 2,
                "i": {
                    "type": "assistant_message",
                    "text": "Delegated two workers."
                }
            }),
            json!({
                "s": 3,
                "e": 3,
                "i": {
                    "type": "user_message",
                    "source": "orchestration",
                    "text": "2 workers finished",
                    "orchestration": {
                        "workers": [
                            {
                                "workerId": "w1",
                                "label": "API Patcher",
                                "provider": "codex",
                                "status": "completed",
                                "diffStat": {
                                    "additions": 14,
                                    "deletions": 3,
                                    "files": ["src/api.rs", "src/lib.rs"]
                                }
                            },
                            {
                                "workerId": "w2",
                                "label": "Test Runner",
                                "provider": "claude",
                                "status": "failed",
                                "error": "assertion failed in api_test"
                            }
                        ]
                    }
                }
            }),
            json!({
                "s": 4,
                "e": 4,
                "i": {
                    "type": "assistant_message",
                    "text": "API Patcher finished; Test Runner failed."
                }
            }),
            json!({
                "s": 5,
                "e": 5,
                "i": {
                    "type": "user_message",
                    "text": "Retry the failing test"
                }
            }),
        ];
        let body: String = rows.iter().map(|row| format!("{row}\n")).collect();
        std::fs::write(&record, body).unwrap();

        let rebuilt = earlier(&record, 60_000).expect("rebuilt earlier history");
        assert!(rebuilt.contains("User: Split API fix and test run"));
        assert!(rebuilt.contains("2 workers finished"));
        assert!(rebuilt.contains("[orchestration workers]"));
        assert!(
            rebuilt.contains(
                "- API Patcher (codex): completed | diff: +14/-3 (src/api.rs, src/lib.rs)"
            )
        );
        assert!(
            rebuilt
                .contains("- Test Runner (claude): failed | error: assertion failed in api_test")
        );
        assert!(!rebuilt.contains("Retry the failing test"));
    }
}
