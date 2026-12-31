use super::{
    Limits, MAX_INBOX_PER_PARENT, execution, inbox, now, operation,
    settlement::{on_finished, refresh_unapplied_direct_workers},
    teardown::{promote_subtree_ownership, teardown_automation_children},
    tree::{
        AgentIndex, has_active_notifying_subtree, is_collaboration_stopped, is_notifying_worker,
        root_of,
    },
    truncate_chars,
    wake::maybe_flush_inbox,
};
use crate::{
    host::{self, Shared},
    provider::Outcome,
    state::id,
};
use serde_json::{Value, json};

fn clear_settling(host: &mut host::Host, worker_id: &str) -> bool {
    let mut cleared = host.orch.settling_workers.remove(worker_id);
    if let Some(worker) = host.state.agents.get_mut(worker_id) {
        cleared |= worker["lineage"]["settling"] == true;
        execution::clear_settling(worker);
    }
    if cleared {
        host.update_agent(worker_id);
    }
    cleared
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish_worker_delivery(
    shared: &Shared,
    agent_id: &str,
    notify_parent: bool,
    mut parent_id: Option<String>,
    canceled_by_parent: bool,
    active_op_id: Option<String>,
    failure_info: Option<operation::FailureInfo>,
    delivery: Value,
) {
    if let Some(ref oid) = active_op_id {
        let mut host = shared.borrow_mut();
        let op_phase = match delivery["status"].as_str() {
            Some("interrupted") => operation::OperationPhase::Interrupted,
            Some("failed") => operation::OperationPhase::Failed,
            Some("canceled") => operation::OperationPhase::Canceled,
            _ => operation::OperationPhase::Completed,
        };
        operation::finish_operation(
            &mut host.state,
            oid,
            op_phase,
            failure_info.as_ref(),
            delivery["reply"].as_str().unwrap_or_default(),
            delivery["replyTotalChars"].as_u64().unwrap_or(0) as usize,
            delivery["replyTruncated"] == true,
            delivery.get("toolSummary").cloned(),
            delivery.get("diffStat").cloned(),
            delivery.get("artifacts").cloned(),
        );
        let _ = host.persist();
    }

    if notify_parent && let Some(parent_id) = parent_id.take() {
        let failed = delivery["status"] == "failed";
        let interrupted = delivery["status"] == "interrupted";
        let canceled = delivery["status"] == "canceled";
        let (breaker_active, parent_stopped, canceled_children, nested_escalation) = {
            let mut host = shared.borrow_mut();
            let settling_cleared = clear_settling(&mut host, agent_id);
            let cleared_deferred = host
                .state
                .agents
                .get_mut(agent_id)
                .and_then(|a| a["lineage"].as_object_mut())
                .is_some_and(|lineage| {
                    let a = lineage.remove("deferredParentNotification").is_some();
                    let b = lineage.remove("deferredReply").is_some();
                    a || b
                });
            let exists = host
                .state
                .agents
                .get(&parent_id)
                .is_some_and(|p| p["archivedAt"].is_null());
            if !exists {
                if cleared_deferred || settling_cleared {
                    let _ = host.persist();
                }
                host.notify_worker_waiters();
                return;
            }
            let root = root_of(&host.state, &parent_id);
            let parent_stopped = is_collaboration_stopped(&host.state, &parent_id)
                || host
                    .state
                    .agents
                    .get(&parent_id)
                    .is_some_and(|p| p["status"] == "error");
            if !canceled || (!parent_stopped && !canceled_by_parent) {
                let queue = host.state.inbox.entry(parent_id.clone()).or_default();
                let _ = inbox::enqueue_delivery(queue, delivery, MAX_INBOX_PER_PARENT);
            }
            let failure_limit = Limits::at(Some(&host.home)).failures;
            let mut breaker_active = false;
            let mut just_tripped = false;
            if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                if failed {
                    let prev = parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0);
                    let count = prev.saturating_add(1);
                    parent["workerFailureLimit"] = json!(failure_limit);
                    parent["consecutiveWorkerFailures"] = json!(count);
                    if count >= failure_limit {
                        breaker_active = true;
                        just_tripped = prev < failure_limit;
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                    }
                } else if !canceled && !interrupted {
                    parent["consecutiveWorkerFailures"] = json!(0);
                }
            }
            let mut canceled_children: Vec<String> = Vec::new();
            let mut nested_escalation: Option<(String, Value)> = None;
            if just_tripped {
                promote_subtree_ownership(&mut host, &parent_id, "circuit_breaker");
                let msg = format!(
                    "Worker circuit breaker paused automatic wakeups after {failure_limit} consecutive failures. Review worker logs or resume collaboration."
                );
                let _ = host.append(
                    &parent_id,
                    json!({
                        "type": "notification",
                        "message": msg,
                    }),
                );
                let is_scheduled_root = host
                    .state
                    .agents
                    .get(&parent_id)
                    .and_then(|p| p.pointer("/labels/aries.schedule-id"))
                    .is_some_and(|v| !v.is_null());
                if is_scheduled_root {
                    crate::schedule::fail_run(&mut host, &parent_id, &msg);
                    canceled_children = teardown_automation_children(&mut host, &parent_id, true);
                    let root_active = host.state.agents.get(&parent_id).is_some_and(|p| {
                        matches!(p["status"].as_str(), Some("running" | "initializing"))
                    });
                    if root_active {
                        host.drop_session(&parent_id);
                        let outcome =
                            Outcome::failed_with(crate::provider::FailureKind::Fatal, msg.clone());
                        let _ = host.finished(&parent_id, &outcome);
                    } else if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                        parent["status"] = json!("error");
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                        parent["updatedAt"] = now();
                        let outcome = Outcome::failed(msg.clone());
                        execution::finish_turn(parent, &outcome, None);
                    }
                } else if let Some(parent_snapshot) = host.state.agents.get(&parent_id).cloned()
                    && is_notifying_worker(&parent_snapshot)
                    && let Some(grandparent_id) = parent_snapshot
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                {
                    canceled_children = teardown_automation_children(&mut host, &parent_id, true);
                    let parent_active = matches!(
                        parent_snapshot["status"].as_str(),
                        Some("running" | "initializing")
                    );
                    if parent_active {
                        host.drop_session(&parent_id);
                        let outcome =
                            Outcome::failed_with(crate::provider::FailureKind::Fatal, msg.clone());
                        let _ = host.finished(&parent_id, &outcome);
                    } else if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                        parent["status"] = json!("error");
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                        parent["updatedAt"] = now();
                        let outcome = Outcome::failed(msg.clone());
                        execution::finish_turn(parent, &outcome, None);
                    }
                    let escalated = json!({
                        "id": id(),
                        "workerId": parent_id,
                        "provider": parent_snapshot["provider"],
                        "model": parent_snapshot["model"],
                        "role": parent_snapshot.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
                        "label": parent_snapshot.pointer("/lineage/label").cloned().unwrap_or_else(|| parent_snapshot["title"].clone()),
                        "isolation": parent_snapshot.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
                        "wakeGroupId": parent_snapshot.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
                        "worktreeDir": parent_snapshot.pointer("/lineage/worktreeDir").cloned().unwrap_or(Value::Null),
                        "worktreeBranch": parent_snapshot.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
                        "runDir": parent_snapshot.pointer("/lineage/runDir").cloned().unwrap_or(Value::Null),
                        "status": "failed",
                        "error": msg,
                        "reply": "",
                        "at": now(),
                    });
                    nested_escalation = Some((grandparent_id, escalated));
                }
                if let Some(note) = crate::push::note_of(
                    &host.state,
                    &parent_id,
                    aries_push::Kind::Failed,
                    msg,
                    None,
                ) {
                    host.push.note_now(note);
                }
            }
            let _ = host.persist();
            host.update_agent(&parent_id);
            if root != parent_id {
                host.update_agent(&root);
            }
            host.notify_worker_waiters();
            (
                breaker_active,
                parent_stopped,
                canceled_children,
                nested_escalation,
            )
        };
        for child_id in canceled_children {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some((grandparent_id, escalated)) = nested_escalation {
            finish_worker_delivery(
                shared,
                &parent_id,
                true,
                Some(grandparent_id),
                false,
                None,
                None,
                escalated,
            );
        }
        drain_worker_queue_inner(shared, agent_id, canceled_by_parent);
        if !breaker_active && !parent_stopped {
            maybe_flush_inbox(shared, &parent_id);
        }
        {
            let mut host = shared.borrow_mut();
            let parent_idle =
                host.state.agents.get(&parent_id).is_some_and(|p| {
                    !matches!(p["status"].as_str(), Some("running" | "initializing"))
                });
            let inbox_empty = host.state.inbox.get(&parent_id).is_none_or(Vec::is_empty);
            let waiting_none = AgentIndex::build(&host.state)
                .active_notifying_workers(&host.state, &parent_id)
                == 0;
            if parent_idle && inbox_empty && waiting_none {
                refresh_unapplied_direct_workers(&mut host, &parent_id);
            }
        }
    } else {
        let mut host = shared.borrow_mut();
        if clear_settling(&mut host, agent_id) || parent_id.is_none() {
            let _ = host.persist();
        }
        host.notify_worker_waiters();
        drop(host);
        drain_worker_queue_inner(shared, agent_id, canceled_by_parent);
    }

    if let Some(parent_id) = parent_id {
        {
            let mut host = shared.borrow_mut();
            let root = root_of(&host.state, &parent_id);
            host.update_agent(&parent_id);
            if root != parent_id {
                host.update_agent(&root);
            }
            host.notify_worker_waiters();
        }
        maybe_flush_inbox(shared, &parent_id);
    }
    maybe_flush_inbox(shared, agent_id);
    {
        let mut host = shared.borrow_mut();
        let agent_idle = host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|a| !matches!(a["status"].as_str(), Some("running" | "initializing")));
        let inbox_empty = host.state.inbox.get(agent_id).is_none_or(Vec::is_empty);
        let waiting_none =
            AgentIndex::build(&host.state).active_notifying_workers(&host.state, agent_id) == 0;
        if agent_idle && inbox_empty && waiting_none {
            refresh_unapplied_direct_workers(&mut host, agent_id);
        }
        host.notify_worker_waiters();
    }
}

