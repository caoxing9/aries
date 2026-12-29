use super::model::{TurnSubagentStatus, native_status, non_empty, non_empty_str, norm_str};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WorkerObsSource {
    Delivery,
    Tool,
}

#[derive(Clone, Debug)]
pub(super) struct WorkerObservation {
    pub order: u32,
    pub source: WorkerObsSource,
    pub source_action: Option<String>,
    pub worker_id: String,
    pub label: String,
    pub provider: String,
    pub model: Option<String>,
    pub role: Option<String>,
    pub status: Option<String>,
    pub diff_stat: Option<(u64, u64)>,
    pub error: Option<String>,
    pub has_outcome: bool,
}

#[derive(Clone, Debug)]
pub(super) struct NativeToolObservation {
    pub order: u32,
    pub call_id: String,
    pub name: String,
    pub summary: String,
    pub status: String,
    pub sub_agent_type: String,
    pub is_swarm: bool,
    pub explicit_sub_ids: Vec<String>,
    pub swarm_handles: Vec<String>,
    pub first_line_80: String,
}

#[derive(Clone, Debug)]
pub(super) struct TurnEvidence {
    pub turn_index: usize,
    pub turn_key: String,
    pub start_seq: u64,
    pub end_seq: u64,
    pub human_turn_start_at: Option<String>,
    pub has_running_tool: bool,
    pub has_deliveries: bool,
    pub worker_observations: Vec<WorkerObservation>,
    pub native_observations: Vec<NativeToolObservation>,
}

impl TurnEvidence {
    pub(super) fn has_any(&self) -> bool {
        self.has_deliveries
            || !self.native_observations.is_empty()
            || self
                .worker_observations
                .iter()
                .any(|o| !o.worker_id.is_empty() || o.source == WorkerObsSource::Delivery)
    }
}

pub(super) struct NativeSub<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub subtitle: &'a str,
    pub status: TurnSubagentStatus,
    pub model: Option<&'a str>,
    pub swarm: bool,
    pub origin_turn_key: Option<&'a str>,
}

impl<'a> NativeSub<'a> {
    pub(super) fn from_value(v: &'a Value) -> Option<Self> {
        let id = non_empty(&v["id"])?;
        let title = non_empty(&v["title"])
            .or_else(|| non_empty(&v["description"]))
            .unwrap_or("Sub-agent");
        let subtitle = non_empty(&v["subtitle"])
            .or_else(|| non_empty(&v["description"]))
            .unwrap_or("");
        let swarm = v["swarm"] == true
            || (title.starts_with('@')
                && subtitle
                    .get(..5)
                    .is_some_and(|p| p.eq_ignore_ascii_case("swarm")));
        Some(Self {
            id,
            title,
            subtitle,
            status: native_status(v["status"].as_str().unwrap_or("")),
            model: non_empty(&v["model"]),
            swarm,
            origin_turn_key: non_empty(&v["originTurnKey"]),
        })
    }
}

pub(super) struct NativeToolMatchResult {
    pub matched: Vec<usize>,
    pub already_claimed: bool,
}

