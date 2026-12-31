use super::matcher::{
    NativeSub, TurnEvidence, WorkerObsSource, count_legacy_delivery_labels,
    resolve_legacy_worker_uniquely, resolve_native_tool_matches,
};
use super::model::{
    ChildLifecycle, DockCrownMode, LiveSubagentsProjection, SubagentDockPhase, TurnSubagent,
    TurnSubagentKind, TurnSubagentStatus, child_lifecycle, clean_model_id, extract_diff_stat,
    has_pending_permissions, is_agent_running, native_origin, native_role_key,
    native_subagent_subtitle, non_empty, parse_rfc3339_ms, worker_execution_reason,
    worker_live_title, worker_origin, worker_role_key, worker_status,
};
use crate::{
    orchestration::{AgentIndex, execution},
    state::State,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

fn is_worker_actionable(agent: &Value, state: &State, index: &AgentIndex<'_>) -> bool {
    if !agent["archivedAt"].is_null() || is_agent_running(agent) {
        return false;
    }
    let lineage = &agent["lineage"];
    if lineage["appliedAt"].is_string()
        || lineage["settledAt"].is_string()
        || lineage["worktreeRemoved"] == true
    {
        return false;
    }
    if let Some(actionable) = agent
        .pointer("/workerState/deliverable/actionable")
        .and_then(Value::as_bool)
    {
        return actionable;
    }
    execution::worker_projection_with_index(agent, state, index)
        .and_then(|proj| {
            proj.pointer("/deliverable/actionable")
                .and_then(Value::as_bool)
        })
        .unwrap_or(false)
}

enum UnifiedChildRef<'a> {
    Worker(&'a str, &'a Value),
    Native(&'a NativeSub<'a>),
}

struct UnifiedChildEntry<'a> {
    key: String,
    seq: u32,
    status: TurnSubagentStatus,
    waiting_human: bool,
    live_or_actionable: bool,
    kind_ref: UnifiedChildRef<'a>,
}

impl UnifiedChildEntry<'_> {
    fn active_tier(&self) -> u8 {
        if self.waiting_human {
            0
        } else if self.status == TurnSubagentStatus::Running
            || (self.status == TurnSubagentStatus::Waiting && !self.waiting_human)
        {
            1
        } else if self.live_or_actionable {
            2
        } else {
            3
        }
    }

    fn to_turn_subagent(&self, parent_provider: &str, order: u32) -> TurnSubagent {
        match self.kind_ref {
            UnifiedChildRef::Worker(id, agent) => {
                let provider = agent["provider"].as_str().unwrap_or("");
                let role_raw = agent.pointer("/lineage/role").and_then(Value::as_str);
                let diff = extract_diff_stat(&agent["lineage"]["diffStat"]);
                let detail = if matches!(
                    self.status,
                    TurnSubagentStatus::Failed | TurnSubagentStatus::Interrupted
                ) {
                    worker_execution_reason(agent)
                } else {
                    None
                };
                TurnSubagent {
                    key: self.key.clone(),
                    kind: TurnSubagentKind::Worker,
                    child_id: Some(id.to_owned()),
                    seq: Some(self.seq),
                    status: self.status,
                    origin: worker_origin(provider, role_raw, parent_provider),
                    title: worker_live_title(agent),
                    provider: provider.to_owned(),
                    model: agent["model"].as_str().and_then(clean_model_id),
                    role: Some(worker_role_key(role_raw).to_owned()),
                    agent_role_name: non_empty(&agent["agentRoleName"]).map(str::to_owned),
                    detail,
                    additions: diff.map(|d| d.0),
                    deletions: diff.map(|d| d.1),
                    clickable: true,
                    first_seen_order: order,
                }
            }
            UnifiedChildRef::Native(sub) => TurnSubagent {
                key: self.key.clone(),
                kind: TurnSubagentKind::Native,
                child_id: Some(sub.id.to_owned()),
                seq: Some(self.seq),
                status: self.status,
                origin: native_origin(sub.swarm),
                title: sub.title.to_owned(),
                provider: parent_provider.to_owned(),
                model: sub.model.and_then(clean_model_id),
                role: Some(native_role_key(sub.swarm).to_owned()),
                agent_role_name: None,
                detail: native_subagent_subtitle(sub.title, sub.subtitle, sub.swarm),
                additions: None,
                deletions: None,
                clickable: true,
                first_seen_order: order,
            },
        }
    }
}

fn worker_matches_fallback_wave(
    agent: &Value,
    active_wake_groups: &HashSet<String>,
    turn_floor_ms: Option<i64>,
    last_turn_key: &str,
) -> bool {
    if let Some(origin_tk) = agent.pointer("/lineage/originTurnKey").and_then(non_empty)
        && origin_tk != last_turn_key
    {
        return false;
    }
    let ms = non_empty(&agent["updatedAt"])
        .or_else(|| non_empty(&agent["createdAt"]))
        .and_then(parse_rfc3339_ms);
    if let Some(floor) = turn_floor_ms
        && ms.is_none_or(|m| m < floor)
    {
        return false;
    }
    if let Some(gid) = agent.pointer("/lineage/wakeGroupId").and_then(non_empty)
        && active_wake_groups.contains(gid)
    {
        return true;
    }
    turn_floor_ms.is_some() && ms.is_some_and(|m| m >= turn_floor_ms.unwrap())
}

