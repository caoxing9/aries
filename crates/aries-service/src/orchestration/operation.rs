use super::*;
use crate::timeline::{InterruptionKind, TurnInterruption};

pub(crate) const MAX_OPERATIONS: usize = 512;
pub(crate) const MAX_QUEUED_INPUTS_PER_WORKER: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OperationKind {
    Delegate,
    Followup,
    Mention,
    Peer,
}

impl OperationKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Delegate => "delegate",
            Self::Followup => "followup",
            Self::Mention => "mention",
            Self::Peer => "peer",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OperationPhase {
    Queued,
    Running,
    WaitingHuman,
    Settling,
    Completed,
    Interrupted,
    Failed,
    Canceled,
}

impl OperationPhase {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::WaitingHuman => "waiting_human",
            Self::Settling => "settling",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
            Self::Canceled => "canceled",
        }
    }

    pub(crate) const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Interrupted | Self::Failed | Self::Canceled
        )
    }

    pub(crate) fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("queued") => Some(Self::Queued),
            Some("running") => Some(Self::Running),
            Some("waiting_human") => Some(Self::WaitingHuman),
            Some("settling") => Some(Self::Settling),
            Some("completed") => Some(Self::Completed),
            Some("interrupted") => Some(Self::Interrupted),
            Some("failed") => Some(Self::Failed),
            Some("canceled") => Some(Self::Canceled),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DeliveryMode {
    Queue,
    Steer,
    Interrupt,
}

impl DeliveryMode {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Queue => "queue",
            Self::Steer => "steer",
            Self::Interrupt => "interrupt",
        }
    }

    pub(crate) fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("queue") => Ok(Self::Queue),
            Some("steer") => Ok(Self::Steer),
            Some("interrupt") => Ok(Self::Interrupt),
            Some(other) => Err(format!(
                "Unsupported deliveryMode '{other}' (expected 'queue', 'steer', or 'interrupt')"
            )),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DeliveryKind {
    Dispatched,
    Queued,
    Steered,
    Reopened,
}

impl DeliveryKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Dispatched => "dispatched",
            Self::Queued => "queued",
            Self::Steered => "steered",
            Self::Reopened => "reopened",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FailureReason {
    UsageLimit,
    ContextOverflow,
    PermissionDenied,
    ToolFailed,
    ProviderError,
    Timeout,
    Canceled,
    Unknown,
}

