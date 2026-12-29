use super::matcher::{
    NativeToolObservation, TurnEvidence, WorkerObsSource, WorkerObservation, extract_swarm_handles,
};
use super::model::{extract_diff_stat, non_empty};
use crate::timeline::{Row, is_human_user_message, turn_key_for_human_row};
use serde_json::Value;

fn first_line_trimmed(raw: &str, max_chars: usize) -> String {
    let Some(line) = raw.lines().map(str::trim).find(|l| !l.is_empty()) else {
        return String::new();
    };
    line.chars().take(max_chars).collect()
}

fn extract_native_observation(item: &Value, order: u32) -> NativeToolObservation {
    let detail = &item["detail"];
    let call_id = non_empty(&item["callId"]).unwrap_or("").to_owned();
    let name = non_empty(&item["name"]).unwrap_or("").to_owned();
    let status = item["status"].as_str().unwrap_or("").to_owned();
    let sub_agent_type = non_empty(&detail["subAgentType"]).unwrap_or("").to_owned();
    let is_swarm =
        sub_agent_type.eq_ignore_ascii_case("swarm") || name.eq_ignore_ascii_case("swarm");
    let mut explicit_sub_ids = Vec::new();
    if let Some(arr) = detail.get("subagentIds").and_then(Value::as_array) {
        for entry in arr {
            if let Some(id) = non_empty(entry)
                && !explicit_sub_ids.iter().any(|existing| existing == id)
            {
                explicit_sub_ids.push(id.to_owned());
            }
        }
    }
    if let Some(id) = non_empty(&detail["subagentId"])
        && !explicit_sub_ids.iter().any(|existing| existing == id)
    {
        explicit_sub_ids.push(id.to_owned());
    }
    let summary_val = non_empty(&detail["description"])
        .or_else(|| non_empty(&detail["title"]))
        .unwrap_or("");
    let desc = detail["description"].as_str().unwrap_or(summary_val);
    let summary = if !summary_val.is_empty() {
        summary_val
    } else {
        desc
    };
    let swarm_handles = if is_swarm {
        extract_swarm_handles(detail, desc, summary)
    } else {
        Vec::new()
    };
    let source_for_line = if !desc.is_empty() { desc } else { summary };
    NativeToolObservation {
        order,
        call_id,
        name,
        summary: summary.to_owned(),
        status,
        sub_agent_type,
        is_swarm,
        explicit_sub_ids,
        swarm_handles,
        first_line_80: first_line_trimmed(source_for_line, 80),
    }
}

fn is_orch_tool_failed(item: &Value) -> bool {
    item["status"].as_str() == Some("failed")
        || item
            .pointer("/detail/orch/isError")
            .and_then(Value::as_bool)
            == Some(true)
        || item
            .pointer("/detail/outputIsError")
            .and_then(Value::as_bool)
            == Some(true)
}

fn normalize_extracted_status(
    phase: Option<&str>,
    status: Option<&str>,
) -> (Option<&'static str>, bool) {
    match phase.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("failed" | "error") => return (Some("failed"), true),
        Some("interrupted") => return (Some("interrupted"), true),
        Some("canceled") => return (Some("canceled"), true),
        Some("completed") => return (Some("completed"), true),
        Some("waiting_human" | "waiting") => return (Some("waiting"), false),
        Some("running" | "queued" | "starting" | "recovering" | "settling") => {
            return (Some("running"), false);
        }
        _ => {}
    }
    match status.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("error" | "failed") => (Some("failed"), true),
        Some("interrupted") => (Some("interrupted"), true),
        Some("canceled" | "removed") => (Some("canceled"), true),
        Some("completed") => (Some("completed"), true),
        Some("running" | "initializing") => (Some("running"), false),
        _ => (None, false),
    }
}

