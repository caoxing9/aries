use super::{
    OrchCallScope, StreamPiece, extract_mcp_input, extract_text_output, is_direct_json_obj,
    non_empty, split_stream_pieces,
};
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolOrchBrief {
    pub actions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_action: Option<String>,
    pub docked: bool,
    pub is_evidence: bool,
    pub is_settle: bool,
    pub is_error: bool,
    pub peer: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workers_count: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_running_worker: bool,
}

pub(super) fn is_evidence(a: &str) -> bool {
    matches!(a, "delegate" | "spawn" | "wait" | "send" | "read" | "apply")
}

fn is_docked_shell_action(a: &str) -> bool {
    matches!(a, "delegate" | "spawn" | "wait")
}

fn is_settle_action(a: &str) -> bool {
    matches!(a, "apply" | "cleanup")
}

fn is_quiet_mcp_action(a: &str) -> bool {
    matches!(
        a,
        "targets"
            | "route"
            | "status"
            | "list"
            | "read"
            | "diff"
            | "artifacts"
            | "cleanup"
            | "cancel"
            | "board"
            | "board_list"
            | "board_read"
            | "board_publish"
            | "board_update"
            | "board_delete"
            | "subagents"
            | "subagents_list"
            | "subagents_delete"
    )
}

fn clip_snippet(raw: &str, max_chars: usize) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut chars = line.chars();
    let kept: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        let prefix: String = kept.chars().take(max_chars.saturating_sub(1)).collect();
        Some(format!("{prefix}…"))
    } else {
        Some(kept)
    }
}

fn push_unique_action(out: &mut Vec<String>, raw: &str) {
    let norm = raw.trim().to_ascii_lowercase();
    if !norm.is_empty() && !out.iter().any(|existing| existing == &norm) {
        out.push(norm);
    }
}

fn collect_actions(detail: &Value, scope: Option<&OrchCallScope>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = detail.get("orchActions").and_then(Value::as_array) {
        for item in arr {
            if let Some(raw) = item.as_str() {
                push_unique_action(&mut out, raw);
            }
        }
    }
    if out.is_empty()
        && let Some(scope) = scope
    {
        for &act in &scope.actions {
            push_unique_action(&mut out, act);
        }
    }
    out
}

fn extract_non_peer_json(output: &Value) -> Option<Value> {
    if is_direct_json_obj(output) {
        return (output["peer"] != true).then(|| output.clone());
    }
    split_stream_pieces(&extract_text_output(output))
        .0
        .into_iter()
        .find_map(|p| match p {
            StreamPiece::Json(v) if v["peer"] != true => Some(v),
            _ => None,
        })
}

fn build_summary_hint(
    primary_action: Option<&str>,
    mcp_input: Option<&Value>,
    orch_meta: Option<&Value>,
    scope: Option<&OrchCallScope>,
) -> Option<String> {
    match primary_action? {
        "delegate" | "spawn" | "send" => {
            let raw = mcp_input
                .and_then(|i| non_empty(&i["prompt"]).or_else(|| non_empty(&i["text"])))?;
            clip_snippet(raw, 72)
        }
        "apply" | "artifacts" => mcp_input
            .and_then(|i| non_empty(&i["path"]))
            .or_else(|| scope.and_then(|s| s.hint_path.as_deref()))
            .map(str::to_owned),
        "board" | "board_list" | "board_read" | "board_publish" | "board_update"
        | "board_delete" => mcp_input
            .and_then(|i| non_empty(&i["title"]))
            .or_else(|| orch_meta.and_then(|m| non_empty(&m["title"])))
            .or_else(|| mcp_input.and_then(|i| non_empty(&i["summary"])))
            .or_else(|| scope.and_then(|s| s.hint_summary.as_deref()))
            .or_else(|| mcp_input.and_then(|i| non_empty(&i["op"])))
            .or_else(|| orch_meta.and_then(|m| non_empty(&m["op"])))
            .map(str::to_owned),
        _ => None,
    }
}