impl FailureReason {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::UsageLimit => "usage_limit",
            Self::ContextOverflow => "context_overflow",
            Self::PermissionDenied => "permission_denied",
            Self::ToolFailed => "tool_failed",
            Self::ProviderError => "provider_error",
            Self::Timeout => "timeout",
            Self::Canceled => "canceled",
            Self::Unknown => "unknown",
        }
    }

    pub(crate) const fn retryable(self) -> bool {
        matches!(self, Self::UsageLimit | Self::ProviderError | Self::Timeout)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FailureInfo {
    pub(crate) reason: FailureReason,
    pub(crate) retryable: bool,
    pub(crate) detail: String,
    pub(crate) reset_at: Option<String>,
}

impl FailureInfo {
    pub(crate) fn to_value(&self, at: Value) -> Value {
        let mut out = json!({
            "reason": self.reason.as_str(),
            "retryable": self.retryable,
            "detail": self.detail,
            "at": at,
        });
        if let Some(ref reset) = self.reset_at {
            out["resetAt"] = json!(reset);
        }
        out
    }
}

pub(crate) fn classify_failure(
    outcome: &Outcome,
    interruption: Option<&TurnInterruption>,
    continue_at: Option<&str>,
) -> Option<FailureInfo> {
    if let Some(intr) = interruption {
        let reason = match intr.kind {
            InterruptionKind::PolicyDenied => FailureReason::PermissionDenied,
            InterruptionKind::ToolFailed => FailureReason::ToolFailed,
        };
        return Some(FailureInfo {
            reason,
            retryable: reason.retryable(),
            detail: truncate_chars(&intr.message, 240),
            reset_at: None,
        });
    }
    match outcome {
        Outcome::Completed => None,
        Outcome::Canceled => Some(FailureInfo {
            reason: FailureReason::Canceled,
            retryable: false,
            detail: "Turn was canceled".to_owned(),
            reset_at: None,
        }),
        Outcome::Failed { kind, message } => {
            let low = message.to_ascii_lowercase();
            let (reason, reset_at) = match kind {
                FailureKind::UsageLimit { lifts } => {
                    let reset = continue_at.map(str::to_owned).or_else(|| {
                        chrono::DateTime::from_timestamp(*lifts, 0).map(|dt| dt.to_rfc3339())
                    });
                    (FailureReason::UsageLimit, reset)
                }
                FailureKind::RateLimited => {
                    (FailureReason::UsageLimit, continue_at.map(str::to_owned))
                }
                FailureKind::Auth => (FailureReason::PermissionDenied, None),
                FailureKind::TransientNetwork => (FailureReason::ProviderError, None),
                FailureKind::Fatal => {
                    if low.contains("timed out") {
                        (FailureReason::Timeout, None)
                    } else if low.contains("context length")
                        || low.contains("context window")
                        || low.contains("context_length_exceeded")
                        || low.contains("too many tokens")
                        || low.contains("prompt is too long")
                    {
                        (FailureReason::ContextOverflow, None)
                    } else if low.contains("rate limit")
                        || low.contains("usage limit")
                        || low.contains("quota")
                    {
                        (FailureReason::UsageLimit, continue_at.map(str::to_owned))
                    } else if low.contains("permission") || low.contains("denied") {
                        (FailureReason::PermissionDenied, None)
                    } else if !low.is_empty() {
                        (FailureReason::ProviderError, None)
                    } else {
                        (FailureReason::Unknown, None)
                    }
                }
            };
            Some(FailureInfo {
                reason,
                retryable: reason.retryable(),
                detail: truncate_chars(message, 240),
                reset_at,
            })
        }
    }
}

pub(crate) fn provider_supports_steer(family: &str) -> bool {
    crate::provider::supports_steer(family)
}

pub(crate) fn create_operation(
    state: &mut State,
    operation_id: Option<String>,
    kind: OperationKind,
    caller_agent_id: &str,
    target_agent_id: &str,
    target_message_id: Option<&str>,
    delivery: DeliveryKind,
    delivery_mode: Option<DeliveryMode>,
    notify_parent: bool,
    wake_group_id: Option<&str>,
) -> String {
    let op_id = operation_id
        .map(|s| s.trim().to_owned())
        .filter(|s| is_safe_id(s))
        .unwrap_or_else(id);
    let ts = now();
    let phase = if delivery == DeliveryKind::Queued {
        OperationPhase::Queued
    } else {
        OperationPhase::Running
    };
    let mut record = json!({
        "id": op_id,
        "kind": kind.as_str(),
        "callerAgentId": caller_agent_id,
        "targetAgentId": target_agent_id,
        "delivery": delivery.as_str(),
        "notifyParent": notify_parent,
        "phase": phase.as_str(),
        "consumedByRead": false,
        "createdAt": ts,
        "updatedAt": ts,
    });
    if let Some(mid) = target_message_id.filter(|s| !s.is_empty()) {
        record["targetMessageId"] = json!(mid);
        record["dispatchedAt"] = ts;
    }
    if let Some(dm) = delivery_mode {
        record["deliveryMode"] = json!(dm.as_str());
    }
    if let Some(group) = wake_group_id.filter(|s| !s.is_empty()) {
        record["wakeGroupId"] = json!(group);
    }
    state.operations.insert(op_id.clone(), record);
    if kind == OperationKind::Followup && delivery != DeliveryKind::Queued {
        sync_followup_delivery(state, &op_id);
    }
    prune_operations(state);
    op_id
}

fn sync_followup_delivery(state: &mut State, op_id: &str) {
    if let Some(op) = state.operations.get(op_id)
        && let Some(worker_id) = op["targetAgentId"].as_str()
        && let Some(notify) = op["notifyParent"].as_bool()
        && let Some(worker) = state.agents.get_mut(worker_id)
        && worker["lineage"].is_object()
    {
        worker["lineage"]["notifyParent"] = json!(notify);
    }
}

pub(crate) fn mark_dispatched(
    state: &mut State,
    op_id: &str,
    target_message_id: &str,
    delivery: DeliveryKind,
) {
    if let Some(op) = state.operations.get_mut(op_id) {
        let ts = now();
        op["phase"] = json!(OperationPhase::Running.as_str());
        op["targetMessageId"] = json!(target_message_id);
        op["delivery"] = json!(delivery.as_str());
        op["dispatchedAt"] = ts.clone();
        op["updatedAt"] = ts;
        if op["kind"] == OperationKind::Followup.as_str() {
            sync_followup_delivery(state, op_id);
        }
    }
}

pub(crate) fn advance_target_message(state: &mut State, target_agent_id: &str, message_id: &str) {
    if let Some(op_id) = active_operation_for_target(state, target_agent_id)
        && let Some(op) = state.operations.get_mut(&op_id)
    {
        op["targetMessageId"] = json!(message_id);
        op["updatedAt"] = now();
    }
}

pub(crate) fn mark_waiting_human(state: &mut State, target_agent_id: &str) {
    if let Some(op_id) = active_operation_for_target(state, target_agent_id)
        && let Some(op) = state.operations.get_mut(&op_id)
        && op["phase"] == OperationPhase::Running.as_str()
    {
        op["phase"] = json!(OperationPhase::WaitingHuman.as_str());
        op["updatedAt"] = now();
    }
}

pub(crate) fn mark_resumed_running(state: &mut State, target_agent_id: &str) {
    if let Some(op_id) = active_operation_for_target(state, target_agent_id)
        && let Some(op) = state.operations.get_mut(&op_id)
        && op["phase"] == OperationPhase::WaitingHuman.as_str()
    {
        op["phase"] = json!(OperationPhase::Running.as_str());
        op["updatedAt"] = now();
    }
}

pub(crate) fn mark_settling(state: &mut State, op_id: &str) {
    if let Some(op) = state.operations.get_mut(op_id) {
        op["phase"] = json!(OperationPhase::Settling.as_str());
        op["updatedAt"] = now();
    }
}

pub(crate) fn finish_operation(
    state: &mut State,
    op_id: &str,
    phase: OperationPhase,
    failure: Option<&FailureInfo>,
    reply_preview: &str,
    reply_total_chars: usize,
    reply_truncated: bool,
    tool_summary: Option<Value>,
    diff_stat: Option<Value>,
    artifacts: Option<Value>,
) {
    if let Some(op) = state.operations.get_mut(op_id) {
        let ts = now();
        op["phase"] = json!(phase.as_str());
        op["completedAt"] = ts.clone();
        op["updatedAt"] = ts.clone();
        op["replyPreview"] = json!(reply_preview);
        op["replyTotalChars"] = json!(reply_total_chars);
        op["replyTruncated"] = json!(reply_truncated);
        if let Some(fail) = failure {
            op["failure"] = fail.to_value(ts);
            op["error"] = json!(fail.detail);
        } else if let Some(obj) = op.as_object_mut() {
            obj.remove("failure");
            obj.remove("error");
        }
        if let Some(summary) = tool_summary {
            op["toolSummary"] = summary;
        }
        if let Some(diff) = diff_stat {
            op["diffStat"] = diff;
        }
        if let Some(arts) = artifacts {
            op["artifacts"] = arts;
        }
    }
    prune_operations(state);
}

pub(crate) fn mark_consumed_by_read(
    state: &mut State,
    caller_id: &str,
    target_id: &str,
    op_id: Option<&str>,
) {
    for (id, op) in state.operations.iter_mut() {
        let matches_id = op_id.is_none_or(|wanted| wanted == id.as_str());
        if matches_id
            && op["callerAgentId"].as_str() == Some(caller_id)
            && op["targetAgentId"].as_str() == Some(target_id)
            && OperationPhase::parse(op["phase"].as_str()).is_some_and(OperationPhase::is_terminal)
        {
            op["consumedByRead"] = json!(true);
        }
    }
}

pub(crate) fn active_operation_for_target(state: &State, target_agent_id: &str) -> Option<String> {
    state
        .operations
        .values()
        .filter(|op| {
            op["targetAgentId"].as_str() == Some(target_agent_id)
                && matches!(
                    OperationPhase::parse(op["phase"].as_str()),
                    Some(
                        OperationPhase::Running
                            | OperationPhase::WaitingHuman
                            | OperationPhase::Settling
                    )
                )
        })
        .max_by(|a, b| {
            a["dispatchedAt"]
                .as_str()
                .or(a["createdAt"].as_str())
                .cmp(&b["dispatchedAt"].as_str().or(b["createdAt"].as_str()))
        })
        .and_then(|op| op["id"].as_str().map(str::to_owned))
}

pub(crate) fn latest_operation_for_target<'a>(
    state: &'a State,
    target_agent_id: &str,
) -> Option<&'a Value> {
    state
        .operations
        .values()
        .filter(|op| op["targetAgentId"].as_str() == Some(target_agent_id))
        .max_by(|a, b| {
            a["updatedAt"]
                .as_str()
                .or(a["createdAt"].as_str())
                .cmp(&b["updatedAt"].as_str().or(b["createdAt"].as_str()))
        })
}