fn extract_delivery_workers(item: &Value, next_order: &mut u32) -> Vec<WorkerObservation> {
    let enriched;
    let source = if item.get("orchestration").is_none_or(Value::is_null) {
        enriched = crate::orchestration::brief::enrich_item(item);
        &enriched
    } else {
        item
    };
    let Some(arr) = source
        .pointer("/orchestration/workers")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let label = obj
            .get("label")
            .and_then(non_empty)
            .or_else(|| obj.get("workerId").and_then(non_empty))
            .unwrap_or("");
        if label.is_empty() {
            continue;
        }
        let worker_id = obj
            .get("workerId")
            .and_then(non_empty)
            .unwrap_or("")
            .to_owned();
        let provider = obj
            .get("provider")
            .and_then(non_empty)
            .unwrap_or("")
            .to_owned();
        let status = obj
            .get("status")
            .and_then(non_empty)
            .or_else(|| entry.pointer("/workerState/phase").and_then(non_empty))
            .unwrap_or("completed")
            .to_owned();
        let error = obj
            .get("error")
            .and_then(non_empty)
            .or_else(|| {
                entry
                    .pointer("/workerState/interruption/message")
                    .and_then(non_empty)
            })
            .map(str::to_owned);
        let order = *next_order;
        *next_order = next_order.saturating_add(1);
        out.push(WorkerObservation {
            order,
            source: WorkerObsSource::Delivery,
            source_action: None,
            worker_id,
            label: label.to_owned(),
            provider,
            model: obj.get("model").and_then(non_empty).map(str::to_owned),
            role: obj.get("role").and_then(non_empty).map(str::to_owned),
            status: Some(status),
            diff_stat: obj.get("diffStat").and_then(extract_diff_stat),
            error,
            has_outcome: true,
        });
    }
    out
}

fn extract_tool_workers(item: &Value, next_order: &mut u32) -> (Vec<WorkerObservation>, bool) {
    let enriched;
    let source = if item["detail"].get("orch").is_none() {
        enriched = crate::orchestration::brief::enrich_item(item);
        &enriched
    } else {
        item
    };
    if is_orch_tool_failed(source) {
        return (Vec::new(), false);
    }
    let Some(brief) = source.pointer("/detail/orch").filter(|v| v.is_object()) else {
        return (Vec::new(), false);
    };
    let is_docked = brief["docked"] == true;
    let is_ev = is_docked || brief["isEvidence"] == true;
    if !is_ev {
        return (Vec::new(), false);
    }
    let status_str = source["status"].as_str().unwrap_or("");
    let running_docked = is_docked && status_str == "running";
    if brief["isError"] == true || brief["peer"] == true || brief["isEvidence"] == false {
        return (Vec::new(), running_docked);
    }
    let fallback_action = non_empty(&brief["primaryAction"])
        .or_else(|| {
            brief
                .get("actions")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(non_empty)
        })
        .map(str::to_ascii_lowercase);
    let mut out = Vec::new();
    if let Some(arr) = source
        .pointer("/detail/orchWorkers")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        for raw in arr {
            let Some(worker_id) = non_empty(&raw["workerId"]) else {
                continue;
            };
            let phase = non_empty(&raw["phase"]);
            let (norm_status, norm_outcome) =
                normalize_extracted_status(phase, non_empty(&raw["status"]));
            let has_outcome = raw["hasOutcome"].as_bool().unwrap_or(norm_outcome);
            let order = *next_order;
            *next_order = next_order.saturating_add(1);
            out.push(WorkerObservation {
                order,
                source: WorkerObsSource::Tool,
                source_action: non_empty(&raw["sourceAction"])
                    .map(str::to_ascii_lowercase)
                    .or_else(|| fallback_action.clone()),
                worker_id: worker_id.to_owned(),
                label: non_empty(&raw["label"]).unwrap_or("").to_owned(),
                provider: non_empty(&raw["provider"]).unwrap_or("").to_owned(),
                model: non_empty(&raw["model"]).map(str::to_owned),
                role: non_empty(&raw["role"]).map(str::to_owned),
                status: norm_status.map(str::to_owned),
                diff_stat: raw.get("diffStat").and_then(extract_diff_stat),
                error: non_empty(&raw["error"]).map(str::to_owned),
                has_outcome,
            });
        }
    } else if status_str != "canceled"
        && let Some(worker_id) = non_empty(&brief["workerId"])
    {
        let order = *next_order;
        *next_order = next_order.saturating_add(1);
        out.push(WorkerObservation {
            order,
            source: WorkerObsSource::Tool,
            source_action: fallback_action,
            worker_id: worker_id.to_owned(),
            label: non_empty(&brief["label"]).unwrap_or("").to_owned(),
            provider: non_empty(&brief["provider"]).unwrap_or("").to_owned(),
            model: None,
            role: non_empty(&brief["role"]).map(str::to_owned),
            status: None,
            diff_stat: None,
            error: None,
            has_outcome: false,
        });
    }
    (out, running_docked)
}