fn is_swarm_handle_token(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('@') else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn push_unique_handle(out: &mut Vec<String>, raw: &str) {
    let lower = raw.to_ascii_lowercase();
    if !out.contains(&lower) {
        out.push(lower);
    }
}

fn extract_swarm_handles_from_text(description: &str) -> Vec<String> {
    let head = description
        .split_once(" — ")
        .map_or(description, |(h, _)| h)
        .trim();
    if head.is_empty() {
        return Vec::new();
    }
    let parts: Vec<&str> = head
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() || !parts.iter().all(|p| is_swarm_handle_token(p)) {
        return Vec::new();
    }
    let mut handles = Vec::new();
    for p in parts {
        push_unique_handle(&mut handles, p);
    }
    handles
}

fn extract_swarm_handles_from_output(output: &Value) -> Vec<String> {
    let mut handles = Vec::new();
    let owned;
    let text = match output {
        Value::String(s) => s.as_str(),
        Value::Object(obj) => {
            if let Some(s) = obj.get("text").and_then(Value::as_str) {
                s
            } else if let Some(arr) = obj.get("content").and_then(Value::as_array) {
                owned = arr
                    .iter()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                owned.as_str()
            } else {
                return handles;
            }
        }
        _ => return handles,
    };
    for line in text.lines() {
        let token = line
            .trim()
            .split(|c: char| c.is_whitespace() || c == '(' || c == ',')
            .next()
            .unwrap_or("");
        if is_swarm_handle_token(token) {
            push_unique_handle(&mut handles, token);
        }
    }
    handles
}

fn extract_swarm_handles_from_input(input: &Value) -> Vec<String> {
    let parsed;
    let obj = match input {
        Value::Object(map) => map,
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s.trim()).ok();
            match parsed.as_ref().and_then(Value::as_object) {
                Some(map) => map,
                None => return Vec::new(),
            }
        }
        _ => return Vec::new(),
    };
    let Some(name) = obj
        .get("name")
        .and_then(non_empty)
        .map(|s| s.strip_prefix('@').unwrap_or(s))
        .filter(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    else {
        return Vec::new();
    };
    let mut handles = Vec::new();
    let count = obj
        .get("tasks")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .map(Vec::len)
        .or_else(|| {
            obj.get("n")
                .and_then(Value::as_u64)
                .filter(|&n| n > 1)
                .map(|n| n.min(64) as usize)
        });
    if let Some(k) = count {
        for idx in 1..=k {
            push_unique_handle(&mut handles, &format!("@{name}-{idx}"));
        }
    } else {
        push_unique_handle(&mut handles, &format!("@{name}"));
    }
    handles
}

pub(super) fn extract_swarm_handles(detail: &Value, desc: &str, summary: &str) -> Vec<String> {
    let mut handles = extract_swarm_handles_from_text(desc);
    if handles.is_empty() && summary != desc {
        handles = extract_swarm_handles_from_text(summary);
    }
    if handles.is_empty() {
        handles = extract_swarm_handles_from_output(&detail["output"]);
    }
    if handles.is_empty() {
        handles = extract_swarm_handles_from_input(&detail["input"]);
    }
    handles
}

fn legacy_delivery_label_key(label: &str, provider: &str) -> Option<String> {
    let n_label = norm_str(label);
    if n_label.is_empty() {
        return None;
    }
    Some(format!("{n_label}\0{}", norm_str(provider)))
}

pub(super) fn count_legacy_delivery_labels(
    observations: &[WorkerObservation],
) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for obs in observations {
        if obs.source != WorkerObsSource::Delivery || !obs.worker_id.is_empty() {
            continue;
        }
        if let Some(key) = legacy_delivery_label_key(&obs.label, &obs.provider) {
            *counts.entry(key).or_insert(0) += 1;
        }
    }
    counts
}

fn worker_label_of(a: &Value) -> &str {
    non_empty(&a["lineage"]["label"])
        .or_else(|| non_empty(&a["title"]))
        .unwrap_or("")
}

pub(super) fn resolve_legacy_worker_uniquely<'a>(
    obs: &WorkerObservation,
    workers: &[(&'a str, &'a Value)],
    legacy_counts: &HashMap<String, usize>,
) -> Option<(&'a str, &'a Value)> {
    let target_label = norm_str(&obs.label);
    if target_label.is_empty() {
        return None;
    }
    if let Some(key) = legacy_delivery_label_key(&obs.label, &obs.provider)
        && legacy_counts.get(&key).copied().unwrap_or(0) > 1
    {
        return None;
    }
    let target_prov = norm_str(&obs.provider);
    let prov_match = |a: &Value| {
        target_prov.is_empty() || norm_str(a["provider"].as_str().unwrap_or("")) == target_prov
    };
    let exact: Vec<(&'a str, &'a Value)> = workers
        .iter()
        .copied()
        .filter(|(_, a)| norm_str(worker_label_of(a)) == target_label && prov_match(a))
        .collect();
    if exact.len() == 1 {
        return Some(exact[0]);
    }
    if exact.len() > 1 || target_label.chars().count() < 4 {
        return None;
    }
    let prefix: Vec<(&'a str, &'a Value)> = workers
        .iter()
        .copied()
        .filter(|(_, a)| norm_str(worker_label_of(a)).starts_with(&target_label) && prov_match(a))
        .collect();
    (prefix.len() == 1).then(|| prefix[0])
}