pub(crate) fn cancel_queued_operations_for_target(state: &mut State, target_agent_id: &str) {
    cancel_queue(state, target_agent_id, false);
}

pub(super) fn abort_queued_followups(state: &mut State, target_agent_id: &str) {
    cancel_queue(state, target_agent_id, true);
}

fn cancel_queue(state: &mut State, target_agent_id: &str, report: bool) {
    let queued = state.worker_queues.remove(target_agent_id);
    if let Some(items) = queued {
        let ts = now();
        for item in items {
            if let Some(op_id) = item["operationId"].as_str()
                && let Some(op) = state.operations.get_mut(op_id)
                && !OperationPhase::parse(op["phase"].as_str())
                    .is_some_and(OperationPhase::is_terminal)
            {
                op["phase"] = json!(OperationPhase::Canceled.as_str());
                op["completedAt"] = ts.clone();
                op["updatedAt"] = ts.clone();
                op["failure"] = FailureInfo {
                    reason: FailureReason::Canceled,
                    retryable: false,
                    detail: "Canceled while queued".to_owned(),
                    reset_at: None,
                }
                .to_value(ts.clone());
                if report {
                    inbox::report_undispatched(state, target_agent_id, op_id);
                }
            }
        }
    }
}

pub(crate) fn fail_active_operations_on_restart(state: &mut State) {
    let ts = now();
    let restart_fail = FailureInfo {
        reason: FailureReason::ProviderError,
        retryable: true,
        detail: "The Aries service restarted while this operation was active".to_owned(),
        reset_at: None,
    };
    for op in state.operations.values_mut() {
        let active = matches!(
            OperationPhase::parse(op["phase"].as_str()),
            Some(
                OperationPhase::Queued
                    | OperationPhase::Running
                    | OperationPhase::WaitingHuman
                    | OperationPhase::Settling
            )
        );
        if active {
            op["phase"] = json!(OperationPhase::Failed.as_str());
            op["completedAt"] = ts.clone();
            op["updatedAt"] = ts.clone();
            op["failure"] = restart_fail.to_value(ts.clone());
            op["error"] = json!(restart_fail.detail);
        }
    }
    for (worker_id, queue) in std::mem::take(&mut state.worker_queues) {
        for item in queue {
            if let Some(op_id) = item["operationId"].as_str() {
                inbox::report_undispatched(state, &worker_id, op_id);
            }
        }
    }
}