fn collect_turn_slice(
    rows: &[Row],
    turn_index: usize,
    start: usize,
    body: usize,
    end: usize,
    turn_key: String,
    human_turn_start_at: Option<String>,
) -> TurnEvidence {
    let start_seq = rows[start].start;
    let end_seq = rows[start..end]
        .iter()
        .map(|row| row.end)
        .max()
        .unwrap_or(rows[start].end);
    let mut has_running_tool = false;
    let mut has_deliveries = false;
    let mut worker_observations = Vec::new();
    let mut native_observations = Vec::new();
    let mut next_order: u32 = 0;

    for row in &rows[body..end] {
        let item = &row.item;
        match item["type"].as_str() {
            Some("user_message") if item["source"].as_str() == Some("orchestration") => {
                let parsed = extract_delivery_workers(item, &mut next_order);
                if !parsed.is_empty() {
                    has_deliveries = true;
                    worker_observations.extend(parsed);
                }
            }
            Some("tool_call") => {
                if item["detail"]["type"].as_str() == Some("sub_agent") {
                    if item["status"].as_str() == Some("running") {
                        has_running_tool = true;
                    }
                    let order = next_order;
                    next_order = next_order.saturating_add(1);
                    native_observations.push(extract_native_observation(item, order));
                } else {
                    let (workers, running_docked) = extract_tool_workers(item, &mut next_order);
                    if running_docked {
                        has_running_tool = true;
                    }
                    worker_observations.extend(workers);
                }
            }
            _ => {}
        }
    }

    TurnEvidence {
        turn_index,
        turn_key,
        start_seq,
        end_seq,
        human_turn_start_at,
        has_running_tool,
        has_deliveries,
        worker_observations,
        native_observations,
    }
}

pub(super) fn collect_turn_evidences(rows: &[Row], epoch: &str) -> Vec<TurnEvidence> {
    if rows.is_empty() {
        return Vec::new();
    }
    let mut starts: Vec<usize> = Vec::new();
    if !is_human_user_message(&rows[0].item) {
        starts.push(0);
    }
    for (idx, row) in rows.iter().enumerate() {
        if is_human_user_message(&row.item) {
            starts.push(idx);
        }
    }
    let mut turns = Vec::with_capacity(starts.len());
    for (turn_index, &start) in starts.iter().enumerate() {
        let end = starts.get(turn_index + 1).copied().unwrap_or(rows.len());
        let has_human = is_human_user_message(&rows[start].item);
        let body = if has_human { start + 1 } else { start };
        let turn_key = if has_human {
            turn_key_for_human_row(&rows[start], epoch)
        } else {
            "head".to_owned()
        };
        let human_turn_start_at = if has_human {
            non_empty(&rows[start].item["at"]).map(str::to_owned)
        } else {
            None
        };
        turns.push(collect_turn_slice(
            rows,
            turn_index,
            start,
            body,
            end,
            turn_key,
            human_turn_start_at,
        ));
    }
    turns
}