pub(super) fn build_tool_orch_brief(
    status: &str,
    detail: &Value,
    raw_output: &Value,
    scope: Option<&OrchCallScope>,
    is_mcp: bool,
) -> ToolOrchBrief {
    let actions = collect_actions(detail, scope);
    let is_error = detail["outputIsError"] == true;
    let peer = detail["peer"] == true;
    let is_evidence_call = !peer
        && if is_mcp {
            actions.first().is_some_and(|a| is_evidence(a))
        } else {
            actions.iter().any(|a| is_evidence(a))
        };
    let is_settle = actions.iter().any(|a| is_settle_action(a));
    let docked = !peer
        && if is_mcp {
            actions.first().is_none_or(|a| !is_quiet_mcp_action(a))
        } else {
            actions.iter().any(|a| is_docked_shell_action(a))
        };
    let effective_workers: &[Value] = if status == "failed"
        || is_error
        || peer
        || (!actions.is_empty() && !actions.iter().any(|a| is_evidence(a)))
    {
        &[]
    } else {
        detail
            .get("orchWorkers")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    };
    let first_worker = (effective_workers.len() == 1).then(|| &effective_workers[0]);
    let primary_action = first_worker
        .and_then(|w| non_empty(&w["sourceAction"]))
        .map(str::to_ascii_lowercase)
        .or_else(|| {
            actions
                .iter()
                .find(|a| matches!(a.as_str(), "wait" | "delegate" | "spawn"))
                .cloned()
        })
        .or_else(|| actions.iter().find(|a| is_evidence(a)).cloned())
        .or_else(|| actions.first().cloned());
    let orch_meta = detail.get("orchMeta").filter(|v| v.is_object());
    let mcp_input = extract_mcp_input(detail);
    let output_obj = extract_non_peer_json(raw_output);
    let worker_id = if effective_workers.len() > 1 {
        None
    } else {
        first_worker
            .and_then(|w| non_empty(&w["workerId"]))
            .or_else(|| orch_meta.and_then(|m| non_empty(&m["workerId"])))
            .or_else(|| mcp_input.as_ref().and_then(|i| non_empty(&i["workerId"])))
            .or_else(|| {
                (is_mcp && !peer).then_some(())?;
                output_obj.as_ref().and_then(|o| {
                    non_empty(&o["workerId"]).or_else(|| non_empty(&o["agent"]["id"]))
                })
            })
            .map(str::to_owned)
    };
    let input_provider = mcp_input
        .as_ref()
        .and_then(|i| non_empty(&i["to"]))
        .and_then(|t| t.split(':').next())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let provider = first_worker
        .and_then(|w| non_empty(&w["provider"]))
        .or_else(|| orch_meta.and_then(|m| non_empty(&m["provider"])))
        .or_else(|| output_obj.as_ref().and_then(|o| non_empty(&o["provider"])))
        .or_else(|| {
            output_obj
                .as_ref()
                .and_then(|o| non_empty(&o["agent"]["provider"]))
        })
        .or(input_provider)
        .map(str::to_owned);
    let label = mcp_input
        .as_ref()
        .and_then(|i| non_empty(&i["label"]))
        .or_else(|| first_worker.and_then(|w| non_empty(&w["label"])))
        .or_else(|| orch_meta.and_then(|m| non_empty(&m["label"])))
        .or_else(|| output_obj.as_ref().and_then(|o| non_empty(&o["label"])))
        .or_else(|| {
            output_obj
                .as_ref()
                .and_then(|o| non_empty(&o["agent"]["lineage"]["label"]))
        })
        .map(str::to_owned);
    let role = mcp_input
        .as_ref()
        .and_then(|i| non_empty(&i["role"]))
        .or_else(|| orch_meta.and_then(|m| non_empty(&m["role"])))
        .or_else(|| first_worker.and_then(|w| non_empty(&w["role"])))
        .map(str::to_owned);
    let summary_hint = build_summary_hint(
        primary_action.as_deref(),
        mcp_input.as_ref(),
        orch_meta,
        scope,
    );
    let workers_arr = output_obj
        .as_ref()
        .and_then(|o| o.get("workers"))
        .and_then(Value::as_array);
    let wait_bucket_sum = output_obj.as_ref().map_or(0usize, |o| {
        o["completed"].as_array().map_or(0, Vec::len)
            + o["waitingOnHuman"].as_array().map_or(0, Vec::len)
            + o["stillRunning"].as_array().map_or(0, Vec::len)
    });
    let workers_count = if let Some(arr) = workers_arr {
        u32::try_from(arr.len()).ok()
    } else if wait_bucket_sum > 0 {
        u32::try_from(wait_bucket_sum).ok()
    } else if !effective_workers.is_empty() {
        u32::try_from(effective_workers.len()).ok()
    } else {
        None
    };
    let has_running_worker = workers_arr.is_some_and(|arr| {
        arr.iter()
            .any(|w| matches!(w["status"].as_str(), Some("running" | "initializing")))
    });
    ToolOrchBrief {
        actions,
        primary_action,
        docked,
        is_evidence: is_evidence_call,
        is_settle,
        is_error,
        peer,
        worker_id,
        provider,
        label,
        role,
        summary_hint,
        workers_count,
        has_running_worker,
    }
}
