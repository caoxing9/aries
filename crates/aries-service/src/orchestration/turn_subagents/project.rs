use super::evidence::collect_turn_evidences;
use super::live::{LiveContext, build_live_projection};
use super::matcher::{
    NativeSub, WorkerObsSource, count_legacy_delivery_labels, resolve_legacy_worker_uniquely,
};
use super::model::{TurnSubagentsGroup, TurnSubagentsSnapshot};
use super::settled::{SettledTurnContext, project_settled_turn};
use crate::{
    orchestration::AgentIndex,
    state::State,
    timeline::{Row, row_has_subagent_signal},
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

fn is_direct_child_of(agent: &Value, parent_id: &str) -> bool {
    agent["archivedAt"].is_null()
        && agent.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
        && (agent["parentAgentId"].as_str() == Some(parent_id)
            || agent
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(parent_id))
}

pub(crate) fn has_turn_subagents_signal(state: &State, parent_id: &str, rows: &[Row]) -> bool {
    if state
        .subagents
        .get(parent_id)
        .is_some_and(|list| !list.is_empty())
    {
        return true;
    }
    if state
        .dismissed_subagents
        .get(parent_id)
        .is_some_and(|list| !list.is_empty())
    {
        return true;
    }
    if state.agents.get(parent_id).is_some_and(|parent| {
        parent["archivedAt"].is_null()
            && (parent["waitingOnWorkers"].as_u64().unwrap_or(0) > 0
                || parent.pointer("/execution/phase").and_then(Value::as_str) == Some("waiting"))
    }) {
        return true;
    }
    if state
        .agents
        .iter()
        .any(|(id, agent)| id != parent_id && is_direct_child_of(agent, parent_id))
    {
        return true;
    }
    rows.iter().any(row_has_subagent_signal)
}

fn collect_workers<'a>(
    state: &'a State,
    parent_id: &str,
    index: &AgentIndex<'a>,
) -> Vec<(&'a str, &'a Value)> {
    let mut seen: HashSet<&'a str> = HashSet::new();
    let mut workers: Vec<(&'a str, &'a Value)> = Vec::new();
    for cid in index.workers_under(parent_id) {
        if let Some((key, agent)) = state.agents.get_key_value(cid)
            && agent["archivedAt"].is_null()
            && agent.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
            && seen.insert(key.as_str())
        {
            workers.push((key.as_str(), agent));
        }
    }
    for (id, agent) in &state.agents {
        if id != parent_id && is_direct_child_of(agent, parent_id) && seen.insert(id.as_str()) {
            workers.push((id.as_str(), agent));
        }
    }
    workers.sort_by(|(id_a, a), (id_b, b)| {
        let ca = a["createdAt"].as_str().unwrap_or("");
        let cb = b["createdAt"].as_str().unwrap_or("");
        ca.cmp(cb).then_with(|| id_a.cmp(id_b))
    });
    workers
}

fn collect_active_subagents<'a>(state: &'a State, parent_id: &str) -> Vec<NativeSub<'a>> {
    let dismissed: HashSet<&str> = state
        .dismissed_subagents
        .get(parent_id)
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    state
        .subagents
        .get(parent_id)
        .into_iter()
        .flatten()
        .filter(|entry| {
            let id = entry["id"].as_str().unwrap_or("");
            let cid = entry["conversationId"].as_str().unwrap_or("");
            !dismissed.contains(id) && (cid.is_empty() || !dismissed.contains(cid))
        })
        .filter_map(NativeSub::from_value)
        .collect()
}