pub(crate) fn drain_worker_queue(shared: &Shared, worker_id: &str) {
    drain_worker_queue_inner(shared, worker_id, false);
    let parent = shared
        .borrow()
        .state
        .agents
        .get(worker_id)
        .and_then(|w| w["lineage"]["parentAgentId"].as_str())
        .map(str::to_owned);
    if let Some(parent_id) = parent {
        maybe_flush_inbox(shared, &parent_id);
    }
}

fn drain_worker_queue_inner(shared: &Shared, worker_id: &str, canceled_by_parent: bool) {
    let mut host = shared.borrow_mut();
    let eligible = host.state.agents.get(worker_id).is_some_and(|w| {
        w["archivedAt"].is_null()
            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
            && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
            && !is_collaboration_stopped(&host.state, worker_id)
    });
    if !eligible {
        return;
    }
    let has_queued = host
        .state
        .worker_queues
        .get(worker_id)
        .is_some_and(|q| !q.is_empty());
    if !has_queued {
        host.state.worker_queues.remove(worker_id);
        return;
    }
    let head_is_interrupt = host
        .state
        .worker_queues
        .get(worker_id)
        .and_then(|q| q.first())
        .and_then(|item| item["operationId"].as_str())
        .and_then(|oid| host.state.operations.get(oid))
        .and_then(|op| op["deliveryMode"].as_str())
        == Some("interrupt");
    let last_phase = host
        .state
        .agents
        .get(worker_id)
        .map(execution::ExecutionState::from_agent)
        .map(|exec| exec.phase);
    let should_brake = match last_phase {
        Some(execution::ExecutionPhase::Failed | execution::ExecutionPhase::Interrupted) => true,
        Some(execution::ExecutionPhase::Canceled) => !canceled_by_parent && !head_is_interrupt,
        _ => false,
    };
    if should_brake {
        operation::abort_queued_followups(&mut host.state, worker_id);
        let _ = host.persist();
        operation::publish_followup(&mut host, worker_id);
        host.notify_worker_waiters();
        return;
    }
    let next_item = {
        let Some(queue) = host.state.worker_queues.get_mut(worker_id) else {
            return;
        };
        if queue.is_empty() {
            host.state.worker_queues.remove(worker_id);
            return;
        }
        let item = queue.remove(0);
        if queue.is_empty() {
            host.state.worker_queues.remove(worker_id);
        }
        item
    };
    let text = next_item["text"].as_str().unwrap_or_default().to_owned();
    let provider_prompt = next_item["providerPrompt"].as_str().map(str::to_owned);
    let op_id = next_item["operationId"].as_str().map(str::to_owned);
    let message_id = id();
    match host::send_turn(
        shared,
        &mut host,
        worker_id,
        &text,
        provider_prompt,
        None,
        &json!(message_id),
        &json!({}),
    ) {
        Ok(_) => {
            if let Some(oid) = op_id {
                operation::mark_dispatched(
                    &mut host.state,
                    &oid,
                    &message_id,
                    operation::DeliveryKind::Dispatched,
                );
            }
        }
        Err(err) => {
            if let Some(oid) = op_id {
                let fail = operation::FailureInfo {
                    reason: operation::FailureReason::ProviderError,
                    retryable: true,
                    detail: truncate_chars(&err, 240),
                    reset_at: None,
                };
                operation::finish_operation(
                    &mut host.state,
                    &oid,
                    operation::OperationPhase::Failed,
                    Some(&fail),
                    "",
                    0,
                    false,
                    None,
                    None,
                    None,
                );
                inbox::report_undispatched(&mut host.state, worker_id, &oid);
            }
            operation::abort_queued_followups(&mut host.state, worker_id);
            eprintln!("Could not dispatch queued follow-up to {worker_id}: {err}");
        }
    }
    let _ = host.persist();
    operation::publish_followup(&mut host, worker_id);
    host.notify_worker_waiters();
}