pub(crate) fn prune_operations(state: &mut State) {
    if state.operations.len() <= MAX_OPERATIONS {
        return;
    }
    let mut terminal: Vec<(String, String)> = state
        .operations
        .iter()
        .filter(|(_, op)| {
            OperationPhase::parse(op["phase"].as_str()).is_some_and(OperationPhase::is_terminal)
        })
        .map(|(id, op)| {
            let stamp = op["updatedAt"]
                .as_str()
                .or(op["createdAt"].as_str())
                .unwrap_or_default()
                .to_owned();
            (stamp, id.clone())
        })
        .collect();
    terminal.sort();
    let excess = state.operations.len().saturating_sub(MAX_OPERATIONS);
    for (_, old_id) in terminal.into_iter().take(excess) {
        state.operations.remove(&old_id);
    }
}

pub(crate) fn delegate_next_hint(notify_parent: bool, wake_group: Option<&str>) -> String {
    if !notify_parent {
        return "Worker started independently (notifyParent=false). No automatic delivery. Use orch_read with the workerId if the user later asks for the result.".to_owned();
    }
    match wake_group.filter(|g| !g.is_empty()) {
        Some(group) => format!(
            "Worker started asynchronously in group '{group}'. Start any remaining parallel workers now, then end your turn; coalesced results arrive automatically. Do not poll or sleep."
        ),
        None => "Worker started asynchronously. End your turn now (or start other independent workers first); results will be delivered automatically when done. Do not poll status/read or sleep.".to_owned(),
    }
}

