use super::super::{
    delivery_finish::maybe_release_deferred_parent_notification,
    inbox, now, operation,
    settlement::on_finished,
    text,
    tree::{agent_by_token, ancestors_to_root, is_ancestor, root_of},
    wake::maybe_flush_inbox,
};
use crate::{
    host::{self, Shared, envelope},
    provider::Outcome,
};
use serde_json::{Value, json};

pub(crate) fn handle_sync(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.worker.list.request" => (|| {
            let mut host = shared.borrow_mut();
            let token_caller = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["parentAgentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit != caller
                {
                    return Err("parentAgentId does not match authenticated agent token".into());
                }
                Some(caller)
            } else {
                None
            };
            let parent_id = match &token_caller {
                Some(caller) => caller.clone(),
                None => text(request, "parentAgentId")?.to_owned(),
            };
            let filter_ids: Option<Vec<&str>> = request["workerIds"]
                .as_array()
                .map(|arr| arr.iter().filter_map(Value::as_str).collect());
            let matching_ids: Vec<String> = {
                let mut rows: Vec<(String, String)> = host
                    .state
                    .agents
                    .values()
                    .filter(|a| {
                        a["archivedAt"].is_null()
                            && (a["parentAgentId"].as_str() == Some(parent_id.as_str())
                                || a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                    == Some(parent_id.as_str()))
                    })
                    .filter(|a| {
                        filter_ids.as_ref().is_none_or(|ids| {
                            ids.is_empty() || a["id"].as_str().is_some_and(|id| ids.contains(&id))
                        })
                    })
                    .filter_map(|a| {
                        Some((
                            a["createdAt"].as_str().unwrap_or_default().to_owned(),
                            a["id"].as_str()?.to_owned(),
                        ))
                    })
                    .collect();
                rows.sort();
                rows.into_iter().map(|(_, id)| id).collect()
            };
            let mut summary = Vec::with_capacity(matching_ids.len());
            for wid in &matching_ids {
                let is_live = host.state.agents.get(wid).is_some_and(|w| {
                    matches!(w["status"].as_str(), Some("running" | "initializing"))
                });
                let activity = if is_live {
                    host.timeline(wid).ok().map(|tl| tl.current_turn_activity())
                } else {
                    None
                };
                let silent_secs = is_live
                    .then(|| host.last_activity(wid).map(|t| t.elapsed().as_secs()))
                    .flatten();
                if let Some(worker) = host.state.agents.get(wid) {
                    summary.push(operation::worker_status_projection(
                        &host.state,
                        token_caller.as_deref(),
                        worker,
                        activity,
                        silent_secs,
                    ));
                }
            }
            let matching: Vec<&Value> = matching_ids
                .iter()
                .filter_map(|wid| host.state.agents.get(wid))
                .collect();
            let workers = host::enrich_batch(&host.home, &host.state, matching);
            let pending_inbox = token_caller
                .as_deref()
                .and_then(|cid| host.state.inbox.get(cid))
                .map(|q| inbox::pending_inbox_preview(q))
                .unwrap_or_default();
            let requested_op = request["operationId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|oid| host.state.operations.get(oid))
                .filter(|op| {
                    token_caller
                        .as_deref()
                        .is_none_or(|cid| op["callerAgentId"].as_str() == Some(cid))
                })
                .cloned();
            let mut payload = json!({
                "parentAgentId": parent_id,
                "workers": workers,
                "summary": summary,
            });
            if let Some(op) = requested_op {
                payload["operation"] = op;
            }
            if !pending_inbox.is_empty() {
                payload["pendingInbox"] = json!(pending_inbox);
            }
            Ok(reply(payload))
        })(),

        "agent.worker.cancel.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let (force_canceled, pending_inbox, parent_id) = {
                let mut host = shared.borrow_mut();
                let from_token = request["token"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let mut token_caller = None;
                if let Some(ref tok) = from_token {
                    let caller = agent_by_token(&host.state, tok)?;
                    if caller == worker_id
                        || root_of(&host.state, &caller) != root_of(&host.state, &worker_id)
                        || is_ancestor(&host.state, &caller, &worker_id)
                        || !is_ancestor(&host.state, &worker_id, &caller)
                    {
                        return Err("Cannot cancel an ancestor or unrelated agent".into());
                    }
                    token_caller = Some(caller);
                }
                if !host.state.agents.contains_key(&worker_id) {
                    return Err("Unknown worker".into());
                }
                let parent_id = host.state.agents[&worker_id]["lineage"]["parentAgentId"]
                    .as_str()
                    .map(str::to_owned);
                if from_token.is_some() {
                    operation::cancel_queued_operations_for_target(&mut host.state, &worker_id);
                } else {
                    operation::abort_queued_followups(&mut host.state, &worker_id);
                }
                if from_token.is_some()
                    && let Some(worker) = host.state.agents.get_mut(&worker_id)
                {
                    crate::orchestration::execution::mark_canceled_by_parent(worker);
                }
                let canceled = host.cancel_single(&worker_id);
                let pending = token_caller
                    .as_deref()
                    .and_then(|cid| host.state.inbox.get(cid))
                    .map(|q| inbox::pending_inbox_preview(q))
                    .unwrap_or_default();
                let _ = host.persist();
                host.notify_worker_waiters();
                (canceled, pending, parent_id)
            };
            if force_canceled {
                on_finished(shared, &worker_id, &Outcome::Canceled, None);
            } else if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
            }
            let mut out = json!({
                "workerId": worker_id,
                "canceled": true,
                "next": "Cancel requested; queued follow-ups were cleared.",
            });
            if !pending_inbox.is_empty() {
                out["pendingInbox"] = json!(pending_inbox);
            }
            Ok(reply(out))
        })(),

        "agent.worker.promote.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let (out, parent_id) = {
                let mut host = shared.borrow_mut();
                host.orch.settling_workers.remove(worker_id.as_str());
                let agent = host
                    .state
                    .agents
                    .get_mut(&worker_id)
                    .ok_or("Unknown worker")?;
                let parent_id = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned);
                if !agent["lineage"].is_object() {
                    agent["lineage"] = json!({});
                }
                crate::orchestration::execution::promote_to_user(agent, "user_promoted");
                crate::orchestration::execution::clear_settling(agent);
                if let Some(lineage) = agent["lineage"].as_object_mut() {
                    lineage.insert("visibility".into(), json!("promoted"));
                    lineage.insert("notifyParent".into(), json!(false));
                    lineage.remove("wakeGroupId");
                    lineage.remove("deferredParentNotification");
                    lineage.remove("deferredReply");
                }
                agent["updatedAt"] = now();
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);
                host.notify_worker_waiters();
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
                (out, parent_id)
            };
            if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
                maybe_release_deferred_parent_notification(shared, &parent_id);
                shared.borrow_mut().update_agent(&parent_id);
            }
            Ok(reply(json!({"agent": out})))
        })(),

        "agent.inbox.resume.request" => (|| {
            let agent_id = text(request, "agentId")?.to_owned();
            {
                let mut host = shared.borrow_mut();
                if !host.state.agents.contains_key(&agent_id) {
                    return Err("Unknown agent".into());
                }
                let chain = ancestors_to_root(&host.state, &agent_id);
                let mut updated = Vec::new();
                for node_id in &chain {
                    host.orch.inbox_retry.remove(node_id);
                    if let Some(node) = host.state.agents.get_mut(node_id) {
                        let mut touched = node_id == &agent_id;
                        if node["collaborationStopped"] == true {
                            node["collaborationStopped"] = json!(false);
                            touched = true;
                        }
                        if node["subtreeStopped"] == true {
                            node["subtreeStopped"] = json!(false);
                            touched = true;
                        }
                        if node_id == &agent_id {
                            node["consecutiveWorkerFailures"] = json!(0);
                            let was_error = node["status"] == "error";
                            if node["status"] == "error" {
                                node["status"] = json!("idle");
                            }
                            if was_error {
                                crate::orchestration::execution::mark_resumed(node);
                            }
                            if matches!(
                                node["attentionReason"].as_str(),
                                Some("error" | "interrupted")
                            ) {
                                node["requiresAttention"] = json!(false);
                            }
                        }
                        if touched {
                            updated.push(node_id.clone());
                        }
                    }
                }
                host.persist().map_err(|e| e.to_string())?;
                for node_id in &updated {
                    host.update_agent(node_id);
                }
            }
            maybe_flush_inbox(shared, &agent_id);
            let host = shared.borrow();
            let pending = host.state.inbox.get(&agent_id).map_or(0, Vec::len);
            Ok(reply(
                json!({"agentId": agent_id, "remainingInbox": pending}),
            ))
        })(),

        _ => return super::super::board::handle_board_sync(shared, request),
    })
}
