//! The provider-neutral execution contract for a supervised agent.
//!
//! `lineage` remains the compatibility envelope used by older clients and by
//! worktree bookkeeping.  This module owns the small state machine that gives
//! task intent, execution profile, lifecycle phase, and bounded recovery one
//! meaning across providers.  The rest of orchestration should update this
//! contract through the helpers below instead of inferring state from several
//! unrelated strings.

use crate::{
    provider::Outcome,
    timeline::{InterruptionKind, TurnInterruption},
};
use serde_json::{Value, json};

pub(crate) const SCHEMA_VERSION: u64 = 1;
const DEFAULT_RECOVERY_LIMIT: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TaskIntent {
    Conversation,
    Review,
    Consult,
    Research,
    Implement,
    Handoff,
}

impl TaskIntent {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Conversation => "conversation",
            Self::Review => "review",
            Self::Consult => "consult",
            Self::Research => "research",
            Self::Implement => "implement",
            Self::Handoff => "handoff",
        }
    }

    fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("conversation") => Some(Self::Conversation),
            Some("review") => Some(Self::Review),
            Some("consult") => Some(Self::Consult),
            Some("research") => Some(Self::Research),
            Some("implement") => Some(Self::Implement),
            Some("handoff") => Some(Self::Handoff),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExecutionProfile {
    Interactive,
    ReadOnly,
    IsolatedWrite,
    SharedWrite,
}

impl ExecutionProfile {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Interactive => "interactive",
            Self::ReadOnly => "read_only",
            Self::IsolatedWrite => "isolated_write",
            Self::SharedWrite => "shared_write",
        }
    }

    fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("interactive") => Some(Self::Interactive),
            Some("read_only") => Some(Self::ReadOnly),
            Some("isolated_write") => Some(Self::IsolatedWrite),
            Some("shared_write") => Some(Self::SharedWrite),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExecutionPhase {
    Idle,
    Planned,
    Starting,
    Running,
    Waiting,
    Recovering,
    Completed,
    Interrupted,
    Failed,
    Canceled,
}

impl ExecutionPhase {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Planned => "planned",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Recovering => "recovering",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
            Self::Canceled => "canceled",
        }
    }

    fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("idle") => Some(Self::Idle),
            Some("planned") => Some(Self::Planned),
            Some("starting") => Some(Self::Starting),
            Some("running") => Some(Self::Running),
            Some("waiting") => Some(Self::Waiting),
            Some("recovering") => Some(Self::Recovering),
            Some("completed") => Some(Self::Completed),
            Some("interrupted") => Some(Self::Interrupted),
            Some("failed") => Some(Self::Failed),
            Some("canceled") => Some(Self::Canceled),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExecutionReason {
    PolicyDenied,
    ToolFailed,
    ProviderFailed,
    Canceled,
    Completed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Ownership {
    Agent,
    User,
}

impl Ownership {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::User => "user",
        }
    }

    fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("agent") => Some(Self::Agent),
            Some("user") => Some(Self::User),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ReturnRoute {
    pub(crate) to: String,
    pub(crate) message_id: String,
    pub(crate) deferred: bool,
}

impl ExecutionReason {
    const fn as_str(self) -> &'static str {
        match self {
            Self::PolicyDenied => "policy_denied",
            Self::ToolFailed => "tool_failed",
            Self::ProviderFailed => "provider_failed",
            Self::Canceled => "canceled",
            Self::Completed => "completed",
        }
    }

    fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("policy_denied") => Some(Self::PolicyDenied),
            Some("tool_failed") => Some(Self::ToolFailed),
            Some("provider_failed") => Some(Self::ProviderFailed),
            Some("canceled") => Some(Self::Canceled),
            Some("completed") => Some(Self::Completed),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ExecutionState {
    pub(crate) intent: TaskIntent,
    pub(crate) profile: ExecutionProfile,
    pub(crate) phase: ExecutionPhase,
    pub(crate) attempt: u32,
    pub(crate) recovery_attempts: u32,
    pub(crate) recovery_limit: u32,
    pub(crate) reason: Option<ExecutionReason>,
    pub(crate) detail: Option<String>,
    pub(crate) owner: Ownership,
    pub(crate) ownership_reason: Option<String>,
    pub(crate) return_route: Option<ReturnRoute>,
}