pub(crate) fn send_next_hint(
    delivery: DeliveryKind,
    notify_parent: bool,
    queued_position: Option<usize>,
) -> String {
    if !notify_parent {
        return "Message sent independently (notifyParent=false). No automatic delivery. Use orch_read with the workerId if the user later asks for the result."
            .to_owned();
    }
    match delivery {
        DeliveryKind::Queued => {
            let pos = queued_position.unwrap_or(1);
            format!(
                "Queued behind the worker's active turn (position {pos}). It will run automatically after the current turn ends and deliver results back. End your turn; do not poll."
            )
        }
        DeliveryKind::Steered => {
            "Steered into the worker's active turn. End your turn now; the updated result will be delivered automatically when the turn finishes.".to_owned()
        }
        DeliveryKind::Reopened => {
            "Reopened worker workspace and started follow-up turn. End your turn now; results arrive automatically when done.".to_owned()
        }
        DeliveryKind::Dispatched => {
            "Follow-up started asynchronously. End your turn now; results will be delivered automatically when done. Do not poll.".to_owned()
        }
    }
}

pub(super) fn publish_followup(host: &mut Host, worker_id: &str) {
    host.update_agents(&tree::ancestors_to_root(&host.state, worker_id));
}

pub(super) fn running_worker_hint(state: &State, worker: &Value) -> String {
    if tree::is_notifying_worker(worker) {
        "Still working asynchronously. End your turn for automatic delivery. Do not poll."
            .to_owned()
    } else if tree::has_notifying_task(state, worker["id"].as_str().unwrap_or_default(), worker) {
        "This turn runs independently. A queued follow-up will return its result automatically. Do not poll.".to_owned()
    } else {
        "Running independently. No automatic delivery. Use read with the worker ID if the result is needed later.".to_owned()
    }
}

fn worker_status_next_hint(
    state: &State,
    worker: &Value,
    phase: &str,
    waiting_tools: &[String],
    has_unapplied_changes: bool,
    unread_completed: bool,
    last_failure: Option<&Value>,
) -> String {
    let worker_id = worker["id"].as_str().unwrap_or_default();
    if !waiting_tools.is_empty() {
        return format!(
            "Blocked waiting on user approval for {}. Tell the user what needs approval or wait until they respond.",
            waiting_tools.join(", ")
        );
    }
    if matches!(worker["status"].as_str(), Some("running" | "initializing")) || phase == "settling"
    {
        return running_worker_hint(state, worker);
    }
    if unread_completed {
        return format!(
            "Completed result is waiting in your inbox. Call read on '{worker_id}' now or end your turn to receive it."
        );
    }
    if let Some(fail) = last_failure {
        let reason = fail["reason"].as_str().unwrap_or("unknown");
        let retryable = fail["retryable"] == true;
        if reason == "usage_limit" {
            return "Hit provider usage limit; delegate to another provider or wait for quota reset."
                .to_owned();
        }
        if retryable {
            return format!(
                "Stopped with retryable failure ({reason}). Follow up with send on '{worker_id}' or delegate to another provider."
            );
        }
        return format!(
            "Stopped ({reason}). Inspect with read on '{worker_id}' before retrying or reporting to the user."
        );
    }
    if has_unapplied_changes {
        return format!(
            "Finished with unapplied changes. Inspect via diff/artifacts and integrate with apply on '{worker_id}' if verified."
        );
    }
    format!(
        "Idle ({phase}). Use read on '{worker_id}' for details or send to continue in the same worker."
    )
}

