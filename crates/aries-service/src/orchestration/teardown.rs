use super::{
    board::remove_review_diff_artifact,
    execution, now, operation,
    tree::{is_ancestor, root_of},
};
use crate::{
    host::{Host, Shared},
    provider::Outcome,
};
use serde_json::{Value, json};

pub(super) fn has_pending_worker_spawns_for_root(host: &Host, root_id: &str) -> bool {
    host.orch
        .pending_worker_spawns
        .iter()
        .any(|((root, _), count)| root == root_id && *count > 0)
}

pub(super) fn decrement_pending_spawn(host: &mut Host, key: &(String, Option<String>)) {
    if let Some(count) = host.orch.pending_worker_spawns.get_mut(key) {
        if *count <= 1 {
            host.orch.pending_worker_spawns.remove(key);
        } else {
            *count -= 1;
        }
    }
}

pub(super) struct SpawnReservation {
    shared: Shared,
    key: (String, Option<String>),
    active: bool,
}

impl SpawnReservation {
    pub(super) fn acquire(shared: &Shared, host: &mut Host, key: (String, Option<String>)) -> Self {
        *host
            .orch
            .pending_worker_spawns
            .entry(key.clone())
            .or_insert(0) += 1;
        Self {
            shared: shared.clone(),
            key,
            active: true,
        }
    }

    pub(super) fn release_with(&mut self, host: &mut Host) {
        if !self.active {
            return;
        }
        self.active = false;
        decrement_pending_spawn(host, &self.key);
    }
}

impl Drop for SpawnReservation {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        if let Ok(mut host) = self.shared.try_borrow_mut() {
            decrement_pending_spawn(&mut host, &self.key);
        }
    }
}

pub(crate) fn teardown_automation_children(
    host: &mut Host,
    root_agent_id: &str,
    stop_parent: bool,
) -> Vec<String> {
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != root_agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, root_agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();

    let has_pending_spawns = has_pending_worker_spawns_for_root(host, root_agent_id);
    host.state.inbox.remove(root_agent_id);
    host.orch.inbox_retry.remove(root_agent_id);
    if stop_parent
        && (!descendants.is_empty() || has_pending_spawns)
        && let Some(root) = host.state.agents.get_mut(root_agent_id)
    {
        root["subtreeStopped"] = json!(true);
    }

    let mut canceled = Vec::new();
    for child_id in descendants {
        host.state.inbox.remove(&child_id);
        host.orch.inbox_retry.remove(&child_id);
        operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
        let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
            let active = matches!(child["status"].as_str(), Some("running" | "initializing"));
            if active {
                execution::mark_canceled_by_parent(child);
            }
            active
        } else {
            false
        };
        if is_active {
            host.drop_session(&child_id);
            if host.finished(&child_id, &Outcome::Canceled).is_some() {
                canceled.push(child_id);
            }
        }
    }
    canceled
}

pub(super) fn promote_subtree_ownership(host: &mut Host, root_id: &str, reason: &str) {
    let ids: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, agent)| {
            agent["archivedAt"].is_null()
                && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                    == Some("supervised")
                && (id.as_str() == root_id || is_ancestor(&host.state, id, root_id))
                && (agent.pointer("/lineage/managedBy").and_then(Value::as_str) == Some("agent")
                    || execution::ExecutionState::from_agent(agent).owner
                        == execution::Ownership::Agent)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut changed = Vec::new();
    for id in ids {
        if let Some(agent) = host.state.agents.get_mut(&id) {
            execution::promote_to_user(agent, reason);
            changed.push(id);
        }
    }
    for id in changed {
        host.update_agent(&id);
    }
}

pub(crate) fn on_dismiss_collaboration(
    host: &mut Host,
    agent_id: &str,
    was_collaboration_stopped: bool,
) -> Vec<String> {
    host.state.inbox.remove(agent_id);
    host.orch.inbox_retry.remove(agent_id);
    if let Some(lineage) = host
        .state
        .agents
        .get_mut(agent_id)
        .and_then(|a| a["lineage"].as_object_mut())
    {
        lineage.remove("deferredParentNotification");
        lineage.remove("deferredReply");
    }
    if !was_collaboration_stopped {
        return Vec::new();
    }
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut changed = Vec::new();
    for desc_id in descendants {
        let had_inbox = host
            .state
            .inbox
            .remove(&desc_id)
            .is_some_and(|q| !q.is_empty());
        host.orch.inbox_retry.remove(&desc_id);
        let cleared_deferred = host
            .state
            .agents
            .get_mut(&desc_id)
            .and_then(|a| a["lineage"].as_object_mut())
            .is_some_and(|lineage| {
                let a = lineage.remove("deferredParentNotification").is_some();
                let b = lineage.remove("deferredReply").is_some();
                a || b
            });
        if had_inbox || cleared_deferred {
            changed.push(desc_id);
        }
    }
    changed
}

pub(crate) fn on_parent_cancel(host: &mut Host, agent_id: &str) -> Vec<String> {
    let root = root_of(&host.state, agent_id);
    promote_subtree_ownership(host, agent_id, "parent_canceled");
    operation::cancel_queued_operations_for_target(&mut host.state, agent_id);
    if agent_id == root {
        let has_children = host.state.agents.values().any(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/rootAgentId").and_then(Value::as_str) == Some(root.as_str())
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && a["id"].as_str() != Some(root.as_str())
        }) || has_pending_worker_spawns_for_root(host, &root);
        if has_children && let Some(root_agent) = host.state.agents.get_mut(&root) {
            root_agent["collaborationStopped"] = json!(true);
        }
    }
    let all_descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut force_canceled = Vec::new();
    for child_id in all_descendants {
        operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
        let (is_active, waiting_human) =
            host.state
                .agents
                .get(&child_id)
                .map_or((false, false), |a| {
                    let active = matches!(a["status"].as_str(), Some("running" | "initializing"));
                    let waiting = a["pendingPermissions"]
                        .as_array()
                        .is_some_and(|p| !p.is_empty());
                    (active, waiting)
                });
        if is_active {
            if let Some(child) = host.state.agents.get_mut(&child_id) {
                execution::mark_canceled_by_parent(child);
            }
            if waiting_human {
                host.drop_session(&child_id);
                if host.finished(&child_id, &Outcome::Canceled).is_some() {
                    force_canceled.push(child_id.clone());
                }
            } else if host.cancel_single(&child_id) {
                force_canceled.push(child_id.clone());
            }
            host.update_agent(&child_id);
        }
    }
    host.notify_worker_waiters();
    force_canceled
}

pub(crate) fn on_parent_archive(host: &mut Host, agent_id: &str) -> Vec<String> {
    promote_subtree_ownership(host, agent_id, "parent_archived");
    let children: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let at = now();
    host.state.inbox.remove(agent_id);
    operation::cancel_queued_operations_for_target(&mut host.state, agent_id);
    for child_id in &children {
        host.state.inbox.remove(child_id);
        operation::cancel_queued_operations_for_target(&mut host.state, child_id);
        if let Some(child) = host.state.agents.get_mut(child_id) {
            host.orch.settling_workers.remove(child_id);
            child["archivedAt"] = at.clone();
            child["status"] = json!("idle");
            child["pendingPermissions"] = json!([]);
            execution::mark_archived(child);
            if let Some(obj) = child.as_object_mut() {
                obj.remove("turnStartedAt");
                obj.remove("timeoutBaseAt");
            }
        }
        host.drop_session(child_id);
        remove_review_diff_artifact(&host.home, child_id);
    }
    for child_id in &children {
        host.update_agent(child_id);
    }
    children
}