impl ExecutionState {
    pub(crate) fn for_role(
        role: Option<&str>,
        isolation: Option<&str>,
        status: Option<&str>,
    ) -> Self {
        let intent = match role {
            Some("reviewer") => TaskIntent::Review,
            Some("side") => TaskIntent::Consult,
            Some("handoff") => TaskIntent::Handoff,
            Some("worker") if matches!(isolation, Some("shared-readonly" | "readonly")) => {
                TaskIntent::Research
            }
            Some("worker") => TaskIntent::Implement,
            _ => TaskIntent::Conversation,
        };
        let profile = match isolation {
            Some("shared-readonly" | "readonly") => ExecutionProfile::ReadOnly,
            Some("worktree" | "isolated-dir") => ExecutionProfile::IsolatedWrite,
            Some("shared" | "shared-rw") => ExecutionProfile::SharedWrite,
            _ => ExecutionProfile::Interactive,
        };
        let phase = match status {
            Some("running" | "initializing") => ExecutionPhase::Running,
            _ if role.is_some() => ExecutionPhase::Planned,
            _ => ExecutionPhase::Idle,
        };
        Self {
            intent,
            profile,
            phase,
            attempt: 0,
            recovery_attempts: 0,
            recovery_limit: if matches!(profile, ExecutionProfile::ReadOnly) {
                DEFAULT_RECOVERY_LIMIT
            } else {
                0
            },
            reason: None,
            detail: None,
            owner: if role.is_some() {
                Ownership::Agent
            } else {
                Ownership::User
            },
            ownership_reason: None,
            return_route: None,
        }
    }

    pub(crate) fn from_agent(agent: &Value) -> Self {
        let lineage = agent.get("lineage");
        let stored = agent.get("execution");
        let mut state = Self::for_role(
            lineage.and_then(|v| v["role"].as_str()),
            lineage.and_then(|v| v["isolation"].as_str()),
            agent["status"].as_str(),
        );
        if let Some(v) = stored.filter(|value| value.is_object()) {
            state.intent = TaskIntent::parse(v["intent"].as_str()).unwrap_or(state.intent);
            state.profile = ExecutionProfile::parse(v["profile"].as_str()).unwrap_or(state.profile);
            state.phase = ExecutionPhase::parse(v["phase"].as_str()).unwrap_or(state.phase);
            state.attempt = v["attempt"].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32;
            state.recovery_attempts = v["recoveryAttempts"]
                .as_u64()
                .unwrap_or(0)
                .min(u32::MAX as u64) as u32;
            state.recovery_limit = v["recoveryLimit"]
                .as_u64()
                .unwrap_or(state.recovery_limit as u64)
                .min(u32::MAX as u64) as u32;
            state.reason = ExecutionReason::parse(v["reason"].as_str());
            state.detail = v["detail"].as_str().map(str::to_owned);
            state.owner = Ownership::parse(v["owner"].as_str())
                .or_else(|| lineage.and_then(|value| Ownership::parse(value["managedBy"].as_str())))
                .unwrap_or(state.owner);
            state.ownership_reason = v["ownershipReason"].as_str().map(str::to_owned);
            state.return_route = v["returnRoute"].as_object().and_then(|route| {
                Some(ReturnRoute {
                    to: route.get("to")?.as_str()?.to_owned(),
                    message_id: route.get("messageId")?.as_str()?.to_owned(),
                    deferred: route
                        .get("deferred")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                })
            });
            if state.return_route.is_none() {
                state.return_route = agent["peerReturn"].as_object().and_then(|route| {
                    Some(ReturnRoute {
                        to: route.get("to")?.as_str()?.to_owned(),
                        message_id: route.get("messageId")?.as_str()?.to_owned(),
                        deferred: false,
                    })
                });
            }
            return state;
        }
        state.owner = lineage
            .and_then(|v| Ownership::parse(v["managedBy"].as_str()))
            .unwrap_or(state.owner);
        state.return_route = agent["peerReturn"].as_object().and_then(|route| {
            Some(ReturnRoute {
                to: route.get("to")?.as_str()?.to_owned(),
                message_id: route.get("messageId")?.as_str()?.to_owned(),
                deferred: false,
            })
        });
        if let Some(outcome) = lineage.and_then(|v| v["outcome"].as_str()) {
            state.phase = match outcome {
                "completed" => ExecutionPhase::Completed,
                "interrupted" => ExecutionPhase::Interrupted,
                "failed" => ExecutionPhase::Failed,
                "canceled" => ExecutionPhase::Canceled,
                _ => state.phase,
            };
            state.reason = match outcome {
                "completed" => Some(ExecutionReason::Completed),
                "interrupted" => Some(ExecutionReason::PolicyDenied),
                "failed" => Some(ExecutionReason::ProviderFailed),
                "canceled" => Some(ExecutionReason::Canceled),
                _ => None,
            };
            state.detail = lineage
                .and_then(|v| v["interruptedReason"].as_str())
                .map(str::to_owned);
        }
        state
    }

