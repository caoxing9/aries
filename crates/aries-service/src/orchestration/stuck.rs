use crate::timeline::Timeline;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LoopVerdict {
    pub(crate) kind: &'static str,
    pub(crate) detail: String,
}

fn clip_str(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

fn collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn tool_target(detail: &Value) -> String {
    let raw = match detail["type"].as_str() {
        Some("shell") => detail["command"].as_str(),
        Some("read" | "edit" | "write") => detail["filePath"].as_str(),
        Some("search") => detail["query"].as_str(),
        Some("fetch") => detail["url"].as_str(),
        _ => detail["path"]
            .as_str()
            .or_else(|| detail["filePath"].as_str())
            .or_else(|| detail["command"].as_str())
            .or_else(|| detail["query"].as_str())
            .or_else(|| detail["url"].as_str()),
    };
    raw.map(collapse_whitespace)
        .map(|s| clip_str(&s, 120))
        .unwrap_or_default()
}

fn error_head(item: &Value, err_field: Option<&str>) -> String {
    let raw = err_field
        .or_else(|| {
            item.pointer("/detail/output")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    clip_str(&collapse_whitespace(first_line), 100)
}

fn normalize_failed_call(item: &Value, err_field: Option<&str>) -> (String, String, String) {
    let name = item["name"]
        .as_str()
        .unwrap_or("tool")
        .trim()
        .to_ascii_lowercase();
    let target = tool_target(&item["detail"]);
    let err = error_head(item, err_field);
    (name, target, err)
}

pub(crate) fn detect_turn_loop(timeline: &Timeline) -> Option<LoopVerdict> {
    let mut streak: Vec<(String, String, String)> = Vec::new();
    for item in timeline.latest_turn_items() {
        if item["type"] != "tool_call" {
            continue;
        }
        let status = item["status"].as_str().unwrap_or("completed");
        if status == "running" {
            if item.pointer("/detail/type").and_then(Value::as_str) == Some("shell")
                && let Some(cmd) = item.pointer("/detail/command").and_then(Value::as_str)
                && looks_like_polling_shell_command(cmd)
            {
                return Some(LoopVerdict {
                    kind: "polling_shell_loop",
                    detail: clip_str(
                        &format!(
                            "Detected shell sleep/polling loop `{}`; use `aries worker wait` or end your turn instead",
                            collapse_whitespace(cmd)
                        ),
                        240,
                    ),
                });
            }
            continue;
        }
        let err_field = item["error"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let is_failed = status == "failed" || err_field.is_some();
        if !is_failed {
            streak.clear();
            continue;
        }
        streak.push(normalize_failed_call(&item, err_field));
    }

    if streak.len() >= 3 {
        let last = &streak[streak.len() - 1];
        let repeated = streak.iter().rev().take_while(|sig| *sig == last).count();
        if repeated >= 3 {
            let mut detail = format!(
                "Worker repeated the same failed tool call '{}' ({repeated}x)",
                last.0
            );
            if !last.1.is_empty() {
                detail.push_str(&format!(" on `{}`", last.1));
            }
            if !last.2.is_empty() {
                detail.push_str(&format!(": {}", last.2));
            }
            return Some(LoopVerdict {
                kind: "repeated_tool_failure",
                detail: clip_str(&detail, 240),
            });
        }
    }

    if streak.len() >= 6 {
        let tail = &streak[streak.len() - 6..];
        if tail[0] != tail[1]
            && tail[0] == tail[2]
            && tail[2] == tail[4]
            && tail[1] == tail[3]
            && tail[3] == tail[5]
        {
            let detail = format!(
                "Worker alternated between two failing tool calls '{}' and '{}' (6 consecutive failures)",
                tail[0].0, tail[1].0
            );
            return Some(LoopVerdict {
                kind: "alternating_tool_failure",
                detail: clip_str(&detail, 240),
            });
        }
    }

    None
}

pub(crate) fn looks_like_polling_shell_command(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| {
            c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')' | '{' | '}' | '"' | '\'')
        })
        .filter(|t| !t.is_empty())
        .collect();
    let has_loop = tokens.iter().any(|t| matches!(*t, "while" | "until"));
    let has_sleep = tokens.iter().any(|t| *t == "sleep");
    if !has_loop || !has_sleep {
        return false;
    }
    tokens.windows(3).any(|w| {
        let bin = w[0].rsplit('/').next().unwrap_or(w[0]);
        matches!(bin, "aries" | "aries-service")
            && w[1] == "worker"
            && matches!(w[2], "status" | "read" | "list")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_timeline(dir: &tempfile::TempDir) -> Timeline {
        Timeline::load(dir.path().join("loop.jsonl")).unwrap()
    }

    #[test]
    fn detects_three_consecutive_identical_failed_tool_calls() {
        let dir = tempfile::tempdir().unwrap();
        let mut tl = make_timeline(&dir);
        tl.push(&json!({"type": "user_message", "text": "fix it", "messageId": "m1"}));
        for i in 1..=2 {
            tl.push(&json!({
                "type": "tool_call",
                "callId": format!("c{i}"),
                "name": "shell",
                "status": "failed",
                "detail": {"type": "shell", "command": "cargo test", "output": "error[E0425]: missing symbol"}
            }));
        }
        assert!(detect_turn_loop(&tl).is_none());

        tl.push(&json!({
            "type": "tool_call",
            "callId": "c3",
            "name": "shell",
            "status": "failed",
            "detail": {"type": "shell", "command": "cargo test", "output": "error[E0425]: missing symbol"}
        }));
        let verdict = detect_turn_loop(&tl).expect("expected repeated failure loop");
        assert_eq!(verdict.kind, "repeated_tool_failure");
        assert!(verdict.detail.contains("3x"));
        assert!(verdict.detail.contains("cargo test"));
    }

    #[test]
    fn successful_tool_call_resets_failure_streak() {
        let dir = tempfile::tempdir().unwrap();
        let mut tl = make_timeline(&dir);
        tl.push(&json!({"type": "user_message", "text": "fix it", "messageId": "m1"}));
        for i in 1..=3 {
            tl.push(&json!({
                "type": "tool_call",
                "callId": format!("f{i}"),
                "name": "Edit",
                "status": "failed",
                "error": "old string not found",
                "detail": {"type": "edit", "filePath": "src/lib.rs"}
            }));
        }
        tl.push(&json!({
            "type": "tool_call",
            "callId": "ok1",
            "name": "Read",
            "status": "completed",
            "detail": {"type": "read", "filePath": "src/lib.rs"}
        }));
        assert!(detect_turn_loop(&tl).is_none());
    }

    #[test]
    fn detects_six_alternating_failed_tool_calls() {
        let dir = tempfile::tempdir().unwrap();
        let mut tl = make_timeline(&dir);
        tl.push(&json!({"type": "user_message", "text": "fix it", "messageId": "m1"}));
        for round in 0..3 {
            tl.push(&json!({
                "type": "tool_call",
                "callId": format!("a{round}"),
                "name": "Edit",
                "status": "failed",
                "error": "conflict",
                "detail": {"type": "edit", "filePath": "a.rs"}
            }));
            tl.push(&json!({
                "type": "tool_call",
                "callId": format!("b{round}"),
                "name": "shell",
                "status": "failed",
                "error": "compile failed",
                "detail": {"type": "shell", "command": "cargo check"}
            }));
        }
        let verdict = detect_turn_loop(&tl).expect("expected alternating failure loop");
        assert_eq!(verdict.kind, "alternating_tool_failure");
    }

    #[test]
    fn ignores_distinct_failures_and_running_tail_preserves_detected_streak() {
        let dir = tempfile::tempdir().unwrap();
        let mut tl = make_timeline(&dir);
        tl.push(&json!({"type": "user_message", "text": "explore", "messageId": "m1"}));
        for i in 1..=6 {
            tl.push(&json!({
                "type": "tool_call",
                "callId": format!("d{i}"),
                "name": "shell",
                "status": "failed",
                "detail": {"type": "shell", "command": format!("check-{i}"), "output": "fail"}
            }));
        }
        assert!(detect_turn_loop(&tl).is_none());

        for i in 1..=3 {
            tl.push(&json!({
                "type": "tool_call",
                "callId": format!("r{i}"),
                "name": "shell",
                "status": "failed",
                "detail": {"type": "shell", "command": "same-cmd", "output": "boom"}
            }));
        }
        tl.push(&json!({
            "type": "tool_call",
            "callId": "r4",
            "name": "shell",
            "status": "running",
            "detail": {"type": "shell", "command": "same-cmd"}
        }));
        assert_eq!(
            detect_turn_loop(&tl).map(|v| v.kind),
            Some("repeated_tool_failure")
        );
    }

    #[test]
    fn detects_polling_shell_commands_and_allows_non_polling_commands() {
        assert!(looks_like_polling_shell_command(
            "while true; do sleep 5; aries worker status w1; done"
        ));
        assert!(looks_like_polling_shell_command(
            "until aries worker read w1 | grep -q done; do sleep 2; done"
        ));
        assert!(looks_like_polling_shell_command(
            "while sleep 3; do /usr/local/bin/aries worker list --json; done"
        ));
        assert!(!looks_like_polling_shell_command("aries worker status w1"));
        assert!(!looks_like_polling_shell_command(
            "aries worker wait w1 --timeout 60"
        ));
        assert!(!looks_like_polling_shell_command(
            "while true; do sleep 1; curl -sf http://localhost:8080/health; done"
        ));
        assert!(!looks_like_polling_shell_command(
            "sleep 2 && aries worker status w1"
        ));
    }
}