pub(super) struct LiveProjectionResult {
    pub live: LiveSubagentsProjection,
    pub active_child_keys: HashSet<String>,
    pub live_dock_child_keys: HashSet<String>,
    pub last_turn_child_keys: HashSet<String>,
}

pub(super) struct LiveContext<'a> {
    pub state: &'a State,
    pub index: &'a AgentIndex<'a>,
    pub parent_id: &'a str,
    pub parent: Option<&'a Value>,
    pub parent_provider: &'a str,
    pub workers: &'a [(&'a str, &'a Value)],
    pub workers_by_id: &'a HashMap<&'a str, &'a Value>,
    pub subagents: &'a [NativeSub<'a>],
    pub sub_by_id: &'a HashMap<&'a str, usize>,
    pub seq_map: &'a HashMap<String, u32>,
    pub last_turn: Option<&'a TurnEvidence>,
}

fn resolve_last_turn_child_keys(ctx: &LiveContext<'_>) -> HashSet<String> {
    let mut keys = HashSet::new();
    let Some(turn) = ctx.last_turn else {
        return keys;
    };
    let legacy_counts = count_legacy_delivery_labels(&turn.worker_observations);
    for obs in &turn.worker_observations {
        if !obs.worker_id.is_empty() {
            if ctx.workers_by_id.contains_key(obs.worker_id.as_str()) {
                keys.insert(format!("w:{}", obs.worker_id));
            }
        } else if obs.source == WorkerObsSource::Delivery
            && let Some((wid, _)) = resolve_legacy_worker_uniquely(obs, ctx.workers, &legacy_counts)
        {
            keys.insert(format!("w:{wid}"));
        }
    }
    let mut claimed = HashSet::new();
    for obs in &turn.native_observations {
        let res = resolve_native_tool_matches(obs, ctx.subagents, ctx.sub_by_id, &claimed);
        for idx in res.matched {
            let id = ctx.subagents[idx].id;
            claimed.insert(id.to_owned());
            keys.insert(format!("n:{id}"));
        }
    }
    for &(id, agent) in ctx.workers {
        if agent.pointer("/lineage/originTurnKey").and_then(non_empty)
            == Some(turn.turn_key.as_str())
        {
            keys.insert(format!("w:{id}"));
        }
    }
    for sub in ctx.subagents {
        if sub.origin_turn_key == Some(turn.turn_key.as_str()) {
            keys.insert(format!("n:{}", sub.id));
        }
    }
    keys
}