    fn to_value(&self) -> Value {
        json!({
            "version": SCHEMA_VERSION,
            "intent": self.intent.as_str(),
            "profile": self.profile.as_str(),
            "phase": self.phase.as_str(),
            "attempt": self.attempt,
            "recoveryAttempts": self.recovery_attempts,
            "recoveryLimit": self.recovery_limit,
            "reason": self.reason.map(ExecutionReason::as_str),
            "detail": self.detail,
            "owner": self.owner.as_str(),
            "ownershipReason": self.ownership_reason,
            "returnRoute": self.return_route.as_ref().map(|route| json!({
                "to": route.to,
                "messageId": route.message_id,
                "deferred": route.deferred,
            })),
        })
    }

    fn begin(&mut self) {
        self.phase = ExecutionPhase::Running;
        self.attempt = self.attempt.saturating_add(1);
        self.reason = None;
        self.detail = None;
    }

    fn finish(&mut self, outcome: &Outcome, interruption: Option<&TurnInterruption>) {
        if let Some(interruption) = interruption {
            self.phase = ExecutionPhase::Interrupted;
            self.reason = Some(match interruption.kind {
                InterruptionKind::PolicyDenied => ExecutionReason::PolicyDenied,
                InterruptionKind::ToolFailed => ExecutionReason::ToolFailed,
            });
            self.detail = Some(interruption.message.clone());
            return;
        }
        match outcome {
            Outcome::Completed => {
                self.phase = ExecutionPhase::Completed;
                self.reason = Some(ExecutionReason::Completed);
            }
            Outcome::Canceled => {
                self.phase = ExecutionPhase::Canceled;
                self.reason = Some(ExecutionReason::Canceled);
            }
            Outcome::Failed { .. } => {
                self.phase = ExecutionPhase::Failed;
                self.reason = Some(ExecutionReason::ProviderFailed);
            }
        }
        self.detail = outcome.failure_message().map(str::to_owned);
    }

    fn can_recover(&self, kind: InterruptionKind) -> bool {
        matches!(kind, InterruptionKind::PolicyDenied)
            && matches!(self.profile, ExecutionProfile::ReadOnly)
            && self.recovery_attempts < self.recovery_limit
    }

    fn mark_recovering(&mut self, interruption: &TurnInterruption) -> bool {
        if !self.can_recover(interruption.kind) {
            return false;
        }
        self.recovery_attempts = self.recovery_attempts.saturating_add(1);
        self.phase = ExecutionPhase::Recovering;
        self.reason = Some(ExecutionReason::PolicyDenied);
        self.detail = Some(interruption.message.clone());
        true
    }
}

/// Adds the contract to an agent record, preserving it when already present.
pub(crate) fn ensure(agent: &mut Value) {
    if !agent["execution"].is_object() {
        agent["execution"] = ExecutionState::from_agent(agent).to_value();
    }
}

/// Adds a compatibility projection to a cloned record sent to clients.
pub(crate) fn project(agent: &mut Value) {
    ensure(agent);
    if let Some(execution) = agent
        .as_object_mut()
        .and_then(|record| record.get_mut("execution"))
        .and_then(Value::as_object_mut)
    {
        execution.remove("returnRoute");
    }
}

