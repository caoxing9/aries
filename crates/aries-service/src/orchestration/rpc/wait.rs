use super::super::{
    inbox, operation,
    settlement::refresh_unapplied_direct_workers,
    text,
    tree::{AgentIndex, agent_by_token, has_notifying_task, is_ancestor, is_notifying_worker},
    wake::maybe_flush_inbox,
};
use crate::{
    host::{Host, Shared},
    state::State,
};
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

struct WaiterGuard {
    shared: Shared,
    caller_id: String,
    active: bool,
}

impl WaiterGuard {
    fn acquire(shared: &Shared, host: &mut Host, caller_id: String) -> Self {
        *host
            .orch
            .active_waiters
            .entry(caller_id.clone())
            .or_insert(0) += 1;
        Self {
            shared: shared.clone(),
            caller_id,
            active: true,
        }
    }

    fn release(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        if let Ok(mut host) = self.shared.try_borrow_mut()
            && let Some(count) = host.orch.active_waiters.get_mut(&self.caller_id)
        {
            if *count <= 1 {
                host.orch.active_waiters.remove(&self.caller_id);
            } else {
                *count -= 1;
            }
        }
    }
}

impl Drop for WaiterGuard {
    fn drop(&mut self) {
        self.release();
    }
}

pub(super) async fn handle_wait(shared: &Shared, request: &Value) -> Result<Value, String> {
    let wake_group = request["wakeGroupId"]
        .as_str()
        .or_else(|| request["group"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let wait_all = request["all"].as_bool().unwrap_or(true);
    let timeout_secs = request["timeoutSecs"].as_u64().unwrap_or(120).clamp(1, 300);
    let mut explicit_ids: Vec<String> = Vec::new();
    if let Some(single) = request["workerId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        explicit_ids.push(single.to_owned());
    }
    if let Some(arr) = request["workerIds"].as_array() {
        for item in arr {
            if let Some(wid) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
                && !explicit_ids.iter().any(|existing| existing == wid)
            {
                explicit_ids.push(wid.to_owned());
            }
        }
    }

    let (caller, target_ids, early_empty, waiter_guard_opt, notify_opt) = {
        let mut host = shared.borrow_mut();
        let from_token = request["token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let caller = match from_token {
            Some(tok) => {
                let cid = agent_by_token(&host.state, &tok)?;
                if let Some(explicit_parent) = request["parentAgentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit_parent != cid
                {
                    return Err("parentAgentId does not match authenticated agent token".into());
                }
                cid
            }
            None => {
                let pid = text(request, "parentAgentId")?.to_owned();
                if !host.state.agents.contains_key(&pid) {
                    return Err("Unknown parent agent".into());
                }
                pid
            }
        };
        for wid in &explicit_ids {
            if !host.state.agents.contains_key(wid) {
                return Err(format!("Unknown worker '{wid}'"));
            }
            if wid == &caller || !is_ancestor(&host.state, wid, &caller) {
                return Err("Cannot wait on a worker outside your subordinate subtree".into());
            }
        }
        let mut targets = explicit_ids.clone();
        if let Some(ref group) = wake_group {
            let mut group_rows: Vec<(String, String)> = host
                .state
                .agents
                .iter()
                .filter(|(_, a)| {
                    a["archivedAt"].is_null()
                        && (a["parentAgentId"].as_str() == Some(caller.as_str())
                            || a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                == Some(caller.as_str()))
                        && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                            == Some(group.as_str())
                })
                .map(|(id, a)| {
                    (
                        a["createdAt"].as_str().unwrap_or_default().to_owned(),
                        id.clone(),
                    )
                })
                .collect();
            group_rows.sort();
            for (_, id) in group_rows {
                if !targets.iter().any(|existing| existing == &id) {
                    targets.push(id);
                }
            }
        }
        if explicit_ids.is_empty() && wake_group.is_none() {
            let unread: HashSet<String> = host
                .state
                .inbox
                .get(&caller)
                .into_iter()
                .flatten()
                .filter(|item| item["kind"] != "peer")
                .filter_map(|item| item["workerId"].as_str().map(str::to_owned))
                .collect();
            let mut auto_rows: Vec<(String, String)> = host
                .state
                .agents
                .iter()
                .filter(|(id, a)| {
                    if !a["archivedAt"].is_null()
                        || !has_notifying_task(&host.state, id, a)
                        || (a["parentAgentId"].as_str() != Some(caller.as_str())
                            && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                != Some(caller.as_str()))
                    {
                        return false;
                    }
                    let active = matches!(a["status"].as_str(), Some("running" | "initializing"))
                        || a.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                        || host
                            .state
                            .worker_queues
                            .get(id.as_str())
                            .is_some_and(|q| !q.is_empty())
                        || a["pendingPermissions"]
                            .as_array()
                            .is_some_and(|p| !p.is_empty());
                    active || unread.contains(id.as_str())
                })
                .map(|(id, a)| {
                    (
                        a["createdAt"].as_str().unwrap_or_default().to_owned(),
                        id.clone(),
                    )
                })
                .collect();
            auto_rows.sort();
            targets = auto_rows.into_iter().map(|(_, id)| id).collect();
        }
        if targets.is_empty() {
            let pending_inbox = host
                .state
                .inbox
                .get(&caller)
                .map(|q| inbox::pending_inbox_preview(q))
                .unwrap_or_default();
            let mut out = json!({
                "completed": [],
                "waitingOnHuman": [],
                "stillRunning": [],
                "timedOut": false,
                "next": "No active or unread workers to wait on.",
            });
            if !pending_inbox.is_empty() {
                out["pendingInbox"] = json!(pending_inbox);
            }
            (caller, targets, Some(out), None, None)
        } else {
            let guard = WaiterGuard::acquire(shared, &mut host, caller.clone());
            let notify = host.orch.worker_notify.clone();
            (caller, targets, None, Some(guard), Some(notify))
        }
    };
    if let Some(empty_payload) = early_empty {
        return Ok(empty_payload);
    }
    let mut waiter_guard = waiter_guard_opt.unwrap();
    let notify = notify_opt.unwrap();

    let classify_targets = |state: &State, targets: &[String]| {
        let mut completed = Vec::new();
        let mut waiting_human = Vec::new();
        let mut still_running = Vec::new();
        for wid in targets {
            let Some(worker) = state.agents.get(wid) else {
                completed.push(wid.clone());
                continue;
            };
            if !worker["archivedAt"].is_null() {
                completed.push(wid.clone());
                continue;
            }
            if worker["pendingPermissions"]
                .as_array()
                .is_some_and(|p| !p.is_empty())
            {
                waiting_human.push(wid.clone());
                continue;
            }
            let busy = matches!(worker["status"].as_str(), Some("running" | "initializing"))
                || worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                || operation::latest_operation_for_target(state, wid)
                    .and_then(|op| op["phase"].as_str())
                    == Some("settling")
                || state.worker_queues.get(wid).is_some_and(|q| !q.is_empty());
            if busy {
                still_running.push(wid.clone());
            } else {
                completed.push(wid.clone());
            }
        }
        (completed, waiting_human, still_running)
    };

    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    let mut timed_out = false;
    let (completed_ids, waiting_human_ids, still_running_ids) = loop {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let (done, completed, waiting_human, still_running) = {
            let host = shared.borrow();
            let (completed, waiting_human, still_running) =
                classify_targets(&host.state, &target_ids);
            let done = !waiting_human.is_empty()
                || (wait_all && still_running.is_empty())
                || (!wait_all && !completed.is_empty());
            (done, completed, waiting_human, still_running)
        };
        if done {
            break (completed, waiting_human, still_running);
        }
        if tokio::time::Instant::now() >= deadline {
            timed_out = true;
            break (completed, waiting_human, still_running);
        }
        tokio::select! {
            _ = notified => {}
            _ = tokio::time::sleep_until(deadline) => {
                let host = shared.borrow();
                let (completed, waiting_human, still_running) =
                    classify_targets(&host.state, &target_ids);
                let done = !waiting_human.is_empty()
                    || (wait_all && still_running.is_empty())
                    || (!wait_all && !completed.is_empty());
                timed_out = !done;
                break (completed, waiting_human, still_running);
            }
        }
    };

    let (out, has_remaining_inbox) = {
        let mut host = shared.borrow_mut();
        let mut completed_entries: Vec<Value> = Vec::with_capacity(completed_ids.len());
        let mut waiting_entries: Vec<Value> = Vec::with_capacity(waiting_human_ids.len());
        let mut running_entries: Vec<Value> = Vec::with_capacity(still_running_ids.len());
        let mut consumed_any = false;
        let mut unapplied_agent_ids: Vec<String> = Vec::new();
        let mut unapplied_user_ids: Vec<String> = Vec::new();
        let mut failed_ids: Vec<String> = Vec::new();

        for wid in &completed_ids {
            let Some(record) = host.state.agents.get(wid).cloned() else {
                completed_entries.push(json!({
                    "workerId": wid,
                    "status": "removed",
                    "phase": "canceled",
                }));
                continue;
            };
            let (raw_reply, tool_summary) = match host.timeline(wid) {
                Ok(tl) => (
                    tl.last_turn_reply().unwrap_or_default(),
                    tl.turn_tool_summary(None),
                ),
                Err(_) => (String::new(), json!({"totalCalls": 0, "failedCalls": 0})),
            };
            let (last_reply, reply_total_chars, reply_truncated, next_offset) =
                operation::slice_chars(&raw_reply, 0, 24_000);
            let latest_op = operation::latest_operation_for_target(&host.state, wid).cloned();
            let diff_stat = record
                .pointer("/lineage/diffStat")
                .filter(|v| v.is_object())
                .cloned();
            let artifacts = record
                .pointer("/lineage/artifacts")
                .filter(|v| v.is_array())
                .cloned();
            let status = record["status"].as_str().unwrap_or("idle");
            let phase = record
                .pointer("/execution/phase")
                .and_then(Value::as_str)
                .unwrap_or(status);
            let label = record
                .pointer("/lineage/label")
                .and_then(Value::as_str)
                .or_else(|| record["title"].as_str())
                .unwrap_or(wid.as_str());
            let isolation = record
                .pointer("/lineage/isolation")
                .and_then(Value::as_str)
                .unwrap_or("shared-readonly");
            let managed_by = record
                .pointer("/lineage/managedBy")
                .and_then(Value::as_str)
                .unwrap_or("user");
            let applied = record
                .pointer("/lineage/appliedAt")
                .is_some_and(|v| !v.is_null())
                || record
                    .pointer("/lineage/settledAt")
                    .is_some_and(|v| !v.is_null())
                || record
                    .pointer("/lineage/worktreeRemoved")
                    .and_then(Value::as_bool)
                    == Some(true);
            let has_diff = diff_stat.as_ref().is_some_and(|d| {
                d["files"].as_array().is_some_and(|f| !f.is_empty())
                    || d["additions"].as_u64().unwrap_or(0) > 0
                    || d["deletions"].as_u64().unwrap_or(0) > 0
            });
            let has_arts = artifacts
                .as_ref()
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty());
            if !applied && (has_diff || has_arts) {
                if managed_by == "agent" {
                    unapplied_agent_ids.push(wid.clone());
                } else {
                    unapplied_user_ids.push(wid.clone());
                }
            }
            if matches!(phase, "failed" | "interrupted") || status == "error" {
                failed_ids.push(wid.clone());
            }

            let mut entry = json!({
                "workerId": wid,
                "label": label,
                "provider": record["provider"],
                "model": record["model"],
                "status": status,
                "phase": phase,
                "isolation": isolation,
                "managedBy": managed_by,
                "lastReply": last_reply,
                "replyTotalChars": reply_total_chars,
                "replyTruncated": reply_truncated,
                "toolSummary": tool_summary,
            });
            if let Some(no) = next_offset {
                entry["nextOffset"] = json!(no);
            }
            if let Some(diff) = diff_stat {
                entry["diffStat"] = diff;
            }
            if let Some(arts) = artifacts {
                entry["artifacts"] = arts;
            }
            if let Some(ref op) = latest_op {
                if let Some(oid) = op["id"].as_str() {
                    entry["operationId"] = json!(oid);
                }
                if op["failure"].is_object() {
                    entry["lastFailure"] = op["failure"].clone();
                }
            }
            completed_entries.push(entry);

            if let Some(queue) = host.state.inbox.get_mut(&caller) {
                let removed = inbox::consume_read_deliveries(queue, wid, None);
                if removed > 0 {
                    consumed_any = true;
                }
                if queue.is_empty() {
                    host.state.inbox.remove(&caller);
                }
            }
            operation::mark_consumed_by_read(&mut host.state, &caller, wid, None);
        }

        for wid in &waiting_human_ids {
            if let Some(worker) = host.state.agents.get(wid) {
                let tools: Vec<String> = worker["pendingPermissions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|p| {
                        p["name"]
                            .as_str()
                            .or_else(|| p["tool"].as_str())
                            .unwrap_or("approval")
                            .to_owned()
                    })
                    .collect();
                let label = worker
                    .pointer("/lineage/label")
                    .and_then(Value::as_str)
                    .or_else(|| worker["title"].as_str())
                    .unwrap_or(wid.as_str());
                waiting_entries.push(json!({
                    "workerId": wid,
                    "label": label,
                    "provider": worker["provider"],
                    "model": worker["model"],
                    "status": worker["status"],
                    "phase": "waiting_human",
                    "notifyParent": is_notifying_worker(worker),
                    "count": tools.len(),
                    "tools": tools,
                }));
            }
        }

        for wid in &still_running_ids {
            let is_live =
                host.state.agents.get(wid).is_some_and(|w| {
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
                running_entries.push(operation::worker_status_projection(
                    &host.state,
                    Some(&caller),
                    worker,
                    activity,
                    silent_secs,
                ));
            }
        }

        if consumed_any {
            let _ = host.persist();
        }
        host.update_agent(&caller);
        let caller_idle = host
            .state
            .agents
            .get(&caller)
            .is_some_and(|a| !matches!(a["status"].as_str(), Some("running" | "initializing")));
        let inbox_empty = host.state.inbox.get(&caller).is_none_or(Vec::is_empty);
        let waiting_none =
            AgentIndex::build(&host.state).active_notifying_workers(&host.state, &caller) == 0;
        if caller_idle && inbox_empty && waiting_none {
            refresh_unapplied_direct_workers(&mut host, &caller);
        }

        let pending_inbox = host
            .state
            .inbox
            .get(&caller)
            .map(|q| inbox::pending_inbox_preview(q))
            .unwrap_or_default();
        let delivery = if waiting_entries
            .iter()
            .chain(&running_entries)
            .all(|w| w["notifyParent"] == true)
        {
            "Results return automatically to the parent after its turn ends."
        } else {
            "Each task, including queued follow-ups, returns automatically only with notifyParent=true. Use read for independent tasks if needed later."
        };
        let next_hint = if !waiting_entries.is_empty() {
            let desc: Vec<String> = waiting_entries
                .iter()
                .map(|w| {
                    let lbl = w["label"].as_str().unwrap_or("worker");
                    let tools: Vec<&str> = w["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect();
                    format!("{lbl} ({})", tools.join(", "))
                })
                .collect();
            format!(
                "Worker approval needed for {}. Tell the user what needs approval and end your turn. {delivery}",
                desc.join("; ")
            )
        } else if timed_out && !running_entries.is_empty() {
            let ids: Vec<&str> = running_entries
                .iter()
                .filter_map(|w| w["workerId"].as_str())
                .collect();
            format!(
                "Timed out while {} worker(s) are still running ({}). Do not poll. {delivery}",
                running_entries.len(),
                ids.join(", ")
            )
        } else if !unapplied_agent_ids.is_empty() {
            format!(
                "Unapplied changes exist in isolated worker worktree(s) ({}). Inspect with diff/artifacts and call apply before telling the user changes are done.",
                unapplied_agent_ids.join(", ")
            )
        } else if !unapplied_user_ids.is_empty() {
            format!(
                "User-owned unapplied changes exist in worker worktree(s) ({}). Do not call apply; summarize so the user can review and apply.",
                unapplied_user_ids.join(", ")
            )
        } else if !failed_ids.is_empty() {
            format!(
                "One or more workers failed or were interrupted ({}). Inspect details with read, then follow up with send, delegate elsewhere, or report blockers to the user.",
                failed_ids.join(", ")
            )
        } else if !running_entries.is_empty() {
            format!(
                "Returned completed worker(s) while {} sibling(s) are still running. Inspect these results. {delivery}",
                running_entries.len()
            )
        } else {
            "All targeted workers completed and their results were consumed. Synthesize the findings and reply to the user (or follow up with send)."
                .to_owned()
        };

        let mut out = json!({
            "completed": completed_entries,
            "waitingOnHuman": waiting_entries,
            "stillRunning": running_entries,
            "timedOut": timed_out,
            "next": next_hint,
        });
        if !pending_inbox.is_empty() {
            out["pendingInbox"] = json!(pending_inbox);
        }
        (out, !inbox_empty)
    };

    waiter_guard.release();
    if has_remaining_inbox {
        maybe_flush_inbox(shared, &caller);
    }
    Ok(out)
}
