use super::super::{AccessPolicy, Process, Start, join_instructions, line, resolved_extra_dirs};
use serde_json::{Value, json};
use std::{
    env, io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::broadcast,
    time::timeout,
};

pub(super) const MODELS_WAIT: Duration = Duration::from_secs(10);
const BACKGROUND_TIMEOUT: Duration = Duration::from_secs(15);
const BACKGROUND_MAX_OUTPUT: usize = 4 * 1024 * 1024;

static BACKGROUND_LIST: LazyLock<Arc<InFlightList>> =
    LazyLock::new(|| Arc::new(InFlightList::new()));

pub(super) struct InFlightList {
    slot: Mutex<Option<broadcast::Sender<Vec<String>>>>,
}

impl InFlightList {
    pub(super) fn new() -> Self {
        Self {
            slot: Mutex::new(None),
        }
    }
}

struct ClearInFlight {
    list: Arc<InFlightList>,
    armed: bool,
}

impl Drop for ClearInFlight {
    fn drop(&mut self) {
        if self.armed {
            let mut guard = self
                .list
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = None;
        }
    }
}

fn e2e_mode() -> bool {
    env::var_os("ARIES_E2E").is_some_and(|v| !v.is_empty())
}

pub(super) fn is_valid_session_id(session: &str) -> bool {
    (8..=64).contains(&session.len())
        && session
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && session
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub(super) fn parse_background_sessions(stdout: &str) -> Vec<String> {
    serde_json::from_str::<Value>(stdout)
        .ok()
        .and_then(|value| value.as_array().cloned())
        .into_iter()
        .flatten()
        .filter(|entry| entry.get("kind").and_then(Value::as_str) == Some("background"))
        .filter_map(|entry| {
            entry
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect()
}

async fn read_capped<R: AsyncRead + Unpin>(mut reader: R, limit: usize) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = (&mut reader).take(limit as u64 + 1);
    limited.read_to_end(&mut out).await?;
    if out.len() > limit {
        return Err(io::Error::other("Command output exceeded 4 MiB"));
    }
    Ok(out)
}

async fn run_claude(program: &Path, args: &[&str]) -> Result<(bool, String, String), String> {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let stdout = child.stdout.take().ok_or("No command stdout")?;
    let stderr = child.stderr.take().ok_or("No command stderr")?;
    let outcome = timeout(BACKGROUND_TIMEOUT, async {
        let (out_bytes, err_bytes) = tokio::try_join!(
            read_capped(stdout, BACKGROUND_MAX_OUTPUT),
            read_capped(stderr, BACKGROUND_MAX_OUTPUT),
        )
        .map_err(|error| error.to_string())?;
        let status = child.wait().await.map_err(|error| error.to_string())?;
        Ok((
            status.success(),
            String::from_utf8_lossy(&out_bytes).into_owned(),
            String::from_utf8_lossy(&err_bytes).into_owned(),
        ))
    })
    .await;
    match outcome {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err("Command timed out".to_owned())
        }
    }
}

pub(super) async fn background_sessions_with<F>(
    in_flight: Arc<InFlightList>,
    find_program: F,
) -> Vec<String>
where
    F: FnOnce() -> Option<PathBuf> + Send + 'static,
{
    let mut rx = {
        let mut guard = in_flight
            .slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = guard.as_ref() {
            existing.subscribe()
        } else {
            let (tx, rx) = broadcast::channel(1);
            *guard = Some(tx.clone());
            let list = Arc::clone(&in_flight);
            tokio::spawn(async move {
                let mut clear_guard = ClearInFlight {
                    list: Arc::clone(&list),
                    armed: true,
                };
                let program = tokio::task::spawn_blocking(find_program)
                    .await
                    .ok()
                    .flatten();
                let sessions = match program {
                    Some(bin) => match run_claude(&bin, &["agents", "--json"]).await {
                        Ok((true, stdout, _)) => parse_background_sessions(&stdout),
                        _ => Vec::new(),
                    },
                    None => Vec::new(),
                };
                let mut guard = list
                    .slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *guard = None;
                clear_guard.armed = false;
                let _ = tx.send(sessions);
            });
            rx
        }
    };
    rx.recv().await.unwrap_or_default()
}

pub(crate) async fn background_sessions() -> Vec<String> {
    if e2e_mode() {
        return Vec::new();
    }
    background_sessions_with(Arc::clone(&BACKGROUND_LIST), || {
        crate::provider::on_host("claude")
            .filter(|program| !crate::provider::system_asks_first(program))
    })
    .await
}

pub(super) async fn stop_background_session_with(
    program: Option<PathBuf>,
    session: &str,
    e2e: bool,
) -> Result<(), String> {
    if !is_valid_session_id(session) {
        return Err("Not a session".to_owned());
    }
    if e2e {
        return Err("Not in tests".to_owned());
    }
    let Some(program) = program else {
        return Err("Claude Code was not found".to_owned());
    };
    let prefix = &session[..8];
    match run_claude(&program, &["stop", prefix]).await {
        Ok((true, _, _)) => Ok(()),
        Ok((false, _, stderr)) => {
            let said = stderr
                .lines()
                .rev()
                .map(str::trim)
                .find(|line| !line.is_empty());
            Err(said.unwrap_or("claude stop failed").to_owned())
        }
        Err(_) => Err("claude stop failed".to_owned()),
    }
}

pub(crate) async fn stop_background_session(session: &str) -> Result<(), String> {
    if !is_valid_session_id(session) {
        return Err("Not a session".to_owned());
    }
    if e2e_mode() {
        return Err("Not in tests".to_owned());
    }
    let program = tokio::task::spawn_blocking(|| crate::provider::on_host("claude"))
        .await
        .ok()
        .flatten();
    stop_background_session_with(program, session, false).await
}

const READ_ONLY_DISALLOWED_TOOLS: &[&str] = &[
    "Edit",
    "Write",
    "MultiEdit",
    "NotebookEdit",
    "Bash",
    "ExitPlanMode",
    "EnterPlanMode",
    "Agent",
    "Task",
    "WebFetch",
    "WebSearch",
];

pub async fn commands(settings: &Value, cwd: &str) -> io::Result<Value> {
    let args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    .map(str::to_owned);
    let answer = initialized(settings, cwd, &args).await?;
    Ok(with_skills_marked(answer["commands"].clone()))
}

async fn initialized(settings: &Value, cwd: &str, args: &[String]) -> io::Result<Value> {
    let mut process = Some(Process::spawn("claude", settings, cwd, args, &[])?);
    let asking = async {
        if let Some(process) = &mut process {
            process
                .send(&json!({
                    "type": "control_request",
                    "request_id": "hello",
                    "request": {"subtype": "initialize"},
                }))
                .await?;
        }
        loop {
            let raw = line(&mut process)
                .await
                .ok_or_else(|| io::Error::other("Claude Code stopped before answering"))?;
            let Ok(event) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let response = &event["response"];
            if event["type"] == "control_response" && response["request_id"] == "hello" {
                return Ok(response["response"].clone());
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), asking)
        .await
        .map_err(|_| io::Error::other("Claude Code did not answer in time"))?
}

pub(crate) async fn refresh_models(settings: &Value) -> Result<(), String> {
    let args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--strict-mcp-config",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ]
    .map(str::to_owned);
    let cwd = std::env::var("HOME").unwrap_or_else(|_| "/".to_owned());
    if crate::models::claude_token(settings).is_some() {
        let answer = initialized(settings, &cwd, &args)
            .await
            .map_err(|error| error.to_string())?;
        return crate::models::keep_claude(settings, &answer["models"]);
    }
    let before = crate::models::claude_fetched(settings);
    crate::models::expire_claude(settings);
    let mut process =
        Process::spawn("claude", settings, &cwd, &args, &[]).map_err(|error| error.to_string())?;
    let fetched = async {
        loop {
            if crate::models::claude_fetched(settings) > before {
                return Ok(());
            }
            if let Ok(Some(status)) = process.try_wait() {
                return Err(format!(
                    "Claude Code stopped before it had its models: {status}"
                ));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(MODELS_WAIT, fetched)
        .await
        .map_err(|_| "Claude Code did not fetch its models in time".to_owned())?
}

pub(crate) fn with_skills_marked(mut commands: Value) -> Value {
    let Some(list) = commands.as_array_mut() else {
        return commands;
    };
    if !list.iter().any(|c| c.get("builtin").is_some()) {
        return commands;
    }
    for command in list.iter_mut() {
        let skill = command["builtin"] != true || command.get("menuDescription").is_some();
        if skill
            && command.get("kind").is_none()
            && let Some(map) = command.as_object_mut()
        {
            map.insert("kind".into(), json!("skill"));
        }
    }
    commands
}

pub(super) fn claude_isolated_ro_guarded(start: &Start) -> bool {
    matches!(
        &start.access_policy,
        AccessPolicy::IsolatedDir {
            run_dir,
            workspace_dir,
            board_shared_dir,
            git_dir,
            autonomous: true,
        } if (git_dir.is_none() && !workspace_dir.is_empty() && workspace_dir != run_dir)
            || board_shared_dir.is_some()
    ) && matches!(start.mode.as_str(), "acceptEdits" | "auto")
}

pub(super) fn effective_cli_mode(start: &Start) -> &str {
    if claude_isolated_ro_guarded(start) {
        "default"
    } else {
        start.mode.as_str()
    }
}

pub(super) fn build_cli_args(start: &Start) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        "--permission-prompt-tool",
        "stdio",
        "--allow-dangerously-skip-permissions",
        "--permission-mode",
    ]
    .map(str::to_owned)
    .into();
    args.push(effective_cli_mode(start).to_owned());
    for (flag, value) in [("--model", &start.model), ("--effort", &start.thinking)] {
        if let Some(value) = value {
            args.extend([flag.to_owned(), value.clone()]);
        }
    }
    let forking = start.session.is_none() && start.fork_from.is_some();
    if let Some(session) = &start.session {
        args.extend(["--resume".to_owned(), session.clone()]);
    } else if let Some(parent) = &start.fork_from {
        args.extend([
            "--resume".to_owned(),
            parent.clone(),
            "--fork-session".to_owned(),
        ]);
    }
    if !forking {
        let fallback = start
            .session
            .is_none()
            .then_some(start.fork_fallback_context.as_deref())
            .flatten();
        if let Some(extra) = join_instructions(start.append_system_prompt.as_deref(), fallback) {
            args.extend(["--append-system-prompt".to_owned(), extra]);
        }
    }
    if start.orchestration.borrowed {
        args.extend(crate::borrow::claude_args(start));
    }
    for folder in &start.plugins {
        args.extend(["--plugin-dir".to_owned(), folder.clone()]);
    }
    for dir in resolved_extra_dirs(start) {
        args.extend(["--add-dir".to_owned(), dir]);
    }
    let mut disallowed: Vec<String> = start.settings["disallowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tool| tool.as_str().map(str::to_owned))
        .collect();
    if start.access_policy == AccessPolicy::ReadOnly {
        for &tool in READ_ONLY_DISALLOWED_TOOLS {
            if !disallowed.iter().any(|existing| existing == tool) {
                disallowed.push(tool.to_owned());
            }
        }
    }
    for tool in disallowed {
        args.extend(["--disallowedTools".to_owned(), tool]);
    }
    args
}
