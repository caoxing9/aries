use super::truncate_chars;
use crate::state::State;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn parent_id_of<'a>(agent: &'a Value, cur: &str) -> Option<&'a str> {
    agent["parentAgentId"]
        .as_str()
        .or_else(|| {
            agent
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
        })
        .filter(|p| !p.is_empty() && *p != cur)
}

fn lineage_parent_id_of<'a>(agent: &'a Value, cur: &str) -> Option<&'a str> {
    agent
        .pointer("/lineage/parentAgentId")
        .and_then(Value::as_str)
        .or_else(|| agent["parentAgentId"].as_str())
        .filter(|p| !p.is_empty() && *p != cur)
}

fn is_worker_actively_busy(state: &State, worker_id: &str, worker: &Value) -> bool {
    matches!(worker["status"].as_str(), Some("running" | "initializing"))
        || worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
        || (worker
            .pointer("/lineage/deferredParentNotification")
            .and_then(Value::as_bool)
            == Some(true)
            && worker["status"] != "error"
            && !is_collaboration_stopped(state, worker_id))
        || has_queued_notification(state, worker_id)
}

pub(crate) fn root_of(state: &State, agent_id: &str) -> String {
    let mut cur = agent_id;
    let mut visited = HashSet::new();
    while visited.insert(cur) {
        let Some(record) = state.agents.get(cur) else {
            break;
        };
        if let Some(root) = record
            .pointer("/lineage/rootAgentId")
            .and_then(Value::as_str)
            && !root.is_empty()
        {
            return root.to_owned();
        }
        if let Some(parent) = parent_id_of(record, cur) {
            cur = parent;
            continue;
        }
        break;
    }
    cur.to_owned()
}

pub(crate) fn depth_of(state: &State, agent_id: &str) -> u8 {
    if let Some(d) = state
        .agents
        .get(agent_id)
        .and_then(|a| a.pointer("/lineage/depth"))
        .and_then(Value::as_u64)
    {
        return d.min(255) as u8;
    }
    let mut depth: u8 = 0;
    let mut cur = agent_id;
    let mut visited = HashSet::new();
    while visited.insert(cur) {
        let Some(parent) = state.agents.get(cur).and_then(|a| parent_id_of(a, cur)) else {
            break;
        };
        depth = depth.saturating_add(1);
        cur = parent;
    }
    depth
}

pub(crate) fn is_ancestor(state: &State, agent_id: &str, candidate_ancestor: &str) -> bool {
    let mut cur = agent_id;
    let mut visited = HashSet::new();
    while visited.insert(cur) {
        if cur == candidate_ancestor {
            return true;
        }
        let Some(parent) = state.agents.get(cur).and_then(|a| parent_id_of(a, cur)) else {
            break;
        };
        cur = parent;
    }
    false
}

pub(crate) fn agent_by_token(state: &State, token: &str) -> Result<String, String> {
    if token.trim().is_empty() {
        return Err("Missing agent token".into());
    }
    state
        .agents
        .iter()
        .find(|(_, a)| a["archivedAt"].is_null() && a["agentToken"].as_str() == Some(token))
        .map(|(id, _)| id.clone())
        .ok_or_else(|| "Unknown or inactive agent token".into())
}