pub(crate) fn worker_projection_with_index(
    agent: &Value,
    state: &crate::state::State,
    index: &super::AgentIndex<'_>,
) -> Option<Value> {
    let lineage = agent.get("lineage").filter(|value| value.is_object())?;
    if lineage["visibility"].as_str() != Some("supervised") {
        return None;
    }
    let parent_id = lineage["parentAgentId"].as_str().unwrap_or_default();
    let parent = state.agents.get(parent_id);
    let parent_stranded = parent.is_some_and(|parent| {
        parent["collaborationStopped"] == true
            || (parent["status"] == "error" && parent["continueAt"].is_null())
    });
    let user_mention_escalated = user_mention_escalated_with_index(agent, state, index);
    let parent_idle_settled = !matches!(agent["status"].as_str(), Some("running" | "initializing"))
        && lineage["settling"].as_bool() != Some(true)
        && parent.is_none_or(|parent| {
            !matches!(parent["status"].as_str(), Some("running" | "initializing"))
        })
        && state.inbox.get(parent_id).is_none_or(Vec::is_empty)
        && index.active_notifying_workers(state, parent_id) == 0;
    worker_projection_with_context(
        agent,
        parent_stranded,
        user_mention_escalated,
        parent_idle_settled,
    )
}

pub(crate) fn worker_projection(agent: &Value, state: &crate::state::State) -> Option<Value> {
    let index = super::AgentIndex::build(state);
    worker_projection_with_index(agent, state, &index)
}

pub(crate) fn user_mention_escalated_with_index(
    agent: &Value,
    state: &crate::state::State,
    index: &super::AgentIndex<'_>,
) -> bool {
    let Some(lineage) = agent.get("lineage").filter(|value| value.is_object()) else {
        return false;
    };
    let parent_id = lineage["parentAgentId"].as_str().unwrap_or_default();
    let parent = state.agents.get(parent_id);
    lineage["userMention"] == true
        && (lineage["managedBy"] == "agent"
            || ExecutionState::from_agent(agent).owner == Ownership::Agent)
        && parent.is_none_or(|parent| {
            parent["archivedAt"].is_string()
                || lineage["notifyParent"] != true
                || parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= 3
                || (!matches!(parent["status"].as_str(), Some("running" | "initializing"))
                    && state.inbox.get(parent_id).is_none_or(Vec::is_empty)
                    && !index.has_running_lineage_child(parent_id))
        })
}

pub(crate) fn worker_projection_with_context(
    agent: &Value,
    parent_stranded: bool,
    user_mention_escalated: bool,
    parent_idle_settled: bool,
) -> Option<Value> {
    let lineage = agent.get("lineage").filter(|value| value.is_object())?;
    if lineage["visibility"].as_str() != Some("supervised") {
        return None;
    }
    let execution = ExecutionState::from_agent(agent);
    let owner = if parent_stranded || user_mention_escalated {
        "user"
    } else {
        execution.owner.as_str()
    };
    let has_diff = lineage["diffStat"]["files"]
        .as_array()
        .is_some_and(|files| !files.is_empty())
        || lineage["diffStat"]["additions"].as_u64().unwrap_or(0) > 0
        || lineage["diffStat"]["deletions"].as_u64().unwrap_or(0) > 0;
    let has_artifacts = lineage["artifacts"]
        .as_array()
        .is_some_and(|artifacts| !artifacts.is_empty());
    let kind = if lineage["isolation"] == "worktree" && has_diff {
        "worktree"
    } else if lineage["isolation"] == "isolated-dir" && has_artifacts {
        "artifacts"
    } else {
        "none"
    };
    let settled_reason = lineage["settledReason"].as_str();
    let settled = lineage["appliedAt"].is_string()
        || lineage["settledAt"].is_string()
        || lineage["worktreeRemoved"] == true;
    let terminal = matches!(
        execution.phase,
        ExecutionPhase::Completed
            | ExecutionPhase::Interrupted
            | ExecutionPhase::Failed
            | ExecutionPhase::Canceled
    );
    let actionable = terminal
        && !settled
        && kind != "none"
        && (owner == "user" || parent_stranded || user_mention_escalated || parent_idle_settled);
    let interruption = execution.reason.and_then(|reason| {
        matches!(
            reason,
            ExecutionReason::PolicyDenied | ExecutionReason::ToolFailed
        )
        .then(|| {
            json!({
                "code": reason.as_str(),
                "message": execution.detail,
            })
        })
    });
    Some(json!({
        "phase": execution.phase.as_str(),
        "interruption": interruption,
        "deliverable": {
            "kind": kind,
            "owner": owner,
            "actionable": actionable,
            "settledReason": settled_reason,
        },
        "capabilities": {
            "canRetrySamePolicy": execution.phase == ExecutionPhase::Failed
                || (execution.phase == ExecutionPhase::Interrupted
                    && execution.reason != Some(ExecutionReason::PolicyDenied)),
            "canChangeModeLive": execution.profile != ExecutionProfile::ReadOnly,
        },
    }))
}

