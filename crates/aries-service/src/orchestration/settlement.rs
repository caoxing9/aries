use super::{
    board::{remove_review_diff_artifact, scan_run_dir_artifacts},
    delivery,
    delivery_finish::finish_worker_delivery,
    execution, now, operation,
    teardown::promote_subtree_ownership,
    tree::{
        AgentIndex, can_auto_wake_from_workers, has_active_notifying_subtree,
        is_collaboration_stopped, is_notifying_worker,
    },
    truncate_chars,
    wiring::can_orchestrate_in,
};
use crate::{
    git,
    host::{Host, Shared},
    provider::{self, Outcome},
    state::id,
};
use serde_json::{Value, json};

pub(crate) fn refresh_unapplied_direct_workers(host: &mut Host, parent_id: &str) {
    let children: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(_, child)| {
            if !child["archivedAt"].is_null()
                || child.pointer("/lineage/visibility").and_then(Value::as_str)
                    != Some("supervised")
                || child
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    != Some(parent_id)
                || matches!(child["status"].as_str(), Some("running" | "initializing"))
                || child.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
            {
                return false;
            }
            let settled = child["lineage"]["appliedAt"].is_string()
                || child["lineage"]["settledAt"].is_string()
                || child["lineage"]["worktreeRemoved"] == true;
            if settled {
                return false;
            }
            let has_diff = child["lineage"]["diffStat"]["files"]
                .as_array()
                .is_some_and(|f| !f.is_empty())
                || child["lineage"]["diffStat"]["additions"]
                    .as_u64()
                    .unwrap_or(0)
                    > 0
                || child["lineage"]["diffStat"]["deletions"]
                    .as_u64()
                    .unwrap_or(0)
                    > 0;
            let has_artifacts = child["lineage"]["artifacts"]
                .as_array()
                .is_some_and(|a| !a.is_empty());
            has_diff || has_artifacts
        })
        .map(|(id, _)| id.clone())
        .collect();
    for child_id in children {
        host.update_agent(&child_id);
    }
}

pub(super) fn can_manage_mention(host: &Host, parent_id: &str) -> bool {
    let Some(parent) = host.state.agents.get(parent_id) else {
        return false;
    };
    let Ok(config) = crate::config::read(&host.home) else {
        return false;
    };
    let provider_id = parent["provider"].as_str().unwrap_or_default();
    let settings = &config["providers"][provider_id];
    let Some(family) = provider::family(provider_id, settings) else {
        return false;
    };
    let mode = parent["currentModeId"].as_str().unwrap_or("default");
    settings["enabled"] != false
        && provider::mode_rank(family, mode) >= 2
        && parent["agentToken"]
            .as_str()
            .is_some_and(|token| !token.is_empty())
        && can_orchestrate_in(Some(&host.home), &host.state, parent_id)
        && can_auto_wake_from_workers(&host.state, parent_id)
}

pub(super) fn return_mentions_to_user(host: &mut Host, batch: &mut [Value]) {
    for delivery in batch {
        if !delivery["mentionTask"].is_string() || delivery["managedBy"] != "agent" {
            continue;
        }
        delivery["managedBy"] = json!("user");
        if let Some(worker_id) = delivery["workerId"].as_str()
            && let Some(worker) = host.state.agents.get_mut(worker_id)
        {
            execution::promote_to_user(worker, "mention_delivery_failed");
            host.update_agent(worker_id);
        }
    }
}

enum RecoveryResult {
    NotApplicable,
    Continued,
    Failed,
}

