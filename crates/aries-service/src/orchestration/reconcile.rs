use super::{
    delivery_finish::{drain_worker_queue, maybe_release_deferred_parent_notification},
    settlement::on_finished,
    timeouts::enforce_worker_timeouts,
    tree::{AgentIndex, ancestors_to_root, is_collaboration_stopped, is_notifying_worker, root_of},
    wake::maybe_flush_inbox,
};
use crate::{
    host::{Host, Shared},
    provider::Outcome,
};
use serde_json::{Value, json};
use std::time::Instant;

pub(crate) fn reconcile_inboxes(shared: &Shared) {
    crate::schedule::enforce_run_timeouts(shared);
    enforce_worker_timeouts(shared);
    crate::limits::tick(shared);
    let (deferred_workers, settling_workers, due_parents, queued_workers): (
        Vec<String>,
        Vec<String>,
        Vec<String>,
        Vec<String>,
    ) = {
        let mut host = shared.borrow_mut();
        host.keepalive_waiting_parents();
        let mut settling = Vec::new();
        let mut already_delivered = Vec::new();
        for (id, agent) in &host.state.agents {
            if agent["archivedAt"].is_null()
                && matches!(agent["status"].as_str(), Some("idle" | "error"))
                && agent.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                && !host.orch.settling_workers.contains(id)
            {
                let delivered = is_notifying_worker(agent)
                    && host.state.inbox.values().flatten().any(|delivery| {
                        delivery["workerId"].as_str() == Some(id.as_str())
                            && delivery["delivery"] != "queued"
                    });
                if delivered {
                    already_delivered.push(id.clone());
                } else {
                    settling.push(id.clone());
                }
            }
        }
        let had_already_delivered = !already_delivered.is_empty();
        for id in already_delivered {
            host.orch.settling_workers.remove(&id);
            if let Some(lineage) = host
                .state
                .agents
                .get_mut(&id)
                .and_then(|agent| agent["lineage"].as_object_mut())
            {
                lineage.remove("settling");
            }
        }
        if had_already_delivered {
            let _ = host.persist();
        }
        let index = AgentIndex::build(&host.state);
        let deferred: Vec<String> = host
            .state
            .agents
            .iter()
            .filter(|(id, a)| {
                a["archivedAt"].is_null()
                    && a["status"] == "idle"
                    && is_notifying_worker(a)
                    && a.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                    && a.pointer("/lineage/deferredParentNotification")
                        .and_then(Value::as_bool)
                        == Some(true)
                    && !is_collaboration_stopped(&host.state, id)
                    && !index.has_active_notifying_subtree(&host.state, id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let now = Instant::now();
        let parents: Vec<String> = if host.state.inbox.is_empty() {
            Vec::new()
        } else {
            host.state
                .inbox
                .iter()
                .filter(|(parent_id, items)| {
                    !items.is_empty()
                        && host
                            .orch
                            .inbox_retry
                            .get(*parent_id)
                            .is_none_or(|(_, next_at)| now >= *next_at)
                })
                .map(|(parent_id, _)| parent_id.clone())
                .collect()
        };
        let queued: Vec<String> = host
            .state
            .worker_queues
            .iter()
            .filter(|(wid, items)| {
                !items.is_empty()
                    && host.state.agents.get(*wid).is_some_and(|w| {
                        w["archivedAt"].is_null()
                            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                            && !is_collaboration_stopped(&host.state, wid)
                    })
            })
            .map(|(wid, _)| wid.clone())
            .collect();
        (deferred, settling, parents, queued)
    };
    for worker_id in settling_workers {
        let (outcome, reply) = {
            let mut host = shared.borrow_mut();
            let Some(worker) = host.state.agents.get(&worker_id).cloned() else {
                continue;
            };
            let outcome = match worker.pointer("/lineage/outcome").and_then(Value::as_str) {
                Some("failed") => Outcome::failed(
                    worker
                        .pointer("/lineage/interruptedReason")
                        .and_then(Value::as_str)
                        .unwrap_or("Worker failed while settling")
                        .to_owned(),
                ),
                Some("canceled") => Outcome::Canceled,
                _ => Outcome::Completed,
            };
            let reply = host
                .timeline(&worker_id)
                .ok()
                .and_then(|timeline| timeline.last_turn_reply());
            (outcome, reply)
        };
        on_finished(shared, &worker_id, &outcome, reply.as_deref());
    }
    for worker_id in deferred_workers {
        maybe_release_deferred_parent_notification(shared, &worker_id);
    }
    for worker_id in queued_workers {
        drain_worker_queue(shared, &worker_id);
    }
    for parent_id in due_parents {
        maybe_flush_inbox(shared, &parent_id);
    }
}

pub(crate) fn on_human_message(host: &mut Host, agent_id: &str) -> Option<String> {
    let root = root_of(&host.state, agent_id);
    let chain = ancestors_to_root(&host.state, agent_id);
    host.orch.inbox_retry.remove(agent_id);
    host.orch.inbox_retry.remove(&root);
    if agent_id == root
        && let Some(root_agent) = host.state.agents.get_mut(&root)
    {
        if root_agent["collaborationStopped"] == true {
            root_agent["collaborationStopped"] = json!(false);
        }
        if root_agent["subtreeStopped"] == true {
            root_agent["subtreeStopped"] = json!(false);
        }
        if root_agent["consecutiveWorkerFailures"]
            .as_u64()
            .unwrap_or(0)
            > 0
        {
            root_agent["consecutiveWorkerFailures"] = json!(0);
        }
    } else {
        for anc_id in chain.iter().skip(1) {
            if let Some(anc) = host.state.agents.get_mut(anc_id)
                && anc["subtreeStopped"] == true
            {
                anc["subtreeStopped"] = json!(false);
            }
        }
    }
    let agent = host.state.agents.get_mut(agent_id)?;
    if let Some(fields) = agent.as_object_mut() {
        fields.remove("peerRounds");
    }
    if agent["collaborationStopped"] == true {
        agent["collaborationStopped"] = json!(false);
    }
    if agent["subtreeStopped"] == true {
        agent["subtreeStopped"] = json!(false);
    }
    if agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) > 0 {
        agent["consecutiveWorkerFailures"] = json!(0);
    }
    let pending = agent["pendingHandoff"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if pending.is_some() {
        agent["pendingHandoff"] = Value::Null;
    }
    pending
}
