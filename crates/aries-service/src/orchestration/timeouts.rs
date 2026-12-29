use super::{
    DEFAULT_WORKER_TIMEOUT_SECS, execution, operation,
    settlement::{on_finished, on_finished_with_interruption},
    stuck,
    teardown::promote_subtree_ownership,
    tree::is_ancestor,
};
use crate::{
    host::{Host, Shared},
    provider::{FailureKind, Outcome},
    state::State,
};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

pub(crate) fn worker_timeout_secs(config: &Value, agent: &Value) -> u64 {
    if let Some(secs) = agent
        .pointer("/lineage/timeoutSecs")
        .and_then(Value::as_u64)
    {
        return secs;
    }
    if let Some(secs) = config
        .pointer("/orchestration/workerTimeoutSecs")
        .and_then(Value::as_u64)
    {
        return secs;
    }
    DEFAULT_WORKER_TIMEOUT_SECS
}

pub(crate) fn effective_worker_timeout_secs(
    home: &Path,
    config: &Value,
    state: &State,
    agent: &Value,
) -> u64 {
    let agent_id = agent["id"].as_str().unwrap_or_default();
    let policy = (!agent_id.is_empty())
        .then(|| crate::schedule::orchestration_policy_in(Some(home), state, agent_id))
        .flatten();
    let is_agent_managed =
        agent.pointer("/lineage/managedBy").and_then(Value::as_str) == Some("agent");
    let config_timeout = || {
        config
            .pointer("/orchestration/workerTimeoutSecs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_WORKER_TIMEOUT_SECS)
    };
    let Some(policy) = policy else {
        return if is_agent_managed {
            config_timeout()
        } else {
            worker_timeout_secs(config, agent)
        };
    };
    match policy.worker_timeout_secs {
        Some(0) => {
            if is_agent_managed {
                config_timeout()
            } else {
                worker_timeout_secs(config, agent)
            }
        }
        Some(explicit) => {
            if is_agent_managed {
                explicit
            } else {
                let base = worker_timeout_secs(config, agent);
                if base == 0 {
                    explicit
                } else {
                    base.min(explicit)
                }
            }
        }
        None => {
            let cap = crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS;
            let base = if is_agent_managed {
                config_timeout()
            } else {
                worker_timeout_secs(config, agent)
            };
            if base == 0 { cap } else { base.min(cap) }
        }
    }
}

pub(super) fn cancel_timed_out_subtree(host: &mut Host, worker_id: &str) -> Vec<String> {
    promote_subtree_ownership(host, worker_id, "worker_timeout");
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != worker_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, worker_id)
        })
        .map(|(id, _)| id.clone())
        .collect();

    host.state.inbox.remove(worker_id);
    host.orch.inbox_retry.remove(worker_id);
    operation::cancel_queued_operations_for_target(&mut host.state, worker_id);
    if let Some(worker) = host.state.agents.get_mut(worker_id) {
        worker["subtreeStopped"] = json!(true);
    }

    let mut canceled = Vec::new();
    for child_id in descendants {
        host.state.inbox.remove(&child_id);
        host.orch.inbox_retry.remove(&child_id);
        operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
        let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
            child["subtreeStopped"] = json!(true);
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

pub(crate) fn enforce_worker_timeouts(shared: &Shared) {
    type TimeoutBatch = (Vec<(String, stuck::LoopVerdict)>, Vec<(String, u64)>);
    let (looping, timed_out): TimeoutBatch = {
        let mut host = shared.borrow_mut();
        let mut config: Option<Value> = None;
        let mut now_utc: Option<chrono::DateTime<chrono::Utc>> = None;
        let candidates: Vec<String> = host
            .state
            .agents
            .iter()
            .filter(|(agent_id, agent)| {
                agent["archivedAt"].is_null()
                    && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                        == Some("supervised")
                    && agent["parentAgentId"].as_str().is_some()
                    && agent.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && !host.is_recovering(agent_id)
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            })
            .map(|(agent_id, _)| agent_id.clone())
            .collect();
        let mut looping_out = Vec::new();
        let mut timed_out_list = Vec::new();
        for agent_id in candidates {
            if let Ok(timeline) = host.timeline(&agent_id)
                && let Some(verdict) = stuck::detect_turn_loop(timeline)
            {
                looping_out.push((agent_id, verdict));
                continue;
            }
            let Some(agent) = host.state.agents.get(&agent_id) else {
                continue;
            };
            let config = config
                .get_or_insert_with(|| crate::config::read(&host.home).unwrap_or(Value::Null));
            let timeout_secs =
                effective_worker_timeout_secs(&host.home, config, &host.state, agent);
            if timeout_secs == 0 {
                continue;
            }
            if let Some(last_activity) = host.last_activity(&agent_id) {
                if last_activity.elapsed() >= Duration::from_secs(timeout_secs) {
                    timed_out_list.push((agent_id, timeout_secs));
                }
                continue;
            }
            let Some(anchor_str) = agent["timeoutBaseAt"]
                .as_str()
                .or_else(|| agent["turnStartedAt"].as_str())
                .or_else(|| agent["lastUserMessageAt"].as_str())
                .or_else(|| agent["createdAt"].as_str())
            else {
                continue;
            };
            let Ok(anchor) = chrono::DateTime::parse_from_rfc3339(anchor_str) else {
                continue;
            };
            let now_utc = *now_utc.get_or_insert_with(chrono::Utc::now);
            let elapsed = (now_utc - anchor.to_utc()).num_seconds();
            if elapsed >= timeout_secs as i64 {
                timed_out_list.push((agent_id, timeout_secs));
            }
        }
        (looping_out, timed_out_list)
    };

    for (worker_id, verdict) in looping {
        let (force_canceled_descendants, reply) = {
            let mut host = shared.borrow_mut();
            let still_due = host.state.agents.get(&worker_id).is_some_and(|agent| {
                agent["archivedAt"].is_null()
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            });
            if !still_due {
                continue;
            }
            operation::cancel_queued_operations_for_target(&mut host.state, &worker_id);
            let descendants: Vec<String> = host
                .state
                .agents
                .iter()
                .filter(|(id, a)| {
                    id.as_str() != worker_id
                        && a["archivedAt"].is_null()
                        && a.pointer("/lineage/visibility").and_then(Value::as_str)
                            != Some("promoted")
                        && is_ancestor(&host.state, id, &worker_id)
                })
                .map(|(id, _)| id.clone())
                .collect();
            let mut canceled_children = Vec::new();
            for child_id in descendants {
                host.state.inbox.remove(&child_id);
                host.orch.inbox_retry.remove(&child_id);
                operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
                let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
                    let active =
                        matches!(child["status"].as_str(), Some("running" | "initializing"));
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
                        canceled_children.push(child_id);
                    }
                }
            }
            host.drop_session(&worker_id);
            let reply = host.finished(&worker_id, &Outcome::Canceled);
            (canceled_children, reply)
        };
        for child_id in force_canceled_descendants {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some(reply) = reply {
            let interruption = crate::timeline::TurnInterruption {
                message: verdict.detail,
                kind: crate::timeline::InterruptionKind::ToolFailed,
            };
            on_finished_with_interruption(
                shared,
                &worker_id,
                &Outcome::Completed,
                reply.as_deref(),
                Some(interruption),
            );
        }
    }

    for (worker_id, timeout_secs) in timed_out {
        let outcome = Outcome::failed_with(
            FailureKind::Fatal,
            format!("Worker timed out after {timeout_secs}s of inactivity"),
        );
        let (force_canceled_descendants, reply) = {
            let mut host = shared.borrow_mut();
            let still_due = host.state.agents.get(&worker_id).is_some_and(|agent| {
                agent["archivedAt"].is_null()
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            });
            if !still_due {
                continue;
            }
            let descendants = cancel_timed_out_subtree(&mut host, &worker_id);
            host.drop_session(&worker_id);
            let reply = host.finished(&worker_id, &outcome);
            (descendants, reply)
        };
        for child_id in force_canceled_descendants {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some(reply) = reply {
            on_finished(shared, &worker_id, &outcome, reply.as_deref());
        }
    }
}