pub(crate) fn active_workers_compaction_summary(state: &State, parent_id: &str) -> Option<String> {
    let unread_ids: HashSet<&str> = state
        .inbox
        .get(parent_id)
        .into_iter()
        .flatten()
        .filter(|item| item["kind"] != "peer")
        .filter_map(|item| item["workerId"].as_str())
        .collect();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    for (wid, child) in &state.agents {
        if !child["archivedAt"].is_null()
            || child.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted")
        {
            continue;
        }
        let is_direct = child["parentAgentId"].as_str() == Some(parent_id)
            || child
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(parent_id);
        if !is_direct {
            continue;
        }
        let waiting_tools: Vec<&str> = child["pendingPermissions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| {
                p["name"]
                    .as_str()
                    .or_else(|| p["tool"].as_str())
                    .unwrap_or("approval")
            })
            .collect();
        let waiting_on_human = !waiting_tools.is_empty();
        let status = child["status"].as_str().unwrap_or("idle");
        let settling = child.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true);
        let queued = state.worker_queues.get(wid).is_some_and(|q| !q.is_empty());
        let is_running = matches!(status, "running" | "initializing") || settling || queued;
        let is_unread = unread_ids.contains(wid.as_str());
        if !waiting_on_human && !is_running && !is_unread {
            continue;
        }
        let phase = if waiting_on_human {
            "waiting_human"
        } else if settling {
            "settling"
        } else if is_running {
            child
                .pointer("/execution/phase")
                .and_then(Value::as_str)
                .unwrap_or(status)
        } else {
            "unread_completed"
        };
        let label = child
            .pointer("/lineage/label")
            .and_then(Value::as_str)
            .or_else(|| child["title"].as_str())
            .unwrap_or(wid.as_str());
        let provider = child["provider"].as_str().unwrap_or("agent");
        let tools_part = if waiting_on_human {
            format!(" tools={}", waiting_tools.join(","))
        } else {
            String::new()
        };
        let line = format!(
            "- workerId={wid} label={} provider={provider} phase={phase} waitingOnHuman={waiting_on_human}{tools_part}",
            truncate_chars(label, 64)
        );
        let stamp = child["createdAt"].as_str().unwrap_or_default().to_owned();
        rows.push((stamp, wid.clone(), line));
    }
    if rows.is_empty() {
        return None;
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut out = String::from("<active_subagents>\n");
    for (_, _, line) in rows {
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str("</active_subagents>");
    Some(out)
}

pub(crate) fn is_notifying_worker(agent: &Value) -> bool {
    agent
        .pointer("/lineage/notifyParent")
        .and_then(Value::as_bool)
        == Some(true)
        && agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .is_some_and(|p| !p.is_empty())
}

fn has_queued_notification(state: &State, worker_id: &str) -> bool {
    state.worker_queues.get(worker_id).is_some_and(|queue| {
        queue.iter().any(|item| {
            item["operationId"]
                .as_str()
                .and_then(|id| state.operations.get(id))
                .is_some_and(|op| op["notifyParent"] == true)
        })
    }) && !is_collaboration_stopped(state, worker_id)
}

pub(super) fn has_notifying_task(state: &State, worker_id: &str, worker: &Value) -> bool {
    is_notifying_worker(worker) || has_queued_notification(state, worker_id)
}

pub(super) fn has_pending_worker_delivery(queue: &[Value]) -> bool {
    queue.iter().any(|item| item["kind"] != "peer")
}

pub(super) fn can_auto_wake_from_workers(state: &State, agent_id: &str) -> bool {
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    agent["archivedAt"].is_null()
        && agent["status"] != "error"
        && !is_collaboration_stopped(state, agent_id)
        && !super::paused_after_failures(agent)
}

pub(super) fn is_notifying_worker_busy(
    state: &State,
    worker_id: &str,
    visited: &mut HashSet<String>,
) -> bool {
    let Some(agent) = state.agents.get(worker_id) else {
        return false;
    };
    if !agent["archivedAt"].is_null()
        || agent.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted")
        || !has_notifying_task(state, worker_id, agent)
    {
        return false;
    }
    is_worker_actively_busy(state, worker_id, agent)
        || has_active_notifying_subtree_inner(state, worker_id, visited)
}

pub(super) fn has_active_notifying_subtree_inner(
    state: &State,
    agent_id: &str,
    visited: &mut HashSet<String>,
) -> bool {
    if !visited.insert(agent_id.to_owned()) || !can_auto_wake_from_workers(state, agent_id) {
        return false;
    }
    if state
        .inbox
        .get(agent_id)
        .is_some_and(|q| has_pending_worker_delivery(q))
    {
        return true;
    }
    for (child_id, child) in &state.agents {
        if child["archivedAt"].is_null()
            && child
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(agent_id)
            && child.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
            && is_notifying_worker_busy(state, child_id, visited)
        {
            return true;
        }
    }
    false
}

pub(crate) fn has_active_notifying_subtree(state: &State, agent_id: &str) -> bool {
    AgentIndex::build(state).has_active_notifying_subtree(state, agent_id)
}

pub(crate) struct AgentIndex<'a> {
    by_parent: HashMap<&'a str, Vec<&'a str>>,
    by_lineage_parent: HashMap<&'a str, Vec<&'a str>>,
    running_lineage_parents: HashSet<&'a str>,
}