fn try_recover_policy_interruption(shared: &Shared, agent_id: &str) -> RecoveryResult {
    let interruption = {
        let mut host = shared.borrow_mut();
        let Some(agent) = host.state.agents.get(agent_id) else {
            return RecoveryResult::NotApplicable;
        };
        if agent.pointer("/lineage/visibility").and_then(Value::as_str) != Some("supervised")
            || !matches!(
                agent.pointer("/lineage/role").and_then(Value::as_str),
                Some("reviewer" | "side")
            )
            || agent
                .pointer("/lineage/canceledByParent")
                .and_then(Value::as_bool)
                == Some(true)
            || is_collaboration_stopped(&host.state, agent_id)
            || has_active_notifying_subtree(&host.state, agent_id)
        {
            return RecoveryResult::NotApplicable;
        }
        host.timeline(agent_id)
            .ok()
            .and_then(|timeline| timeline.last_turn_interruption_detail())
    };
    let Some(interruption) = interruption else {
        return RecoveryResult::NotApplicable;
    };

    let mut host = shared.borrow_mut();
    let attempt = {
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return RecoveryResult::NotApplicable;
        };
        if !execution::begin_recovery(agent, &interruption) {
            return RecoveryResult::NotApplicable;
        }
        agent["execution"]["recoveryAttempts"].clone()
    };
    let _ = host.persist();
    let message_id = id();
    let prompt = execution::recovery_prompt(&interruption);
    let input = json!({
        "orchestration": {
            "kind": "execution_recovery",
            "reason": "policy_denied",
            "attempt": attempt,
        }
    });
    match crate::host::send_turn(
        shared,
        &mut host,
        agent_id,
        &prompt,
        None,
        Some("orchestration"),
        &json!(message_id),
        &input,
    ) {
        Ok(_) => {
            operation::advance_target_message(&mut host.state, agent_id, &message_id);
            let _ = host.persist();
            RecoveryResult::Continued
        }
        Err(error) => {
            if let Some(agent) = host.state.agents.get_mut(agent_id) {
                execution::finish_turn(agent, &Outcome::failed(error), None);
            }
            let _ = host.persist();
            RecoveryResult::Failed
        }
    }
}

pub(crate) fn on_finished(shared: &Shared, agent_id: &str, outcome: &Outcome, reply: Option<&str>) {
    on_finished_with_interruption(shared, agent_id, outcome, reply, None);
}