pub(crate) fn begin_turn(agent: &mut Value) {
    let mut state = ExecutionState::from_agent(agent);
    state.begin();
    agent["execution"] = state.to_value();
    if let Some(lineage) = agent["lineage"].as_object_mut() {
        lineage.remove("outcome");
        lineage.remove("interruptedReason");
        lineage.remove("appliedAt");
        lineage.remove("appliedPaths");
        lineage.remove("settledAt");
        lineage.remove("settledReason");
        lineage.remove("deferredParentNotification");
        lineage.remove("deferredReply");
    }
    agent["attentionReason"] = Value::Null;
}

pub(crate) fn mark_waiting(agent: &mut Value) {
    let mut state = ExecutionState::from_agent(agent);
    state.phase = ExecutionPhase::Waiting;
    agent["execution"] = state.to_value();
}

/// Reopens a stopped agent for a user-directed resume without leaving the
/// previous failed/interrupted phase visible to clients.
pub(crate) fn mark_resumed(agent: &mut Value) {
    let mut state = ExecutionState::from_agent(agent);
    state.phase = if agent
        .pointer("/lineage/role")
        .and_then(Value::as_str)
        .is_some()
    {
        ExecutionPhase::Planned
    } else {
        ExecutionPhase::Idle
    };
    state.reason = None;
    state.detail = None;
    agent["execution"] = state.to_value();
    if let Some(lineage) = agent["lineage"].as_object_mut() {
        lineage.remove("outcome");
        lineage.remove("interruptedReason");
    }
}

/// Marks an archived worker as terminal so its persisted execution contract
/// cannot continue advertising a running or waiting phase.
pub(crate) fn mark_archived(agent: &mut Value) {
    let mut state = ExecutionState::from_agent(agent);
    state.phase = ExecutionPhase::Canceled;
    state.reason = Some(ExecutionReason::Canceled);
    state.detail = Some("archived".to_owned());
    agent["execution"] = state.to_value();
    if let Some(lineage) = agent["lineage"].as_object_mut() {
        lineage.insert("outcome".into(), json!("canceled"));
        lineage.insert("interruptedReason".into(), Value::Null);
    }
}

pub(crate) fn finish_turn(
    agent: &mut Value,
    outcome: &Outcome,
    interruption: Option<&TurnInterruption>,
) -> ExecutionState {
    let mut state = ExecutionState::from_agent(agent);
    state.finish(outcome, interruption);
    agent["execution"] = state.to_value();
    if let Some(lineage) = agent["lineage"].as_object_mut() {
        let outcome_name = match state.phase {
            ExecutionPhase::Completed => "completed",
            ExecutionPhase::Interrupted => "interrupted",
            ExecutionPhase::Failed => "failed",
            ExecutionPhase::Canceled => "canceled",
            _ => return state,
        };
        lineage.insert("outcome".into(), json!(outcome_name));
        if let Some(detail) = state
            .detail
            .as_deref()
            .filter(|_| state.phase == ExecutionPhase::Interrupted)
        {
            lineage.insert("interruptedReason".into(), json!(detail));
            agent["attentionReason"] = json!("interrupted");
        } else {
            lineage.remove("interruptedReason");
        }
    }
    state
}

