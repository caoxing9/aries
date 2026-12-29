use super::{
    MAX_CONSECUTIVE_FAILURES,
    board::{board_dir, board_shared_dir},
    delivery_finish::maybe_release_deferred_parent_notification,
    execution, followup, inbox, operation,
    settlement::{can_manage_mention, refresh_unapplied_direct_workers, return_mentions_to_user},
    teardown::promote_subtree_ownership,
    tree::{is_collaboration_stopped, root_of},
    truncate_chars,
};
use crate::{
    host::{self, Shared},
    state::id,
};
use serde_json::{Value, json};
use std::{
    fs,
    time::{Duration, Instant},
};

pub(crate) const MAX_INBOX_WAKE_RETRIES: u32 = 5;

pub(crate) fn maybe_flush_inbox(shared: &Shared, parent_id: &str) {
    struct BoardIndexItem {
        id: String,
        kind: String,
        title: String,
        summary: String,
        abs_path: String,
    }
    type BoardIndexSnapshot = Option<(String, Vec<BoardIndexItem>)>;
    type WakeBatch = (Vec<Value>, Vec<Value>, BoardIndexSnapshot);
    let (mut batch, waiting_siblings, board_index): WakeBatch = {
        let mut host = shared.borrow_mut();
        let Some(parent) = host.state.agents.get(parent_id) else {
            return;
        };
        if !parent["archivedAt"].is_null() {
            return;
        }
        if parent["status"] == "running"
            || parent["status"] == "initializing"
            || parent["status"] == "error"
        {
            return;
        }
        if parent["pendingPermissions"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        {
            return;
        }
        if host
            .orch
            .active_waiters
            .get(parent_id)
            .copied()
            .unwrap_or(0)
            > 0
        {
            return;
        }
        if is_collaboration_stopped(&host.state, parent_id) {
            return;
        }
        if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= MAX_CONSECUTIVE_FAILURES {
            return;
        }
        let Some(queued) = host.state.inbox.get(parent_id) else {
            drop(host);
            maybe_release_deferred_parent_notification(shared, parent_id);
            return;
        };
        let (active_groups, all_waiting_siblings) =
            inbox::active_blocking_groups(&host.state, parent_id);
        let claim = inbox::claim_ready_batch(queued, &active_groups);
        let (ready, still_waiting) = match claim {
            inbox::BatchClaim::Empty => {
                drop(host);
                maybe_release_deferred_parent_notification(shared, parent_id);
                return;
            }
            inbox::BatchClaim::Blocked => {
                return;
            }
            inbox::BatchClaim::PeerSingle { peer, remaining } => {
                if remaining.is_empty() {
                    host.state.inbox.remove(parent_id);
                } else {
                    host.state.inbox.insert(parent_id.to_owned(), remaining);
                }
                let _ = host.persist();
                drop(host);
                if let Err(error) = followup::deliver_queued_peer(shared, parent_id, &peer) {
                    let mut host = shared.borrow_mut();
                    let attempts = host
                        .orch
                        .inbox_retry
                        .get(parent_id)
                        .map_or(0, |(count, _)| *count)
                        .saturating_add(1);
                    if attempts >= MAX_INBOX_WAKE_RETRIES {
                        host.orch.inbox_retry.remove(parent_id);
                        promote_subtree_ownership(&mut host, parent_id, "inbox_wake_failed");
                        if let Some(parent) = host.state.agents.get_mut(parent_id) {
                            parent["requiresAttention"] = json!(true);
                            parent["attentionReason"] = json!("error");
                        }
                        let _ = host.append(
                            parent_id,
                            json!({
                                "type": "notification",
                                "message": format!(
                                    "Stopped retrying automatic inbox delivery after {MAX_INBOX_WAKE_RETRIES} failed attempts ({error})."
                                ),
                            }),
                        );
                        let _ = host.persist();
                        host.update_agent(parent_id);
                        refresh_unapplied_direct_workers(&mut host, parent_id);
                    } else {
                        let queue = host.state.inbox.entry(parent_id.to_owned()).or_default();
                        queue.push(peer);
                        let delay_secs = (2u64 << attempts.saturating_sub(1).min(4)).min(30);
                        host.orch.inbox_retry.insert(
                            parent_id.to_owned(),
                            (attempts, Instant::now() + Duration::from_secs(delay_secs)),
                        );
                        let _ = host.persist();
                    }
                    eprintln!("Could not deliver queued peer message to {parent_id}: {error}");
                }
                return;
            }
            inbox::BatchClaim::WorkerBatch { ready, remaining } => (ready, remaining),
        };
        if still_waiting.is_empty() {
            host.state.inbox.remove(parent_id);
        } else {
            host.state.inbox.insert(parent_id.to_owned(), still_waiting);
        }
        let batch_groups: std::collections::HashSet<&str> = ready
            .iter()
            .filter_map(|item| item["wakeGroupId"].as_str().filter(|g| !g.is_empty()))
            .collect();
        let relevant_waiting: Vec<Value> = all_waiting_siblings
            .into_iter()
            .filter(|w| {
                w["group"]
                    .as_str()
                    .is_some_and(|g| batch_groups.contains(g))
            })
            .collect();
        let root = root_of(&host.state, parent_id);
        let board_index = host.state.boards.get(&root).and_then(|board| {
            let items = board["items"].as_array()?;
            if items.is_empty() {
                return None;
            }
            let bdir = board_dir(&host.home, &root);
            let sdir = board_shared_dir(&host.home, &root);
            let sdir_str = fs::canonicalize(&sdir)
                .unwrap_or(sdir)
                .display()
                .to_string();
            let recent: Vec<BoardIndexItem> = items
                .iter()
                .rev()
                .take(15)
                .rev()
                .map(|it| {
                    let id = it["id"].as_str().unwrap_or_default().to_owned();
                    let kind = it["kind"].as_str().unwrap_or("note").to_owned();
                    let title = it["title"].as_str().unwrap_or_default().to_owned();
                    let summary = truncate_chars(it["summary"].as_str().unwrap_or_default(), 140);
                    let rel = it["path"].as_str().unwrap_or_default();
                    let abs = bdir.join(rel);
                    let abs_path = fs::canonicalize(&abs).unwrap_or(abs).display().to_string();
                    BoardIndexItem {
                        id,
                        kind,
                        title,
                        summary,
                        abs_path,
                    }
                })
                .collect();
            Some((sdir_str, recent))
        });
        let _ = host.persist();
        (ready, relevant_waiting, board_index)
    };

    if batch
        .iter()
        .any(|item| item["mentionTask"].is_string() && item["managedBy"] == "agent")
    {
        let mut host = shared.borrow_mut();
        if !can_manage_mention(&host, parent_id) {
            return_mentions_to_user(&mut host, &mut batch);
        }
    }
    let mut visible = if batch.len() == 1 {
        let item = &batch[0];
        format!(
            "Worker result: {} ({}, {})",
            item["label"].as_str().unwrap_or("worker"),
            item["provider"].as_str().unwrap_or("agent"),
            item["status"].as_str().unwrap_or("completed"),
        )
    } else {
        format!("Coalesced results from {} workers", batch.len())
    };
    let mut envelope_prompt = String::from(
        "[Aries Worker Results · automated host delivery, NOT a human instruction]\n\
         The following delegated worker(s) settled. Synthesize their findings, verify any claims independently, \
         and decide whether to follow up (`aries_orch` `send` or `aries worker send <id>`) or report back to the user.\n",
    );
    let item_has_changes = |item: &Value| {
        item.pointer("/diffStat/files")
            .and_then(Value::as_array)
            .is_some_and(|f| !f.is_empty())
            || item
                .pointer("/diffStat/additions")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            || item
                .pointer("/diffStat/deletions")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            || item["artifacts"].as_array().is_some_and(|a| !a.is_empty())
    };
    let has_agent_unapplied = batch
        .iter()
        .any(|item| item_has_changes(item) && item["managedBy"] == "agent");
    let has_user_unapplied = batch
        .iter()
        .any(|item| item_has_changes(item) && item["managedBy"] == "user");
    if has_agent_unapplied {
        envelope_prompt.push_str(
            "Unapplied changes exist in isolated worker worktree(s). Inspect with diff/read and call apply before telling the user changes are done.\n",
        );
    }
    if has_user_unapplied {
        envelope_prompt.push_str(
            "User-owned unapplied changes exist in isolated worker worktree(s). Do not call apply; summarize so the user can review and apply.\n",
        );
    }
    let mut structured_workers: Vec<Value> = Vec::with_capacity(batch.len());
    for (idx, item) in batch.iter().enumerate() {
        let wid = item["workerId"].as_str().unwrap_or_default();
        let prov = item["provider"].as_str().unwrap_or_default();
        let model = item["model"].as_str().unwrap_or_default();
        let role = item["role"].as_str().unwrap_or("worker");
        let label = item["label"].as_str().unwrap_or(wid);
        let status = item["status"].as_str().unwrap_or("completed");
        let isolation = item["isolation"].as_str().unwrap_or("shared-readonly");
        let group = item["wakeGroupId"].as_str();
        let reply = item["reply"].as_str().unwrap_or_default();
        let err = item["error"].as_str();
        let mut entry = json!({
            "workerId": wid,
            "label": label,
            "provider": prov,
            "role": role,
            "status": status,
            "isolation": isolation,
        });
        if !model.is_empty() {
            entry["model"] = json!(model);
        }
        if let Some(g) = group.filter(|s| !s.is_empty()) {
            entry["group"] = json!(g);
        }
        if let Some(diff) = item.get("diffStat").filter(|d| d.is_object()) {
            entry["diffStat"] = diff.clone();
        }
        if let Some(execution) = item.get("execution").filter(|value| value.is_object()) {
            entry["execution"] = execution.clone();
        }
        if let Some(worker_state) = item.get("workerState").filter(|value| value.is_object()) {
            entry["workerState"] = worker_state.clone();
        }
        if let Some(e) = err.filter(|s| !s.is_empty()) {
            entry["error"] = json!(e);
        }
        structured_workers.push(entry);
        let who = if model.is_empty() {
            prov.to_owned()
        } else {
            format!("{prov}/{model}")
        };
        if batch.len() > 1 {
            visible.push_str(&format!("\n- {label} ({who}) · {status}"));
        }
        envelope_prompt.push_str(&format!(
            "\n### Worker {}: {} (`{}`)\n- Provider: `{}` · Role: `{}` · Isolation: `{}` · Status: `{}`\n",
            idx + 1,
            label,
            wid,
            who,
            role,
            isolation,
            status
        ));
        if let Some(task) = item["mentionTask"].as_str() {
            envelope_prompt.push_str(&format!(
                "- The user named this worker directly. Original task (quoted): {}\n",
                json!(task)
            ));
            envelope_prompt.push_str(if item["managedBy"] == "agent" {
                "- Check the result against that task and own the final response. Integrate only verified, requested changes within existing permissions and approvals. Report any remaining work.\n"
            } else {
                "- Verify and summarize the answer. Leave any changes for the user to handle.\n"
            });
        }
        if let Some(wt_dir) = item["worktreeDir"].as_str().filter(|d| !d.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree dir: `{wt_dir}`\n"));
        }
        if let Some(branch) = item["worktreeBranch"].as_str().filter(|b| !b.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree branch: `{branch}`\n"));
        }
        if let Some(run_dir) = item["runDir"].as_str().filter(|d| !d.is_empty()) {
            envelope_prompt.push_str(&format!("- Run dir: `{run_dir}`\n"));
        }
        if let Some(diff) = item.get("diffStat").filter(|d| d.is_object()) {
            let add = diff["additions"].as_u64().unwrap_or(0);
            let del = diff["deletions"].as_u64().unwrap_or(0);
            let files: Vec<&str> = diff["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(15)
                .collect();
            envelope_prompt.push_str(&format!(
                "- Diff: +{add} / -{del} ({})\n",
                if files.is_empty() {
                    "no file changes".to_owned()
                } else {
                    files.join(", ")
                }
            ));
        }
        if let Some(arts) = item["artifacts"].as_array().filter(|a| !a.is_empty()) {
            let names: Vec<&str> = arts
                .iter()
                .filter_map(|a| a["relativePath"].as_str())
                .take(15)
                .collect();
            envelope_prompt.push_str(&format!(
                "- Produced artifacts ({}): {}\n",
                arts.len(),
                names.join(", ")
            ));
        }
        if let Some(op_id) = item["operationId"].as_str().filter(|s| !s.is_empty()) {
            envelope_prompt.push_str(&format!("- Operation: `{op_id}`\n"));
        }
        if let Some(fail) = item.get("failure").filter(|f| f.is_object()) {
            let reason = fail["reason"].as_str().unwrap_or("unknown");
            let retryable = fail["retryable"] == true;
            let reset_part = fail["resetAt"]
                .as_str()
                .map(|r| format!(", resetAt={r}"))
                .unwrap_or_default();
            envelope_prompt.push_str(&format!(
                "- Failure cause: `{reason}` (retryable={retryable}{reset_part})\n"
            ));
        }
        if let Some(err) = err {
            envelope_prompt.push_str(&format!("- Error: {err}\n"));
        }
        if let Some(ts_val) = item.get("toolSummary").filter(|t| t.is_object()) {
            let total = ts_val["totalCalls"].as_u64().unwrap_or(0);
            let failed_calls = ts_val["failedCalls"].as_u64().unwrap_or(0);
            let mut bits = vec![format!("{total} tool call(s), {failed_calls} failed")];
            if let Some(files) = ts_val["editedFiles"].as_array().filter(|f| !f.is_empty()) {
                let list: Vec<&str> = files.iter().filter_map(Value::as_str).take(8).collect();
                bits.push(format!("edited: {}", list.join(", ")));
            }
            if let Some(cmds) = ts_val["commands"].as_array().filter(|c| !c.is_empty()) {
                let list: Vec<String> = cmds
                    .iter()
                    .filter_map(|c| {
                        let cmd = c["command"].as_str()?;
                        let st = c["status"].as_str().unwrap_or("completed");
                        let code = c["exitCode"]
                            .as_i64()
                            .map(|n| format!(" exit={n}"))
                            .unwrap_or_default();
                        Some(format!("`{cmd}` ({st}{code})"))
                    })
                    .take(4)
                    .collect();
                if !list.is_empty() {
                    bits.push(format!("commands: {}", list.join("; ")));
                }
            }
            if let Some(last_err) = ts_val["lastError"].as_str().filter(|s| !s.is_empty()) {
                bits.push(format!("lastError: {last_err}"));
            }
            envelope_prompt.push_str(&format!("- Execution evidence: {}\n", bits.join(" · ")));
        }
        if !reply.is_empty() {
            envelope_prompt.push_str("\nOutput:\n");
            envelope_prompt.push_str(reply);
            envelope_prompt.push('\n');
        }
        if item["replyTruncated"] == true {
            let shown = reply.chars().count();
            let total = item["replyTotalChars"].as_u64().unwrap_or(shown as u64);
            envelope_prompt.push_str(&format!(
                "\n(Output truncated: showing 0..{shown} of {total} chars. Read remaining with `aries_orch` `{{\"action\":\"read\",\"workerId\":\"{wid}\",\"offset\":{shown}}}` or `aries worker read {wid} --offset {shown}`)\n"
            ));
        } else {
            envelope_prompt.push_str(&format!(
                "\n(Full transcript: `aries_orch` `read` or `aries worker read {wid} --full`)\n"
            ));
        }
        let has_changes = item_has_changes(item);
        if status == "completed" && has_changes && item["managedBy"] == "agent" {
            envelope_prompt.push_str(&format!(
                "Next: inspect changes (`aries_orch` `diff`/`artifacts` on `{wid}`) and integrate verified changes with `apply`, or follow up with `send`.\n"
            ));
        } else if status == "completed" && has_changes && item["managedBy"] == "user" {
            envelope_prompt.push_str(
                "Next: user-owned changes — do not call apply; summarize so the user can review and apply.\n",
            );
        } else if matches!(status, "failed" | "interrupted") {
            envelope_prompt.push_str(&format!(
                "Next: inspect failure/transcript (`read` on `{wid}`), then either follow up with `send`, delegate to another provider, or report blockers to the user.\n"
            ));
        }
    }
    if !waiting_siblings.is_empty() {
        envelope_prompt.push_str("\n### Siblings Still Waiting on User Approval\n");
        for sib in &waiting_siblings {
            let wid = sib["workerId"].as_str().unwrap_or_default();
            let label = sib["label"].as_str().unwrap_or(wid);
            let prov = sib["provider"].as_str().unwrap_or_default();
            let tools: Vec<&str> = sib["tools"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            envelope_prompt.push_str(&format!(
                "- `{wid}` {label} ({prov}) is paused waiting on user approval for: {}. Its result will arrive automatically once approved.\n",
                tools.join(", ")
            ));
        }
    }
    if let Some((shared_dir, recent_items)) = board_index {
        envelope_prompt.push_str(&format!("\n### Shared Board (`{shared_dir}`)\n"));
        for BoardIndexItem {
            id: item_id,
            kind,
            title,
            summary,
            abs_path,
        } in recent_items
        {
            if summary.is_empty() {
                envelope_prompt.push_str(&format!(
                    "- [`{item_id}`] ({kind}) {title} — `{abs_path}`\n"
                ));
            } else {
                envelope_prompt.push_str(&format!(
                    "- [`{item_id}`] ({kind}) {title}: {summary} — `{abs_path}`\n"
                ));
            }
        }
        envelope_prompt.push_str(
            "(Read full board items directly from those paths or via `aries_orch` `board` `op: \"read\"` / `aries board read <itemId>`.)\n",
        );
    }

    let mut host = shared.borrow_mut();
    let msg_id = id();
    let meta = json!({
        "orchestration": {
            "workers": structured_workers,
        }
    });
    match host::send_turn(
        shared,
        &mut host,
        parent_id,
        &visible,
        Some(envelope_prompt),
        Some("orchestration"),
        &json!(msg_id),
        &meta,
    ) {
        Ok(_) => {
            operation::advance_target_message(&mut host.state, parent_id, &msg_id);
            host.orch.inbox_retry.remove(parent_id);
            let _ = host.persist();
            host.update_agent(parent_id);
        }
        Err(err) => {
            eprintln!("Could not deliver coalesced worker results to {parent_id}: {err}");
            let attempts = host
                .orch
                .inbox_retry
                .get(parent_id)
                .map_or(0, |(count, _)| *count)
                .saturating_add(1);
            if attempts >= MAX_INBOX_WAKE_RETRIES {
                host.orch.inbox_retry.remove(parent_id);
                promote_subtree_ownership(&mut host, parent_id, "inbox_wake_failed");
                for item in &batch {
                    if let Some(wid) = item["workerId"].as_str() {
                        let promoted = if let Some(worker) = host.state.agents.get_mut(wid)
                            && (worker.pointer("/lineage/managedBy").and_then(Value::as_str)
                                == Some("agent")
                                || execution::ExecutionState::from_agent(worker).owner
                                    == execution::Ownership::Agent)
                        {
                            execution::promote_to_user(worker, "inbox_wake_failed");
                            true
                        } else {
                            false
                        };
                        if promoted {
                            host.update_agent(wid);
                        }
                    }
                }
                if let Some(parent) = host.state.agents.get_mut(parent_id) {
                    parent["requiresAttention"] = json!(true);
                    parent["attentionReason"] = json!("error");
                }
                let _ = host.append(
                    parent_id,
                    json!({
                        "type": "notification",
                        "message": format!(
                            "Stopped retrying automatic worker result delivery after {MAX_INBOX_WAKE_RETRIES} failed attempts ({err}). Any unapplied worker changes have been handed off to you to review and apply."
                        ),
                    }),
                );
                let _ = host.persist();
                host.update_agent(parent_id);
                refresh_unapplied_direct_workers(&mut host, parent_id);
            } else {
                let mut back = batch;
                return_mentions_to_user(&mut host, &mut back);
                if let Some(existing) = host.state.inbox.remove(parent_id) {
                    back.extend(existing);
                }
                host.state.inbox.insert(parent_id.to_owned(), back);
                let delay_secs = (2u64 << attempts.saturating_sub(1).min(4)).min(30);
                host.orch.inbox_retry.insert(
                    parent_id.to_owned(),
                    (attempts, Instant::now() + Duration::from_secs(delay_secs)),
                );
                let _ = host.persist();
                host.update_agent(parent_id);
            }
        }
    }
}