impl<'a> AgentIndex<'a> {
    pub(crate) fn build(state: &'a State) -> Self {
        let mut by_parent: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        let mut by_lineage_parent: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        let mut running_lineage_parents: HashSet<&'a str> = HashSet::new();
        for (id, agent) in &state.agents {
            if agent["archivedAt"].is_null()
                && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                && let Some(lpid) = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            {
                running_lineage_parents.insert(lpid);
            }
            if agent.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted") {
                continue;
            }
            if let Some(pid) = agent["parentAgentId"].as_str().or_else(|| {
                agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            }) {
                by_parent.entry(pid).or_default().push(id.as_str());
            }
            if agent["archivedAt"].is_null()
                && let Some(lpid) = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            {
                by_lineage_parent.entry(lpid).or_default().push(id.as_str());
            }
        }
        Self {
            by_parent,
            by_lineage_parent,
            running_lineage_parents,
        }
    }

    pub(crate) fn has_running_lineage_child(&self, parent_id: &str) -> bool {
        self.running_lineage_parents.contains(parent_id)
    }

    pub(crate) fn has_active_notifying_subtree(&self, state: &State, agent_id: &str) -> bool {
        let mut visited = HashSet::new();
        self.has_active_notifying_subtree_indexed(state, agent_id, &mut visited)
    }

    fn is_notifying_worker_busy_indexed(
        &self,
        state: &State,
        worker_id: &str,
        visited: &mut HashSet<String>,
    ) -> bool {
        let Some(worker) = state.agents.get(worker_id) else {
            return false;
        };
        is_worker_actively_busy(state, worker_id, worker)
            || self.has_active_notifying_subtree_indexed(state, worker_id, visited)
    }

    fn has_active_notifying_subtree_indexed(
        &self,
        state: &State,
        agent_id: &str,
        visited: &mut HashSet<String>,
    ) -> bool {
        if !visited.insert(agent_id.to_owned()) || !can_auto_wake_from_workers(state, agent_id) {
            return false;
        }
        if state
            .inbox
            .get(agent_id)
            .is_some_and(|q| has_pending_worker_delivery(q))
        {
            return true;
        }
        if let Some(children) = self.by_lineage_parent.get(agent_id) {
            for &child_id in children {
                if let Some(child) = state.agents.get(child_id)
                    && has_notifying_task(state, child_id, child)
                    && self.is_notifying_worker_busy_indexed(state, child_id, visited)
                {
                    return true;
                }
            }
        }
        false
    }

    pub(crate) fn active_notifying_workers(&self, state: &State, parent_id: &str) -> usize {
        let Some(children) = self.by_lineage_parent.get(parent_id) else {
            return 0;
        };
        children
            .iter()
            .filter(|&&child_id| {
                state.agents.get(child_id).is_some_and(|a| {
                    has_notifying_task(state, child_id, a) && {
                        let mut visited = HashSet::new();
                        visited.insert(parent_id.to_owned());
                        self.is_notifying_worker_busy_indexed(state, child_id, &mut visited)
                    }
                })
            })
            .count()
    }

    pub(crate) fn workers_under(&self, agent_id: &str) -> Vec<&'a str> {
        let Some(direct) = self.by_parent.get(agent_id) else {
            return Vec::new();
        };
        let mut found: Vec<&'a str> = Vec::with_capacity(direct.len());
        let mut seen: HashSet<&'a str> = HashSet::new();
        for &cid in direct {
            if cid != agent_id && seen.insert(cid) {
                found.push(cid);
            }
        }
        let mut at = 0;
        while at < found.len() {
            let parent = found[at];
            if let Some(kids) = self.by_parent.get(parent) {
                for &cid in kids {
                    if cid != agent_id && seen.insert(cid) {
                        found.push(cid);
                    }
                }
            }
            at += 1;
        }
        found
    }

    pub(crate) fn tree_stats(&self, state: &State, agent_id: &str) -> Option<Value> {
        let descendant_ids = self.workers_under(agent_id);
        if descendant_ids.is_empty() {
            return None;
        }
        let descendants: Vec<&Value> = descendant_ids
            .into_iter()
            .filter_map(|id| state.agents.get(id))
            .filter(|a| {
                a["archivedAt"].is_null()
                    && a.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
            })
            .collect();
        compute_tree_stats(state.agents.get(agent_id), descendants)
    }
}

