use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TurnSubagentKind {
    Worker,
    Native,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TurnSubagentOrigin {
    Worker,
    Review,
    Side,
    Compare,
    Standalone,
    Native,
    Swarm,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TurnSubagentStatus {
    Running,
    Waiting,
    Completed,
    Failed,
    Interrupted,
    Canceled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SubagentDockPhase {
    Hidden,
    Active,
    Synthesizing,
    Settled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DockCrownMode {
    Hidden,
    Settled,
    Single,
    Group,
    Fanout,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnSubagent {
    pub key: String,
    pub kind: TurnSubagentKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u32>,
    pub status: TurnSubagentStatus,
    pub origin: TurnSubagentOrigin,
    pub title: String,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_role_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    pub clickable: bool,
    pub first_seen_order: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnSubagentsGroup {
    pub turn_key: String,
    pub start_seq: u64,
    pub end_seq: u64,
    pub has_running_tool: bool,
    pub entries: Vec<TurnSubagent>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveSubagentsProjection {
    pub phase: SubagentDockPhase,
    pub crown_mode: DockCrownMode,
    pub suppress_last_turn_settled: bool,
    pub waiting_on_workers: bool,
    pub wave_key: String,
    pub active: Vec<TurnSubagent>,
    pub completed_keys: Vec<String>,
    pub running_count: u32,
    pub waiting_count: u32,
    pub done_in_active_count: u32,
    pub total_active_count: u32,
    pub completed_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_child_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnSubagentsSnapshot {
    pub parent_agent_id: String,
    pub epoch: String,
    pub revision: u64,
    pub live: LiveSubagentsProjection,
    pub turns: BTreeMap<String, TurnSubagentsGroup>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ChildLifecycle {
    Waiting,
    Running,
    Terminal,
}

pub(super) fn non_empty(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

pub(super) fn non_empty_str(s: &str) -> Option<&str> {
    let trimmed = s.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

pub(super) fn norm_str(s: &str) -> String {
    s.trim().to_lowercase()
}

pub(super) fn clean_model_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let cleaned = match trimmed.rsplit_once(['/', ':']) {
        Some((_, tail)) if !tail.is_empty() => tail,
        _ => trimmed,
    };
    Some(cleaned.to_owned())
}

pub(super) fn is_worker_of(agent: &Value, parent_id: &str) -> bool {
    agent.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
        && (agent["parentAgentId"].as_str() == Some(parent_id)
            || agent
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(parent_id))
}

pub(super) fn worker_role_key(role: Option<&str>) -> &'static str {
    match role.map(str::trim) {
        Some("reviewer") => "Review",
        Some("side") => "Side chat",
        Some("compare") => "Compare",
        _ => "Task",
    }
}

pub(super) fn worker_origin(
    provider: &str,
    role: Option<&str>,
    parent_provider: &str,
) -> TurnSubagentOrigin {
    match role.map(str::trim) {
        Some("side") => TurnSubagentOrigin::Side,
        Some("reviewer") => TurnSubagentOrigin::Review,
        Some("compare") => TurnSubagentOrigin::Compare,
        _ if !parent_provider.is_empty() && provider == parent_provider => {
            TurnSubagentOrigin::Standalone
        }
        _ => TurnSubagentOrigin::Worker,
    }
}

pub(super) fn native_origin(swarm: bool) -> TurnSubagentOrigin {
    if swarm {
        TurnSubagentOrigin::Swarm
    } else {
        TurnSubagentOrigin::Native
    }
}

pub(super) fn native_role_key(swarm: bool) -> &'static str {
    if swarm { "Swarm" } else { "Native" }
}

pub(super) fn is_agent_running(agent: &Value) -> bool {
    matches!(agent["status"].as_str(), Some("running" | "initializing"))
}

pub(super) fn has_pending_permissions(agent: &Value) -> bool {
    agent["pendingPermissions"]
        .as_array()
        .is_some_and(|arr| !arr.is_empty())
}

fn phase_to_status(phase: &str) -> Option<TurnSubagentStatus> {
    match phase.trim().to_ascii_lowercase().as_str() {
        "failed" => Some(TurnSubagentStatus::Failed),
        "interrupted" => Some(TurnSubagentStatus::Interrupted),
        "canceled" => Some(TurnSubagentStatus::Canceled),
        "completed" => Some(TurnSubagentStatus::Completed),
        "recovering" | "starting" | "running" => Some(TurnSubagentStatus::Running),
        "waiting" => Some(TurnSubagentStatus::Waiting),
        _ => None,
    }
}

pub(super) fn worker_status(agent: &Value) -> TurnSubagentStatus {
    if has_pending_permissions(agent) {
        return TurnSubagentStatus::Waiting;
    }
    if is_agent_running(agent) {
        return TurnSubagentStatus::Running;
    }
    for phase in [
        agent.pointer("/workerState/phase").and_then(Value::as_str),
        agent.pointer("/execution/phase").and_then(Value::as_str),
    ] {
        if let Some(status) = phase.and_then(phase_to_status) {
            return status;
        }
    }
    let outcome = agent.pointer("/lineage/outcome").and_then(Value::as_str);
    if agent["status"].as_str() == Some("error") || outcome == Some("failed") {
        return TurnSubagentStatus::Failed;
    }
    if outcome == Some("interrupted") || agent["attentionReason"].as_str() == Some("interrupted") {
        return TurnSubagentStatus::Interrupted;
    }
    if outcome == Some("canceled") {
        return TurnSubagentStatus::Canceled;
    }
    TurnSubagentStatus::Completed
}

pub(super) fn native_status(status: &str) -> TurnSubagentStatus {
    match status.trim().to_ascii_lowercase().as_str() {
        "running" => TurnSubagentStatus::Running,
        "failed" => TurnSubagentStatus::Failed,
        "canceled" => TurnSubagentStatus::Canceled,
        _ => TurnSubagentStatus::Completed,
    }
}

pub(super) fn normalize_terminal_status(raw: Option<&str>) -> TurnSubagentStatus {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("failed" | "error") => TurnSubagentStatus::Failed,
        Some("interrupted") => TurnSubagentStatus::Interrupted,
        Some("canceled" | "removed") => TurnSubagentStatus::Canceled,
        _ => TurnSubagentStatus::Completed,
    }
}

pub(super) fn to_terminal_status(status: TurnSubagentStatus) -> TurnSubagentStatus {
    match status {
        TurnSubagentStatus::Failed => TurnSubagentStatus::Failed,
        TurnSubagentStatus::Interrupted => TurnSubagentStatus::Interrupted,
        TurnSubagentStatus::Canceled => TurnSubagentStatus::Canceled,
        TurnSubagentStatus::Running
        | TurnSubagentStatus::Waiting
        | TurnSubagentStatus::Completed => TurnSubagentStatus::Completed,
    }
}

pub(super) fn child_lifecycle(status: TurnSubagentStatus, waiting_human: bool) -> ChildLifecycle {
    if waiting_human {
        ChildLifecycle::Waiting
    } else if matches!(
        status,
        TurnSubagentStatus::Running | TurnSubagentStatus::Waiting
    ) {
        ChildLifecycle::Running
    } else {
        ChildLifecycle::Terminal
    }
}

pub(super) fn worker_execution_reason(agent: &Value) -> Option<String> {
    [
        agent.pointer("/workerState/interruption/message"),
        agent.pointer("/workerState/lastFailure/detail"),
        agent.pointer("/lastFailure/detail"),
        agent.pointer("/execution/detail"),
        agent.pointer("/lineage/interruptedReason"),
    ]
    .into_iter()
    .flatten()
    .find_map(non_empty)
    .map(str::to_owned)
}

pub(super) fn extract_diff_stat(v: &Value) -> Option<(u64, u64)> {
    let obj = v.as_object()?;
    let additions = obj.get("additions").and_then(Value::as_u64).unwrap_or(0);
    let deletions = obj.get("deletions").and_then(Value::as_u64).unwrap_or(0);
    let has_files = obj
        .get("files")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|f| f.as_str().is_some()));
    (additions > 0 || deletions > 0 || has_files).then_some((additions, deletions))
}

fn strip_bracketed_filenames(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != b']' && bytes[j] != b'\n' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b']' {
                let inner = &raw[i + 1..j];
                if let Some((stem, ext)) = inner.rsplit_once('.')
                    && !stem.is_empty()
                    && !ext.is_empty()
                    && ext.bytes().all(|b| b.is_ascii_alphanumeric())
                {
                    out.push(' ');
                    i = j + 1;
                    continue;
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn folder_name(cwd: &str) -> &str {
    let trimmed = cwd.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(cwd)
}

pub(super) fn conversation_title(agent: &Value) -> String {
    let raw = non_empty(&agent["title"])
        .unwrap_or_else(|| folder_name(agent["cwd"].as_str().unwrap_or_default()));
    if agent.pointer("/labels/aries.named").and_then(Value::as_str) == Some("1") {
        return raw.to_owned();
    }
    let cleaned = strip_bracketed_filenames(raw);
    let Some(line) = cleaned.lines().map(str::trim).find(|l| !l.is_empty()) else {
        return raw.to_owned();
    };
    let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(120).collect()
}

pub(super) fn worker_live_title(agent: &Value) -> String {
    if let Some(label) = agent.pointer("/lineage/label").and_then(non_empty) {
        return label.to_owned();
    }
    conversation_title(agent)
}

pub(super) fn native_subagent_subtitle(title: &str, subtitle: &str, swarm: bool) -> Option<String> {
    let trimmed = if swarm {
        let s = subtitle.trim();
        let after_prefix = s
            .get(..5)
            .filter(|p| p.eq_ignore_ascii_case("swarm"))
            .map_or(s, |_| {
                let rest = s[5..].trim_start();
                rest.strip_prefix('·').map_or(rest, str::trim_start)
            });
        after_prefix.trim()
    } else {
        subtitle.trim()
    };
    (!trimmed.is_empty() && trimmed != title).then(|| trimmed.to_owned())
}

pub(super) fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}
