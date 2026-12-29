use super::super::{FailureKind, Outcome, classify_failure, diff, tool};
use serde_json::{Value, json};

pub(super) fn status(item: &Value) -> &'static str {
    match item["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("declined") => "canceled",
        _ => "running",
    }
}

pub(super) fn rows(item: &Value) -> Vec<Value> {
    let id = item["id"].as_str().unwrap_or_default();
    match item["type"].as_str() {
        Some("plan") => match item["text"].as_str().map(str::trim) {
            Some(text) if !text.is_empty() => vec![tool(
                id,
                "ExitPlanMode",
                if item["completedAtMs"].is_null() {
                    "running"
                } else {
                    "completed"
                },
                json!({"type":"plan","text":text}),
                None,
            )],
            _ => vec![],
        },
        Some("commandExecution") => vec![tool(
            id,
            "shell",
            status(item),
            json!({"type":"shell","command":item["command"],"cwd":item["cwd"],
                "output":item["aggregatedOutput"],"exitCode":item["exitCode"]}),
            None,
        )],
        Some("fileChange") => item["changes"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(index, change)| {
                let raw = change["diff"].as_str().unwrap_or_default();
                let detail = match change["kind"]["type"].as_str() {
                    Some("add") => diff::write_from_add(change["path"].clone(), raw),
                    Some("delete") => diff::edit_from_delete(change["path"].clone(), raw),
                    _ => diff::edit_from_diff(change["path"].clone(), raw),
                };
                tool(
                    &format!("{id}:{index}"),
                    "apply_patch",
                    status(item),
                    detail,
                    None,
                )
            })
            .collect(),
        Some("mcpToolCall") => vec![tool(
            id,
            &format!(
                "{}.{}",
                item["server"].as_str().unwrap_or_default(),
                item["tool"].as_str().unwrap_or_default()
            ),
            status(item),
            json!({"type":"unknown","input":item["arguments"],
                "output":if item["error"].is_null() { &item["result"] } else { &item["error"] }}),
            item["error"]["message"].as_str(),
        )],
        Some("webSearch") => vec![tool(
            id,
            "web_search",
            status(item),
            json!({"type":"search","query":item["query"],"toolName":"web_search"}),
            None,
        )],
        Some("collabAgentToolCall") => {
            let receivers: Vec<&str> = item["receiverThreadIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let mut detail = json!({"type":"sub_agent","description":item["prompt"],"log":""});
            if !receivers.is_empty() {
                detail["subagentIds"] = json!(receivers);
            }
            vec![tool(id, "agent", status(item), detail, None)]
        }
        _ => vec![],
    }
}

pub(super) fn slash(text: &str) -> Option<(&str, &str)> {
    let rest = text.trim_start().strip_prefix('/')?;
    let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let name = &rest[..end];
    (!name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b)))
    .then(|| (name, rest[end..].trim()))
}

pub(super) fn is_codex_activity_delta(method: &str, params: &Value) -> bool {
    match method {
        "item/commandExecution/outputDelta"
        | "item/fileChange/outputDelta"
        | "item/plan/delta"
        | "item/reasoning/textDelta" => params["delta"].as_str().is_some_and(|d| !d.is_empty()),
        "item/mcpToolCall/progress" => {
            params["message"]
                .as_str()
                .is_some_and(|m| !m.trim().is_empty())
                || params.get("progress").is_some_and(|v| !v.is_null())
        }
        _ => false,
    }
}

pub(super) fn codex_failure(error: &Value, message: &str) -> Outcome {
    let status = error["httpStatusCode"]
        .as_u64()
        .or_else(|| error["codexErrorInfo"]["httpConnectionFailed"]["httpStatusCode"].as_u64());
    let info_tag = error["codexErrorInfo"]
        .as_str()
        .or_else(|| {
            error["codexErrorInfo"]
                .as_object()
                .and_then(|map| map.keys().next().map(String::as_str))
        })
        .unwrap_or("");
    let kind = match info_tag {
        "unauthorized" => FailureKind::Auth,
        "usageLimitExceeded" | "rateLimitExceeded" => FailureKind::RateLimited,
        "httpConnectionFailed"
        | "responseStreamDisconnected"
        | "responseStreamConnectionFailed"
        | "internalServerError"
        | "serverOverloaded" => FailureKind::TransientNetwork,
        "contextWindowExceeded" | "sandboxError" | "badRequest" => FailureKind::Fatal,
        _ => classify_failure(status, message),
    };
    Outcome::failed_with(kind, message)
}