pub(crate) fn project_turn_subagents(
    state: &State,
    parent_id: &str,
    epoch: &str,
    revision: u64,
    rows: &[Row],
    index: &AgentIndex<'_>,
) -> TurnSubagentsSnapshot {
    let parent = state.agents.get(parent_id);
    let parent_provider = parent.and_then(|p| p["provider"].as_str()).unwrap_or("");
    let workers = collect_workers(state, parent_id, index);
    let workers_by_id: HashMap<&str, &Value> = workers.iter().copied().collect();
    let subagents = collect_active_subagents(state, parent_id);
    let sub_by_id: HashMap<&str, usize> = subagents
        .iter()
        .enumerate()
        .map(|(idx, s)| (s.id, idx))
        .collect();

    let mut seq_map: HashMap<String, u32> = HashMap::with_capacity(workers.len() + subagents.len());
    let mut next_seq: u32 = 1;
    for &(id, _) in &workers {
        seq_map.insert(format!("w:{id}"), next_seq);
        next_seq += 1;
    }
    for sub in &subagents {
        seq_map.insert(format!("n:{}", sub.id), next_seq);
        next_seq += 1;
    }

    let turns_raw = collect_turn_evidences(rows, epoch);
    let mut last_turn_index_for_worker: HashMap<String, usize> = HashMap::new();
    for turn in &turns_raw {
        let legacy_counts = count_legacy_delivery_labels(&turn.worker_observations);
        for obs in &turn.worker_observations {
            if !obs.worker_id.is_empty() {
                last_turn_index_for_worker.insert(obs.worker_id.clone(), turn.turn_index);
            } else if obs.source == WorkerObsSource::Delivery
                && let Some((wid, _)) =
                    resolve_legacy_worker_uniquely(obs, &workers, &legacy_counts)
            {
                last_turn_index_for_worker.insert(wid.to_owned(), turn.turn_index);
            }
        }
    }

    let live_ctx = LiveContext {
        state,
        index,
        parent_id,
        parent,
        parent_provider,
        workers: &workers,
        workers_by_id: &workers_by_id,
        subagents: &subagents,
        sub_by_id: &sub_by_id,
        seq_map: &seq_map,
        last_turn: turns_raw.last(),
    };
    let live_result = build_live_projection(&live_ctx);

    let settled_ctx = SettledTurnContext {
        parent_provider,
        workers: &workers,
        workers_by_id: &workers_by_id,
        subagents: &subagents,
        sub_by_id: &sub_by_id,
        seq_map: &seq_map,
        active_child_keys: &live_result.active_child_keys,
        live_dock_child_keys: &live_result.live_dock_child_keys,
        last_turn_child_keys: &live_result.last_turn_child_keys,
        last_turn_index_for_worker: &last_turn_index_for_worker,
    };

    let mut turns = BTreeMap::new();
    let total_turns = turns_raw.len();
    for turn in &turns_raw {
        if !turn.has_any() && !turn.has_running_tool {
            continue;
        }
        let is_last_turn = turn.turn_index + 1 == total_turns;
        let entries = project_settled_turn(&settled_ctx, turn, is_last_turn);
        if !entries.is_empty() || turn.has_running_tool {
            turns.insert(
                turn.turn_key.clone(),
                TurnSubagentsGroup {
                    turn_key: turn.turn_key.clone(),
                    start_seq: turn.start_seq,
                    end_seq: turn.end_seq,
                    has_running_tool: turn.has_running_tool,
                    entries,
                },
            );
        }
    }

    TurnSubagentsSnapshot {
        parent_agent_id: parent_id.to_owned(),
        epoch: epoch.to_owned(),
        revision,
        live: live_result.live,
        turns,
    }
}

pub(crate) fn filter_snapshot_for_seq_range(
    snapshot: &TurnSubagentsSnapshot,
    min_seq: u64,
    max_seq: u64,
) -> TurnSubagentsSnapshot {
    let turns = snapshot
        .turns
        .iter()
        .filter(|(_, group)| group.end_seq >= min_seq && group.start_seq <= max_seq)
        .map(|(k, g)| (k.clone(), g.clone()))
        .collect();
    TurnSubagentsSnapshot {
        parent_agent_id: snapshot.parent_agent_id.clone(),
        epoch: snapshot.epoch.clone(),
        revision: snapshot.revision,
        live: snapshot.live.clone(),
        turns,
    }
}