pub(super) fn on_finished_with_interruption(
    shared: &Shared,
    agent_id: &str,
    outcome: &Outcome,
    reply: Option<&str>,
    forced_interruption: Option<crate::timeline::TurnInterruption>,
) {
    if forced_interruption.is_none() && matches!(outcome, Outcome::Completed) {
        match try_recover_policy_interruption(shared, agent_id) {
            RecoveryResult::Continued | RecoveryResult::Failed => return,
            RecoveryResult::NotApplicable => {}
        }
    }
    if matches!(outcome, Outcome::Failed { .. }) {
        let mut host = shared.borrow_mut();
        let stranded = host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|agent| agent["continueAt"].is_null());
        if stranded {
            promote_subtree_ownership(&mut host, agent_id, "parent_failed");
        }
        let _ = host.persist();
    }
    let defer_to_own_subtree = {
        let host = shared.borrow();
        let index = AgentIndex::build(&host.state);
        forced_interruption.is_none()
            && matches!(outcome, Outcome::Completed)
            && index.has_active_notifying_subtree(&host.state, agent_id)
    };
    super::followup::on_peer_finished(shared, agent_id, outcome, reply, defer_to_own_subtree);
    let (
        notify_parent,
        parent_id,
        canceled_by_parent,
        active_op_id,
        failure_info,
        worktree_info,
        run_dir_info,
        worker_summary,
    ) = {
        let mut host = shared.borrow_mut();
        let (parent_stranded, user_mention_escalated) = {
            let index = AgentIndex::build(&host.state);
            let stranded = host
                .state
                .agents
                .get(agent_id)
                .and_then(|worker| {
                    worker
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                })
                .and_then(|parent_id| host.state.agents.get(parent_id))
                .map(|parent| {
                    parent["collaborationStopped"] == true
                        || (parent["status"] == "error" && parent["continueAt"].is_null())
                })
                .unwrap_or(false);
            let escalated = host.state.agents.get(agent_id).is_some_and(|agent| {
                execution::user_mention_escalated_with_index(agent, &host.state, &index)
            });
            (stranded, escalated)
        };
        let active_op_id = (!defer_to_own_subtree)
            .then(|| operation::active_operation_for_target(&host.state, agent_id))
            .flatten();
        let op_notify_override = active_op_id
            .as_deref()
            .and_then(|oid| host.state.operations.get(oid))
            .and_then(|op| op["notifyParent"].as_bool());
        let (interruption, scoped_reply, tool_summary) = if !defer_to_own_subtree {
            match host.timeline(agent_id) {
                Ok(tl) => {
                    let intr = forced_interruption.or_else(|| {
                        matches!(outcome, Outcome::Completed)
                            .then(|| tl.last_turn_interruption_detail())
                            .flatten()
                    });
                    let summary = tl.turn_tool_summary(None);
                    (intr, reply.map(str::to_owned), Some(summary))
                }
                Err(_) => (forced_interruption, reply.map(str::to_owned), None),
            }
        } else {
            (None, reply.map(str::to_owned), None)
        };
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return;
        };
        let parent_id = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let effective_notify = op_notify_override.unwrap_or_else(|| is_notifying_worker(agent));
        let notify_parent = effective_notify && parent_id.is_some() && !defer_to_own_subtree;
        let mut persisted_defer = false;
        if defer_to_own_subtree && is_notifying_worker(agent) {
            execution::mark_deferred_parent(
                agent,
                &truncate_chars(scoped_reply.as_deref().unwrap_or_default().trim(), 6000),
            );
            persisted_defer = true;
        }
        let canceled_by_parent = agent
            .pointer("/lineage/canceledByParent")
            .and_then(Value::as_bool)
            == Some(true);
        if canceled_by_parent && let Some(lineage) = agent["lineage"].as_object_mut() {
            lineage.remove("canceledByParent");
        }
        let wt = (!defer_to_own_subtree)
            .then(|| {
                agent
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|d| !d.is_empty())
                    .map(|dir| {
                        (
                            dir.to_owned(),
                            agent
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    })
            })
            .flatten();
        let run_dir = (!defer_to_own_subtree
            && agent.pointer("/lineage/isolation").and_then(Value::as_str) == Some("isolated-dir"))
        .then(|| {
            agent
                .pointer("/lineage/runDir")
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
                .map(str::to_owned)
        })
        .flatten();
        let status = match outcome {
            Outcome::Completed if interruption.is_some() => "interrupted",
            Outcome::Completed => "completed",
            Outcome::Canceled => "canceled",
            Outcome::Failed { .. } => "failed",
        };
        let failure_info = operation::classify_failure(
            outcome,
            interruption.as_ref(),
            agent["continueAt"].as_str(),
        );
        let error = interruption
            .as_ref()
            .map(|detail| detail.message.clone())
            .or_else(|| outcome.failure_message().map(str::to_owned));
        if defer_to_own_subtree {
            execution::mark_waiting(agent);
        } else {
            execution::finish_turn(agent, outcome, interruption.as_ref());
        }
        let full_reply_text = scoped_reply.as_deref().unwrap_or_default().trim();
        let (reply_preview, reply_total_chars, reply_truncated, _) =
            operation::slice_chars(full_reply_text, 0, 6000);
        let ts = now();
        let mut summary = json!({
            "id": id(),
            "kind": "worker",
            "workerId": agent_id,
            "provider": agent["provider"],
            "model": agent["model"],
            "role": agent.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
            "label": agent.pointer("/lineage/label").cloned().unwrap_or_else(|| agent["title"].clone()),
            "isolation": agent.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
            "managedBy": agent.pointer("/lineage/managedBy").cloned().unwrap_or_else(|| json!("user")),
            "mentionTask": agent["lineage"]["mentionTask"],
            "wakeGroupId": agent.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
            "worktreeDir": agent.pointer("/lineage/worktreeDir").cloned().unwrap_or(Value::Null),
            "worktreeBranch": agent.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
            "runDir": agent.pointer("/lineage/runDir").cloned().unwrap_or(Value::Null),
            "status": status,
            "error": error,
            "execution": agent["execution"],
            "workerState": execution::worker_projection_with_context(
                agent,
                parent_stranded,
                user_mention_escalated,
                false,
            ),
            "reply": reply_preview,
            "replyTotalChars": reply_total_chars,
            "replyTruncated": reply_truncated,
            "at": ts,
        });
        if let Some(ref oid) = active_op_id {
            summary["operationId"] = json!(oid);
        }
        if let Some(ref fail) = failure_info {
            summary["failure"] = fail.to_value(ts);
        }
        if let Some(ref ts_val) = tool_summary
            && ts_val["totalCalls"].as_u64().unwrap_or(0) > 0
        {
            summary["toolSummary"] = ts_val.clone();
        }
        let reviewing = agent["reviewScope"].is_array();
        if reviewing {
            remove_review_diff_artifact(&host.home, agent_id);
            if status != "completed" {
                host.orch
                    .review_patches
                    .retain(|(worker, ..)| worker != agent_id);
            }
        }
        if reviewing || interruption.is_some() || persisted_defer {
            let _ = host.persist();
            host.update_agent(agent_id);
        }
        (
            notify_parent,
            parent_id,
            canceled_by_parent,
            active_op_id,
            failure_info,
            wt,
            run_dir,
            summary,
        )
    };

    if let Some((wt_dir, base_sha)) = worktree_info {
        if notify_parent || active_op_id.is_some() {
            let mut host = shared.borrow_mut();
            if notify_parent {
                if let Some(worker) = host.state.agents.get_mut(agent_id) {
                    execution::mark_settling(worker);
                }
                host.orch.settling_workers.insert(agent_id.to_owned());
            }
            if let Some(ref oid) = active_op_id {
                operation::mark_settling(&mut host.state, oid);
            }
            let _ = host.persist();
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let diff = git::diff_summary(&wt_dir, base_sha.as_deref()).await;
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id)
                    && let Some(diff) = diff.clone()
                {
                    delivery::set_diff_stat(worker, diff.clone());
                    let empty = diff["files"].as_array().is_none_or(Vec::is_empty)
                        && diff["additions"].as_u64().unwrap_or(0) == 0
                        && diff["deletions"].as_u64().unwrap_or(0) == 0;
                    if empty && worker["lineage"]["appliedAt"].is_null() {
                        delivery::mark_settled(worker, "empty", false);
                    } else if !empty && worker["lineage"]["settledReason"] == "empty" {
                        delivery::undo_settlement(worker);
                    }
                }
                if let Some(diff) = diff {
                    host.update_agent(&worker_id);
                    delivery["diffStat"] = diff;
                }
            }
            finish_worker_delivery(
                &shared,
                &worker_id,
                notify_parent,
                parent_id,
                canceled_by_parent,
                active_op_id,
                failure_info,
                delivery,
            );
        });
    } else if let Some(run_dir) = run_dir_info {
        if notify_parent || active_op_id.is_some() {
            let mut host = shared.borrow_mut();
            if notify_parent {
                if let Some(worker) = host.state.agents.get_mut(agent_id) {
                    execution::mark_settling(worker);
                }
                host.orch.settling_workers.insert(agent_id.to_owned());
            }
            if let Some(ref oid) = active_op_id {
                operation::mark_settling(&mut host.state, oid);
            }
            let _ = host.persist();
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let scan_path = std::path::PathBuf::from(&run_dir);
            let artifacts = tokio::task::spawn_blocking(move || scan_run_dir_artifacts(&scan_path))
                .await
                .unwrap_or_default();
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    delivery::set_artifacts(worker, json!(artifacts));
                }
                host.update_agent(&worker_id);
                if !artifacts.is_empty() {
                    delivery["artifacts"] = json!(artifacts);
                }
            }
            finish_worker_delivery(
                &shared,
                &worker_id,
                notify_parent,
                parent_id,
                canceled_by_parent,
                active_op_id,
                failure_info,
                delivery,
            );
        });
    } else {
        finish_worker_delivery(
            shared,
            agent_id,
            notify_parent,
            parent_id,
            canceled_by_parent,
            active_op_id,
            failure_info,
            worker_summary,
        );
    }
}