pub(crate) fn slice_chars(
    text: &str,
    offset: usize,
    max_chars: usize,
) -> (String, usize, bool, Option<usize>) {
    let total = text.chars().count();
    if offset >= total {
        return (String::new(), total, false, None);
    }
    let taken: String = text.chars().skip(offset).take(max_chars).collect();
    let end = offset + taken.chars().count();
    let truncated = end < total;
    let next_offset = truncated.then_some(end);
    (taken, total, truncated, next_offset)
}

pub(crate) fn worker_status_projection(
    state: &State,
    caller_id: Option<&str>,
    worker: &Value,
    activity: Option<Value>,
    silent_secs: Option<u64>,
) -> Value {
    let worker_id = worker["id"].as_str().unwrap_or_default();
    let status = worker["status"].as_str().unwrap_or("idle");
    let exec_phase = worker
        .pointer("/execution/phase")
        .and_then(Value::as_str)
        .unwrap_or(status);
    let settling = worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true);
    let waiting_tools: Vec<String> = worker["pendingPermissions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|p| {
            p["name"]
                .as_str()
                .or_else(|| p["tool"].as_str())
                .unwrap_or("approval")
                .to_owned()
        })
        .collect();
    let phase = if !waiting_tools.is_empty() {
        "waiting_human"
    } else if settling {
        "settling"
    } else {
        exec_phase
    };
    let latest_op = latest_operation_for_target(state, worker_id);
    let op_id = latest_op.and_then(|op| op["id"].as_str());
    let last_failure = latest_op
        .and_then(|op| op.get("failure"))
        .filter(|v| v.is_object())
        .cloned();
    let queued_followups = state.worker_queues.get(worker_id).map_or(0, Vec::len);
    let unread_completed = caller_id.is_some_and(|cid| {
        state.inbox.get(cid).is_some_and(|q| {
            q.iter()
                .any(|item| item["workerId"].as_str() == Some(worker_id))
        })
    });
    let diff_stat = worker
        .pointer("/lineage/diffStat")
        .filter(|v| v.is_object())
        .cloned();
    let has_diff = diff_stat.as_ref().is_some_and(|d| {
        d["files"].as_array().is_some_and(|f| !f.is_empty())
            || d["additions"].as_u64().unwrap_or(0) > 0
            || d["deletions"].as_u64().unwrap_or(0) > 0
    });
    let artifact_count = worker
        .pointer("/lineage/artifacts")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let applied = worker
        .pointer("/lineage/appliedAt")
        .is_some_and(|v| !v.is_null())
        || worker
            .pointer("/lineage/settledAt")
            .is_some_and(|v| !v.is_null())
        || worker
            .pointer("/lineage/worktreeRemoved")
            .and_then(Value::as_bool)
            == Some(true);
    let has_unapplied_changes = !applied && (has_diff || artifact_count > 0);
    let next = worker_status_next_hint(
        state,
        worker,
        phase,
        &waiting_tools,
        has_unapplied_changes,
        unread_completed,
        last_failure.as_ref(),
    );

    let mut out = json!({
        "workerId": worker_id,
        "label": worker.pointer("/lineage/label").and_then(Value::as_str).unwrap_or_else(|| worker["title"].as_str().unwrap_or(worker_id)),
        "provider": worker["provider"],
        "model": worker["model"],
        "role": worker.pointer("/lineage/role").and_then(Value::as_str).unwrap_or("worker"),
        "isolation": worker.pointer("/lineage/isolation").and_then(Value::as_str).unwrap_or("shared-readonly"),
        "status": status,
        "phase": phase,
        "notifyParent": worker.pointer("/lineage/notifyParent").and_then(Value::as_bool).unwrap_or(false),
        "unreadCompleted": unread_completed,
        "next": next,
    });
    if let Some(peer) = crate::peers::of(worker) {
        out["agentHost"] = json!({"id": peer.id, "name": peer.name});
    }
    if let Some(id) = op_id {
        out["operationId"] = json!(id);
    }
    if queued_followups > 0 {
        out["queuedFollowups"] = json!(queued_followups);
    }
    if !waiting_tools.is_empty() {
        out["waitingOnHuman"] = json!({
            "count": waiting_tools.len(),
            "tools": waiting_tools,
        });
    }
    if let Some(mut act) = activity {
        if let Some(secs) = silent_secs {
            act["silentSecs"] = json!(secs);
        }
        out["activity"] = act;
    } else if let Some(secs) = silent_secs {
        out["activity"] = json!({"silentSecs": secs});
    }
    if let Some(fail) = last_failure {
        out["lastFailure"] = fail;
    }
    if let Some(diff) = diff_stat {
        out["diffStat"] = diff;
    }
    if artifact_count > 0 {
        out["artifactCount"] = json!(artifact_count);
    }
    if let Some(reason) = worker
        .pointer("/lineage/settledReason")
        .and_then(Value::as_str)
    {
        out["settledReason"] = json!(reason);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_classification_normalizes_causes_and_retryability() {
        let ul = classify_failure(
            &Outcome::failed_with(
                FailureKind::UsageLimit {
                    lifts: 1_700_000_000,
                },
                "Rate limit reached",
            ),
            None,
            Some("2026-12-26T10:00:00Z"),
        )
        .unwrap();
        assert_eq!(ul.reason, FailureReason::UsageLimit);
        assert!(ul.retryable);
        assert_eq!(ul.reset_at.as_deref(), Some("2026-12-26T10:00:00Z"));

        let to = classify_failure(
            &Outcome::failed_with(
                FailureKind::Fatal,
                "Worker timed out after 30s of inactivity",
            ),
            None,
            None,
        )
        .unwrap();
        assert_eq!(to.reason, FailureReason::Timeout);
        assert!(to.retryable);

        let ctx = classify_failure(
            &Outcome::failed_with(FailureKind::Fatal, "context_length_exceeded: max tokens"),
            None,
            None,
        )
        .unwrap();
        assert_eq!(ctx.reason, FailureReason::ContextOverflow);
        assert!(!ctx.retryable);

        let denied = classify_failure(
            &Outcome::Completed,
            Some(&TurnInterruption {
                message: "policy denied shell".into(),
                kind: InterruptionKind::PolicyDenied,
            }),
            None,
        )
        .unwrap();
        assert_eq!(denied.reason, FailureReason::PermissionDenied);
        assert!(!denied.retryable);
    }

    #[test]
    fn operation_lifecycle_transitions_and_pruning_stay_bounded() {
        let mut state = State::default();
        let op_id = create_operation(
            &mut state,
            None,
            OperationKind::Delegate,
            "parent",
            "worker-1",
            Some("m1"),
            DeliveryKind::Dispatched,
            None,
            true,
            Some("g1"),
        );
        assert_eq!(
            active_operation_for_target(&state, "worker-1"),
            Some(op_id.clone())
        );

        mark_waiting_human(&mut state, "worker-1");
        assert_eq!(state.operations[&op_id]["phase"], "waiting_human");

        mark_resumed_running(&mut state, "worker-1");
        assert_eq!(state.operations[&op_id]["phase"], "running");

        finish_operation(
            &mut state,
            &op_id,
            OperationPhase::Completed,
            None,
            "done",
            4,
            false,
            Some(json!({"totalCalls": 2, "failedCalls": 0})),
            None,
            None,
        );
        assert_eq!(active_operation_for_target(&state, "worker-1"), None);
        assert_eq!(state.operations[&op_id]["phase"], "completed");
        assert_eq!(state.operations[&op_id]["toolSummary"]["totalCalls"], 2);
    }

    #[test]
    fn slice_chars_pages_unicode_cleanly() {
        let text = "你好世界abcdef";
        let (first, total, trunc, next) = slice_chars(text, 0, 4);
        assert_eq!(first, "你好世界");
        assert_eq!(total, 10);
        assert!(trunc);
        assert_eq!(next, Some(4));

        let (rest, total2, trunc2, next2) = slice_chars(text, 4, 10);
        assert_eq!(rest, "abcdef");
        assert_eq!(total2, 10);
        assert!(!trunc2);
        assert_eq!(next2, None);
    }
}