#[cfg(test)]
pub(crate) fn tree_stats(state: &State, agent_id: &str) -> Option<Value> {
    AgentIndex::build(state).tree_stats(state, agent_id)
}

pub(super) fn count_automation_run_workers(
    state: &State,
    root_id: &str,
    automation_run_id: Option<&str>,
) -> usize {
    workers_under(state, root_id)
        .into_iter()
        .filter_map(|wid| state.agents.get(&wid))
        .filter(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
                && match automation_run_id {
                    Some(rid) => {
                        a.pointer("/lineage/automationRunId")
                            .and_then(Value::as_str)
                            == Some(rid)
                    }
                    None => true,
                }
        })
        .count()
}

pub(super) fn ancestors_to_root(state: &State, agent_id: &str) -> Vec<String> {
    let mut chain = Vec::new();
    let mut cur = agent_id;
    let mut visited = HashSet::new();
    while visited.insert(cur) {
        let Some(agent) = state.agents.get(cur) else {
            break;
        };
        chain.push(cur.to_owned());
        let Some(parent) = lineage_parent_id_of(agent, cur) else {
            break;
        };
        cur = parent;
    }
    chain
}

pub(crate) fn is_collaboration_stopped(state: &State, agent_id: &str) -> bool {
    let mut cur = agent_id;
    let mut visited = HashSet::new();
    while visited.insert(cur) {
        let Some(agent) = state.agents.get(cur) else {
            break;
        };
        if agent["collaborationStopped"] == true || agent["subtreeStopped"] == true {
            return true;
        }
        let Some(parent) = lineage_parent_id_of(agent, cur) else {
            break;
        };
        cur = parent;
    }
    false
}

pub(crate) fn workers_under(state: &State, agent_id: &str) -> Vec<String> {
    AgentIndex::build(state)
        .workers_under(agent_id)
        .into_iter()
        .map(str::to_owned)
        .collect()
}

fn compute_tree_stats(root: Option<&Value>, descendants: Vec<&Value>) -> Option<Value> {
    if descendants.is_empty() {
        return None;
    }
    let total_workers = descendants.len();
    let active_workers = descendants
        .iter()
        .filter(|a| {
            matches!(a["status"].as_str(), Some("running" | "initializing"))
                || a.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
        })
        .count();

    let now_utc = chrono::Utc::now();
    let mut total_cost_usd = 0.0f64;
    let mut has_cost = false;
    let mut total_duration_ms = 0u64;

    let all_nodes = root.into_iter().chain(descendants);
    for node in all_nodes {
        if let Some(cost) = node
            .pointer("/lastUsage/totalCostUsd")
            .and_then(Value::as_f64)
            .filter(|c| c.is_finite() && *c > 0.0)
        {
            total_cost_usd += cost;
            has_cost = true;
        }
        let persisted_ms = node["totalDurationMs"].as_u64().unwrap_or(0);
        total_duration_ms = total_duration_ms.saturating_add(persisted_ms);
        if matches!(node["status"].as_str(), Some("running" | "initializing"))
            && let Some(started) = node["turnStartedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            let live_ms = (now_utc - started.to_utc()).num_milliseconds().max(0) as u64;
            total_duration_ms = total_duration_ms.saturating_add(live_ms);
        }
    }

    let mut stats = json!({
        "totalWorkers": total_workers,
        "activeWorkers": active_workers,
        "totalDurationMs": total_duration_ms,
    });
    if has_cost {
        let rounded = (total_cost_usd * 1_000_000.0).round() / 1_000_000.0;
        stats["totalCostUsd"] = json!(rounded);
    }
    Some(stats)
}