/// Records a bounded recovery transition before a continuation turn is sent.
pub(crate) fn begin_recovery(agent: &mut Value, interruption: &TurnInterruption) -> bool {
    let mut state = ExecutionState::from_agent(agent);
    if !state.mark_recovering(interruption) {
        return false;
    }
    agent["execution"] = state.to_value();
    true
}

pub(crate) fn promote_to_user(agent: &mut Value, reason: &str) {
    let mut state = ExecutionState::from_agent(agent);
    state.owner = Ownership::User;
    state.ownership_reason = Some(reason.to_owned());
    agent["execution"] = state.to_value();
    if let Some(lineage) = agent["lineage"].as_object_mut() {
        lineage.insert("managedBy".into(), json!("user"));
        lineage.insert("handoffReason".into(), json!(reason));
    }
}

pub(crate) fn return_route(agent: &Value) -> Option<ReturnRoute> {
    ExecutionState::from_agent(agent).return_route
}

pub(crate) fn set_return_route(agent: &mut Value, to: &str, message_id: &str) {
    let mut state = ExecutionState::from_agent(agent);
    state.return_route = Some(ReturnRoute {
        to: to.to_owned(),
        message_id: message_id.to_owned(),
        deferred: false,
    });
    agent["execution"] = state.to_value();
    if let Some(obj) = agent.as_object_mut() {
        obj.remove("peerReturn");
    }
}

pub(crate) fn mark_return_route_deferred(agent: &mut Value) {
    let mut state = ExecutionState::from_agent(agent);
    if let Some(ref mut route) = state.return_route {
        route.deferred = true;
        agent["execution"] = state.to_value();
    }
}

pub(crate) fn take_return_route(agent: &mut Value) -> Option<ReturnRoute> {
    let mut state = ExecutionState::from_agent(agent);
    let route = state.return_route.take();
    agent["execution"] = state.to_value();
    if let Some(obj) = agent.as_object_mut() {
        obj.remove("peerReturn");
    }
    route
}

pub(crate) fn mark_canceled_by_parent(agent: &mut Value) {
    if !agent["lineage"].is_object() {
        agent["lineage"] = json!({});
    }
    agent["lineage"]["canceledByParent"] = json!(true);
}

pub(crate) fn mark_deferred_parent(agent: &mut Value, reply: &str) {
    if !agent["lineage"].is_object() {
        agent["lineage"] = json!({});
    }
    agent["lineage"]["deferredParentNotification"] = json!(true);
    agent["lineage"]["deferredReply"] = json!(reply);
}

pub(crate) fn mark_cleaning(agent: &mut Value) {
    if !agent["lineage"].is_object() {
        agent["lineage"] = json!({});
    }
    agent["lineage"]["cleaning"] = json!(true);
}

pub(crate) fn mark_settling(agent: &mut Value) {
    if !agent["lineage"].is_object() {
        agent["lineage"] = json!({});
    }
    agent["lineage"]["settling"] = json!(true);
}

pub(crate) fn clear_settling(agent: &mut Value) {
    if let Some(lineage) = agent["lineage"].as_object_mut() {
        lineage.remove("settling");
    }
}