pub(crate) fn maybe_release_deferred_parent_notification(shared: &Shared, agent_id: &str) {
    let deferred_reply: Option<String> = {
        let host = shared.borrow();
        let should_release = host.state.agents.get(agent_id).is_some_and(|a| {
            a["archivedAt"].is_null()
                && a["status"] == "idle"
                && is_notifying_worker(a)
                && a.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                && a.pointer("/lineage/deferredParentNotification")
                    .and_then(Value::as_bool)
                    == Some(true)
        }) && !is_collaboration_stopped(&host.state, agent_id)
            && !has_active_notifying_subtree(&host.state, agent_id);
        if !should_release {
            return;
        }
        host.state
            .agents
            .get(agent_id)
            .and_then(|a| a.pointer("/lineage/deferredReply"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    on_finished(
        shared,
        agent_id,
        &Outcome::Completed,
        deferred_reply.as_deref(),
    );
}

pub(crate) fn on_permission_asked(shared: &Shared, agent_id: &str) {
    let parent_to_unblock = {
        let mut host = shared.borrow_mut();
        operation::mark_waiting_human(&mut host.state, agent_id);
        let _ = host.persist();
        host.notify_worker_waiters();
        host.state.agents.get(agent_id).and_then(|agent| {
            let group = agent
                .pointer("/lineage/wakeGroupId")
                .and_then(Value::as_str)
                .filter(|g| !g.is_empty())?;
            let parent_id = agent
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())?;
            let has_waiting = host.state.inbox.get(parent_id).is_some_and(|q| {
                q.iter()
                    .any(|item| item["wakeGroupId"].as_str() == Some(group))
            });
            has_waiting.then(|| parent_id.to_owned())
        })
    };
    if let Some(parent_id) = parent_to_unblock {
        maybe_flush_inbox(shared, &parent_id);
    }
}

pub(crate) fn on_permission_settled(shared: &Shared, agent_id: &str) {
    {
        let mut host = shared.borrow_mut();
        let no_pending = host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|a| a["pendingPermissions"].as_array().is_none_or(Vec::is_empty));
        if no_pending {
            operation::mark_resumed_running(&mut host.state, agent_id);
        }
        host.notify_worker_waiters();
    }
    maybe_flush_inbox(shared, agent_id);
}
