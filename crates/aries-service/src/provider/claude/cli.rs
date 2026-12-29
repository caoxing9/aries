use super::super::{AccessPolicy, Process, Start, join_instructions, line, resolved_extra_dirs};
use serde_json::{Value, json};
use std::{io, time::Duration};

pub(super) const MODELS_WAIT: Duration = Duration::from_secs(10);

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