pub(crate) fn recovery_prompt(interruption: &TurnInterruption) -> String {
    format!(
        "[Aries execution recovery]\nThe previous turn stopped because the assigned read-only execution profile rejected a tool request: {}\nContinue the task using only permitted file read/search tools and the supplied context. Do not retry the rejected shell command or ask for elevated access. Reply with the concrete findings when done.",
        interruption.message
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn review() -> Value {
        json!({
            "status": "idle",
            "lineage": {
                "role": "reviewer",
                "isolation": "shared-readonly",
                "visibility": "supervised"
            }
        })
    }

    #[test]
    fn legacy_worker_is_projected_into_a_single_contract() {
        let state = ExecutionState::from_agent(&review());
        assert_eq!(state.intent, TaskIntent::Review);
        assert_eq!(state.profile, ExecutionProfile::ReadOnly);
        assert_eq!(state.phase, ExecutionPhase::Planned);
        assert_eq!(state.recovery_limit, 1);
    }

    #[test]
    fn recovery_is_bounded_and_only_read_only_review_work_recovers() {
        let mut agent = review();
        let interruption = TurnInterruption {
            message: "permission check failed".into(),
            kind: InterruptionKind::PolicyDenied,
        };
        assert!(begin_recovery(&mut agent, &interruption));
        assert_eq!(agent["execution"]["phase"], "recovering");
        assert!(!begin_recovery(&mut agent, &interruption));

        let mut worker = json!({
            "status": "idle",
            "lineage": {"role": "worker", "isolation": "worktree"}
        });
        assert!(!begin_recovery(&mut worker, &interruption));
    }

    #[test]
    fn completion_updates_compatibility_projection_and_contract_together() {
        let mut agent = review();
        agent["lineage"]["appliedAt"] = json!("old");
        agent["lineage"]["settledAt"] = json!("old");
        agent["lineage"]["deferredReply"] = json!("old");
        begin_turn(&mut agent);
        assert!(agent["lineage"]["appliedAt"].is_null());
        assert!(agent["lineage"]["settledAt"].is_null());
        assert!(agent["lineage"]["deferredReply"].is_null());
        let interruption = TurnInterruption {
            message: "permission check failed for shell".into(),
            kind: InterruptionKind::PolicyDenied,
        };
        finish_turn(&mut agent, &Outcome::Completed, Some(&interruption));
        assert_eq!(agent["execution"]["phase"], "interrupted");
        assert_eq!(agent["lineage"]["outcome"], "interrupted");
        assert_eq!(
            agent["lineage"]["interruptedReason"],
            "permission check failed for shell"
        );
    }

    #[test]
    fn worker_projection_is_the_single_owner_and_actionability_view() {
        let mut state = crate::state::State::default();
        state
            .agents
            .insert("parent".into(), json!({"id":"parent", "status":"running"}));
        let worker = json!({
            "id": "worker",
            "status": "idle",
            "lineage": {
                "parentAgentId": "parent",
                "visibility": "supervised",
                "role": "worker",
                "isolation": "worktree",
                "managedBy": "agent",
                "diffStat": {"files": ["src/lib.rs"], "additions": 2, "deletions": 0}
            },
            "execution": {
                "version": 1,
                "intent": "implement",
                "profile": "isolated_write",
                "phase": "completed",
                "attempt": 1,
                "recoveryAttempts": 0,
                "recoveryLimit": 0,
                "reason": "completed"
            }
        });
        let while_running = worker_projection(&worker, &state).expect("running parent projection");
        assert_eq!(while_running["deliverable"]["owner"], "agent");
        assert_eq!(while_running["deliverable"]["actionable"], false);

        state.agents.get_mut("parent").unwrap()["status"] = json!("idle");
        state
            .inbox
            .insert("parent".into(), vec![json!({"workerId": "worker"})]);
        let while_inbox = worker_projection(&worker, &state).expect("inbox pending projection");
        assert_eq!(while_inbox["deliverable"]["owner"], "agent");
        assert_eq!(while_inbox["deliverable"]["actionable"], false);

        state.inbox.remove("parent");
        state.agents.insert(
            "sibling".into(),
            json!({
                "id": "sibling",
                "status": "running",
                "archivedAt": Value::Null,
                "lineage": {
                    "parentAgentId": "parent",
                    "visibility": "supervised",
                    "notifyParent": true
                }
            }),
        );
        let while_waiting = worker_projection(&worker, &state).expect("waiting sibling projection");
        assert_eq!(while_waiting["deliverable"]["owner"], "agent");
        assert_eq!(while_waiting["deliverable"]["actionable"], false);

        state.agents.get_mut("sibling").unwrap()["status"] = json!("idle");
        let after_parent_idle = worker_projection(&worker, &state).expect("idle parent projection");
        assert_eq!(after_parent_idle["deliverable"]["owner"], "agent");
        assert_eq!(after_parent_idle["deliverable"]["actionable"], true);

        state.agents.get_mut("parent").unwrap()["collaborationStopped"] = json!(true);
        let stranded = worker_projection(&worker, &state).expect("stranded projection");
        assert_eq!(stranded["deliverable"]["owner"], "user");
        assert_eq!(stranded["deliverable"]["actionable"], true);
    }

    #[test]
    fn user_mention_deliverable_escalates_when_parent_is_done() {
        let mut state = crate::state::State::default();
        state.agents.insert(
            "parent".into(),
            json!({"id":"parent", "status":"idle", "archivedAt": null}),
        );
        let worker = json!({
            "id": "worker",
            "status": "idle",
            "lineage": {
                "parentAgentId": "parent",
                "visibility": "supervised",
                "role": "worker",
                "isolation": "worktree",
                "managedBy": "agent",
                "userMention": true,
                "notifyParent": true,
                "diffStat": {"files": ["src/lib.rs"], "additions": 1, "deletions": 0}
            },
            "execution": {
                "version": 1,
                "intent": "implement",
                "profile": "isolated_write",
                "phase": "completed",
                "attempt": 1,
                "recoveryAttempts": 0,
                "recoveryLimit": 0,
                "reason": "completed",
                "owner": "agent"
            }
        });
        let view = worker_projection(&worker, &state).expect("worker projection");
        assert_eq!(view["deliverable"]["owner"], "user");
        assert_eq!(view["deliverable"]["actionable"], true);
    }

    #[test]
    fn ownership_handoff_is_persisted_in_the_contract_and_legacy_lineage() {
        let mut agent = json!({
            "status": "idle",
            "lineage": {
                "role": "worker",
                "visibility": "supervised",
                "isolation": "worktree",
                "managedBy": "agent"
            }
        });
        ensure(&mut agent);
        promote_to_user(&mut agent, "parent_canceled");
        assert_eq!(agent["execution"]["owner"], "user");
        assert_eq!(agent["execution"]["ownershipReason"], "parent_canceled");
        assert_eq!(agent["lineage"]["managedBy"], "user");
        assert_eq!(agent["lineage"]["handoffReason"], "parent_canceled");
    }

    #[test]
    fn agent_index_subtree_and_user_mention_escalated_match_nested_tree() {
        let mut state = crate::state::State::default();
        state.agents.insert(
            "root".into(),
            json!({"id": "root", "status": "idle", "archivedAt": Value::Null}),
        );
        state.agents.insert(
            "mid".into(),
            json!({
                "id": "mid",
                "status": "idle",
                "archivedAt": Value::Null,
                "parentAgentId": "root",
                "lineage": {
                    "parentAgentId": "root",
                    "visibility": "supervised",
                    "notifyParent": true,
                    "userMention": true,
                    "managedBy": "agent"
                }
            }),
        );
        state.agents.insert(
            "leaf".into(),
            json!({
                "id": "leaf",
                "status": "running",
                "archivedAt": Value::Null,
                "parentAgentId": "mid",
                "lineage": {
                    "parentAgentId": "mid",
                    "visibility": "supervised",
                    "notifyParent": true
                }
            }),
        );
        state.agents.insert(
            "sibling".into(),
            json!({
                "id": "sibling",
                "status": "running",
                "archivedAt": Value::Null,
                "parentAgentId": "root",
                "lineage": {
                    "parentAgentId": "root",
                    "visibility": "supervised",
                    "notifyParent": true
                }
            }),
        );

        let idx = crate::orchestration::AgentIndex::build(&state);
        assert!(idx.has_active_notifying_subtree(&state, "root"));
        assert!(idx.has_active_notifying_subtree(&state, "mid"));
        assert!(idx.has_running_lineage_child("root"));
        assert!(idx.has_running_lineage_child("mid"));
        assert!(!user_mention_escalated_with_index(
            &state.agents["mid"],
            &state,
            &idx
        ));

        state.agents.get_mut("sibling").unwrap()["status"] = json!("idle");
        let idx2 = crate::orchestration::AgentIndex::build(&state);
        assert!(idx2.has_active_notifying_subtree(&state, "root"));
        assert!(!idx2.has_running_lineage_child("root"));
        assert!(user_mention_escalated_with_index(
            &state.agents["mid"],
            &state,
            &idx2
        ));

        state.agents.get_mut("leaf").unwrap()["status"] = json!("idle");
        let idx3 = crate::orchestration::AgentIndex::build(&state);
        assert!(!idx3.has_active_notifying_subtree(&state, "root"));
        assert!(!idx3.has_active_notifying_subtree(&state, "mid"));
    }
}