fn finalize_native_candidates(
    candidates: &[usize],
    all_subs: &[NativeSub<'_>],
    claimed_sub_ids: &HashSet<String>,
) -> NativeToolMatchResult {
    let mut matched = Vec::new();
    let mut seen = HashSet::new();
    let mut already_claimed = false;
    for &idx in candidates {
        let id = all_subs[idx].id;
        if !seen.insert(id) {
            continue;
        }
        if claimed_sub_ids.contains(id) {
            already_claimed = true;
        } else {
            matched.push(idx);
        }
    }
    NativeToolMatchResult {
        matched,
        already_claimed,
    }
}

pub(super) fn resolve_native_tool_matches(
    obs: &NativeToolObservation,
    all_subs: &[NativeSub<'_>],
    sub_by_id: &HashMap<&str, usize>,
    claimed_sub_ids: &HashSet<String>,
) -> NativeToolMatchResult {
    if !obs.explicit_sub_ids.is_empty() {
        let explicit: Vec<usize> = obs
            .explicit_sub_ids
            .iter()
            .filter_map(|id| sub_by_id.get(id.as_str()).copied())
            .collect();
        return finalize_native_candidates(&explicit, all_subs, claimed_sub_ids);
    }

    let mut structural = Vec::new();
    if !obs.call_id.is_empty() {
        if let Some(&direct) = sub_by_id.get(obs.call_id.as_str()) {
            structural.push(direct);
        }
        let prefix = format!("{}:", obs.call_id);
        for (idx, sub) in all_subs.iter().enumerate() {
            if sub.id.starts_with(&prefix) {
                structural.push(idx);
            }
        }
    }
    if obs.is_swarm && !obs.swarm_handles.is_empty() {
        for (idx, sub) in all_subs.iter().enumerate() {
            if sub.swarm
                && obs
                    .swarm_handles
                    .iter()
                    .any(|h| h == &sub.title.trim().to_ascii_lowercase())
            {
                structural.push(idx);
            }
        }
    }
    if !structural.is_empty() {
        return finalize_native_candidates(&structural, all_subs, claimed_sub_ids);
    }

    let is_codex_tool = obs.name == "agent" && obs.sub_agent_type.is_empty();
    if is_codex_tool && !obs.first_line_80.is_empty() {
        let by_codex: Vec<usize> = all_subs
            .iter()
            .enumerate()
            .filter_map(|(idx, s)| (s.title == obs.first_line_80).then_some(idx))
            .collect();
        if !by_codex.is_empty() {
            return finalize_native_candidates(&by_codex, all_subs, claimed_sub_ids);
        }
    }

    if let Some(summary) = non_empty_str(&obs.summary) {
        let all_exact: Vec<usize> = all_subs
            .iter()
            .enumerate()
            .filter_map(|(idx, s)| (s.title == summary).then_some(idx))
            .collect();
        if !all_exact.is_empty() {
            return match all_exact
                .into_iter()
                .find(|&idx| !claimed_sub_ids.contains(all_subs[idx].id))
            {
                Some(idx) => NativeToolMatchResult {
                    matched: vec![idx],
                    already_claimed: false,
                },
                None => NativeToolMatchResult {
                    matched: Vec::new(),
                    already_claimed: true,
                },
            };
        }
    }

    if !obs.first_line_80.is_empty() && obs.first_line_80 != obs.summary {
        let by_line: Vec<usize> = all_subs
            .iter()
            .enumerate()
            .filter_map(|(idx, s)| (s.title == obs.first_line_80).then_some(idx))
            .collect();
        if by_line.len() == 1 {
            return finalize_native_candidates(&by_line, all_subs, claimed_sub_ids);
        }
    }

    NativeToolMatchResult {
        matched: Vec::new(),
        already_claimed: false,
    }
}