pub(super) fn build_live_projection(ctx: &LiveContext<'_>) -> LiveProjectionResult {
    let mut all_children: Vec<UnifiedChildEntry<'_>> =
        Vec::with_capacity(ctx.workers.len() + ctx.subagents.len());
    for &(id, agent) in ctx.workers {
        let key = format!("w:{id}");
        let seq = ctx.seq_map.get(&key).copied().unwrap_or(0);
        let status = worker_status(agent);
        let waiting_human = has_pending_permissions(agent);
        let live_or_actionable = is_agent_running(agent)
            || waiting_human
            || is_worker_actionable(agent, ctx.state, ctx.index);
        all_children.push(UnifiedChildEntry {
            key,
            seq,
            status,
            waiting_human,
            live_or_actionable,
            kind_ref: UnifiedChildRef::Worker(id, agent),
        });
    }
    for sub in ctx.subagents {
        let key = format!("n:{}", sub.id);
        let seq = ctx.seq_map.get(&key).copied().unwrap_or(0);
        all_children.push(UnifiedChildEntry {
            key,
            seq,
            status: sub.status,
            waiting_human: false,
            live_or_actionable: sub.status == TurnSubagentStatus::Running,
            kind_ref: UnifiedChildRef::Native(sub),
        });
    }
    all_children.sort_by(|a, b| {
        a.active_tier()
            .cmp(&b.active_tier())
            .then_with(|| a.seq.cmp(&b.seq))
    });

    let parent_running = ctx.parent.is_some_and(is_agent_running);
    let waiting_on_workers = ctx.parent.is_some_and(|p| {
        p["archivedAt"].is_null()
            && !parent_running
            && (ctx.index.active_notifying_workers(ctx.state, ctx.parent_id) > 0
                || p["waitingOnWorkers"].as_u64().unwrap_or(0) > 0
                || p.pointer("/execution/phase").and_then(Value::as_str) == Some("waiting"))
    });

    let mut active_child_keys = HashSet::new();
    let mut active_wake_groups = HashSet::new();
    for c in &all_children {
        if child_lifecycle(c.status, c.waiting_human) != ChildLifecycle::Terminal {
            active_child_keys.insert(c.key.clone());
            if let UnifiedChildRef::Worker(_, agent) = c.kind_ref
                && let Some(gid) = agent.pointer("/lineage/wakeGroupId").and_then(non_empty)
            {
                active_wake_groups.insert(gid.to_owned());
            }
        }
    }

    let last_turn_child_keys = resolve_last_turn_child_keys(ctx);
    let last_turn_has_active_child = last_turn_child_keys
        .iter()
        .any(|k| active_child_keys.contains(k));
    let last_turn_has_running_tool = ctx.last_turn.is_some_and(|t| t.has_running_tool);
    let last_turn_key = ctx.last_turn.map_or("empty", |t| t.turn_key.as_str());
    let has_explicit_last_turn_evidence =
        !last_turn_child_keys.is_empty() || ctx.last_turn.is_some_and(TurnEvidence::has_any);
    let has_any_active = !active_child_keys.is_empty();
    let floor_raw = ctx
        .last_turn
        .and_then(|t| t.human_turn_start_at.as_deref())
        .or_else(|| ctx.parent.and_then(|p| non_empty(&p["lastUserMessageAt"])));
    let turn_floor_ms = floor_raw.and_then(parse_rfc3339_ms);
    let last_turn_live = parent_running
        || waiting_on_workers
        || last_turn_has_active_child
        || last_turn_has_running_tool;

    let mut active_refs: Vec<&UnifiedChildEntry<'_>> = Vec::new();
    let mut completed_refs: Vec<&UnifiedChildEntry<'_>> = Vec::new();
    for c in &all_children {
        if active_child_keys.contains(&c.key)
            || (last_turn_live && last_turn_child_keys.contains(&c.key))
        {
            active_refs.push(c);
        } else if has_any_active
            && !has_explicit_last_turn_evidence
            && let UnifiedChildRef::Worker(_, agent) = c.kind_ref
            && worker_matches_fallback_wave(
                agent,
                &active_wake_groups,
                turn_floor_ms,
                last_turn_key,
            )
        {
            active_refs.push(c);
        } else {
            completed_refs.push(c);
        }
    }
    completed_refs.sort_by_key(|c| std::cmp::Reverse(c.seq));

    let mut waiting_child_key: Option<String> = None;
    let mut running_count: u32 = 0;
    let mut waiting_count: u32 = 0;
    let mut done_in_active_count: u32 = 0;
    for c in &active_refs {
        match child_lifecycle(c.status, c.waiting_human) {
            ChildLifecycle::Waiting => {
                waiting_count += 1;
                if waiting_child_key.is_none() {
                    waiting_child_key = Some(c.key.clone());
                }
            }
            ChildLifecycle::Running => running_count += 1,
            ChildLifecycle::Terminal => done_in_active_count += 1,
        }
    }
    let total_active_count = active_refs.len() as u32;
    let completed_count = completed_refs.len() as u32;
    let has_subagents = total_active_count > 0 || completed_count > 0 || waiting_on_workers;

    let phase = if running_count > 0 || waiting_count > 0 || waiting_on_workers {
        SubagentDockPhase::Active
    } else if parent_running && total_active_count > 0 {
        SubagentDockPhase::Synthesizing
    } else if has_subagents {
        SubagentDockPhase::Settled
    } else {
        SubagentDockPhase::Hidden
    };

    let crown_mode = if !has_subagents {
        DockCrownMode::Hidden
    } else if total_active_count >= 5 {
        DockCrownMode::Fanout
    } else if total_active_count == 1 && !waiting_on_workers {
        DockCrownMode::Single
    } else if total_active_count > 0 || waiting_on_workers {
        DockCrownMode::Group
    } else {
        DockCrownMode::Settled
    };

    let live_dock_child_keys: HashSet<String> = active_refs.iter().map(|c| c.key.clone()).collect();
    let suppress_last_turn_settled = (last_turn_live && has_explicit_last_turn_evidence)
        || waiting_on_workers
        || last_turn_has_active_child
        || last_turn_has_running_tool;
    let wave_suffix = if matches!(
        phase,
        SubagentDockPhase::Hidden | SubagentDockPhase::Settled
    ) {
        "idle"
    } else {
        "live"
    };
    let wave_key = format!("{}:{last_turn_key}:{wave_suffix}", ctx.parent_id);

    let active = active_refs
        .iter()
        .enumerate()
        .map(|(idx, c)| c.to_turn_subagent(ctx.parent_provider, idx as u32))
        .collect();
    let completed_keys = completed_refs.iter().map(|c| c.key.clone()).collect();

    LiveProjectionResult {
        live: LiveSubagentsProjection {
            phase,
            crown_mode,
            suppress_last_turn_settled,
            waiting_on_workers,
            wave_key,
            active,
            completed_keys,
            running_count,
            waiting_count,
            done_in_active_count,
            total_active_count,
            completed_count,
            waiting_child_key,
        },
        active_child_keys,
        live_dock_child_keys,
        last_turn_child_keys,
    }
}
