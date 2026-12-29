use super::super::{
    board::{remove_isolated_run_dir_async, remove_review_diff_artifact},
    delivery, execution, now, text,
    tree::{agent_by_token, is_ancestor},
    wake::maybe_flush_inbox,
};
use crate::{git, host::Shared, worktree_gc};
use serde_json::{Value, json};
use std::path::Path;

pub(super) async fn handle_cleanup(shared: &Shared, request: &Value) -> Result<Value, String> {
    let worker_id = text(request, "workerId")?.to_owned();
    let force = request["force"].as_bool().unwrap_or(false);
    let (home, wt_info, run_dir_info, already_applied) = {
        let mut host = shared.borrow_mut();
        if let Some(tok) = request["token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let caller = agent_by_token(&host.state, tok)?;
            if caller == worker_id || !is_ancestor(&host.state, &worker_id, &caller) {
                return Err("Cannot clean up a worker outside your subordinate subtree".into());
            }
        }
        let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
        if matches!(worker["status"].as_str(), Some("running" | "initializing")) {
            return Err("Worker is still running: stop it first".into());
        }
        if worker.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true) {
            return Err("Worker is already being cleaned up".into());
        }
        let applied = !worker["lineage"]["appliedAt"].is_null();
        let wt = worker
            .pointer("/lineage/worktreeDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|dir| {
                (
                    worker
                        .pointer("/lineage/repoRoot")
                        .and_then(Value::as_str)
                        .unwrap_or(dir)
                        .to_owned(),
                    dir.to_owned(),
                    worker
                        .pointer("/lineage/worktreeBranch")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    worker
                        .pointer("/lineage/baseSha")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            });
        let run_dir = worker
            .pointer("/lineage/runDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if let Some(w) = host.state.agents.get_mut(&worker_id) {
            execution::mark_cleaning(w);
        }
        (host.home.clone(), wt, run_dir, applied)
    };
    let cleanup_result: Result<(), String> = async {
        if let Some((root, dir, branch, base_sha)) = wt_info {
            let saved_backup = git::remove_worker_worktree(&root, &dir, force).await?;
            if let Some(br) = branch {
                let should_delete = if force || already_applied {
                    true
                } else if saved_backup {
                    false
                } else {
                    !git::branch_has_changes_since(&root, &br, base_sha.as_deref()).await
                };
                if should_delete {
                    let _ = git::delete_worker_branch(&root, &br).await;
                }
            }
        }
        if let Some(run_dir) = run_dir_info
            && (force || already_applied)
        {
            remove_isolated_run_dir_async(&home, &run_dir).await;
        }
        Ok(())
    }
    .await;
    if let Err(err) = cleanup_result {
        let mut host = shared.borrow_mut();
        if let Some(worker) = host.state.agents.get_mut(&worker_id)
            && let Some(lineage) = worker["lineage"].as_object_mut()
        {
            lineage.remove("cleaning");
        }
        return Err(err);
    }
    let parent_id = {
        let mut host = shared.borrow_mut();
        host.state.inbox.remove(&worker_id);
        let mut parent_id = None;
        if let Some(worker) = host.state.agents.get_mut(&worker_id) {
            parent_id = worker
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())
                .map(str::to_owned);
            worker["archivedAt"] = now();
            worker["status"] = json!("idle");
            worker["pendingPermissions"] = json!([]);
            execution::mark_archived(worker);
            if let Some(obj) = worker.as_object_mut() {
                obj.remove("turnStartedAt");
                obj.remove("timeoutBaseAt");
            }
            delivery::mark_removed(
                worker,
                if already_applied {
                    "applied"
                } else {
                    "cleaned"
                },
            );
        }
        host.drop_session(&worker_id);
        remove_review_diff_artifact(&host.home, &worker_id);
        host.persist().map_err(|e| e.to_string())?;
        host.update_agent(&worker_id);
        host.notify_worker_waiters();
        parent_id
    };
    if let Some(parent_id) = parent_id {
        maybe_flush_inbox(shared, &parent_id);
        shared.borrow_mut().update_agent(&parent_id);
    }
    Ok(json!({"workerId": worker_id, "cleaned": true}))
}

pub(super) async fn handle_reconcile(shared: &Shared, request: &Value) -> Result<Value, String> {
    let parent_id_filter = request["parentAgentId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let single_worker_id = request["workerId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let candidates: Vec<(String, String, String, String, String)> = {
        let host = shared.borrow();
        let token_caller = if let Some(tok) = request["token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let caller = agent_by_token(&host.state, tok)?;
            if let Some(ref wid) = single_worker_id
                && (caller == *wid || !is_ancestor(&host.state, wid, &caller))
            {
                return Err("Cannot reconcile a worker outside your subordinate subtree".into());
            }
            if let Some(ref pid) = parent_id_filter
                && caller != *pid
                && !is_ancestor(&host.state, pid, &caller)
            {
                return Err("Cannot reconcile workers outside your subordinate subtree".into());
            }
            Some(caller)
        } else {
            None
        };
        host.state
            .agents
            .values()
            .filter(|w| {
                let Some(wid) = w["id"].as_str() else {
                    return false;
                };
                if let Some(ref caller) = token_caller
                    && (*caller == wid || !is_ancestor(&host.state, wid, caller))
                {
                    return false;
                }
                w["archivedAt"].is_null()
                    && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                    && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                    && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
                    && w.pointer("/lineage/isolation").and_then(Value::as_str) == Some("worktree")
                    && w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                    && w.pointer("/lineage/settledAt").is_none_or(Value::is_null)
                    && w.pointer("/lineage/worktreeRemoved")
                        .and_then(Value::as_bool)
                        != Some(true)
                    && match (&single_worker_id, &parent_id_filter) {
                        (Some(target), _) => wid == target.as_str(),
                        (None, Some(pid)) => {
                            w.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                == Some(pid.as_str())
                        }
                        (None, None) => true,
                    }
            })
            .filter_map(|w| {
                let wid = w["id"].as_str()?.to_owned();
                let pid = w
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)?;
                let parent_cwd = host
                    .state
                    .agents
                    .get(pid)
                    .and_then(|p| p["cwd"].as_str())
                    .or_else(|| w.pointer("/lineage/repoRoot").and_then(Value::as_str))
                    .or_else(|| w.pointer("/lineage/workspaceDir").and_then(Value::as_str))?
                    .to_owned();
                let wt_dir = w
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let base_sha = w
                    .pointer("/lineage/baseSha")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let stamp = format!(
                    "{}|{}",
                    w["updatedAt"].as_str().unwrap_or_default(),
                    w["lastUserMessageAt"].as_str().unwrap_or_default()
                );
                Some((wid, parent_cwd, wt_dir, base_sha, stamp))
            })
            .collect()
    };
    let mut reconciled: Vec<Value> = Vec::new();
    let mut merged_to_clean: Vec<String> = Vec::new();
    for (wid, parent_cwd, wt_dir, base_sha, expected_stamp) in candidates {
        let reason = if wt_dir.is_empty() || !Path::new(&wt_dir).is_dir() {
            Some("removed")
        } else if git::worktree_changes_already_in_target(&parent_cwd, &wt_dir, &base_sha)
            .await
            .unwrap_or(false)
        {
            Some("merged")
        } else {
            None
        };
        if let Some(reason) = reason {
            let mut host = shared.borrow_mut();
            let still_eligible = host.state.agents.get(&wid).is_some_and(|w| {
                let cur_stamp = format!(
                    "{}|{}",
                    w["updatedAt"].as_str().unwrap_or_default(),
                    w["lastUserMessageAt"].as_str().unwrap_or_default()
                );
                cur_stamp == expected_stamp
                    && w["archivedAt"].is_null()
                    && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                    && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                    && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
                    && w.pointer("/lineage/worktreeDir").and_then(Value::as_str)
                        == Some(wt_dir.as_str())
                    && w.pointer("/lineage/baseSha").and_then(Value::as_str)
                        == Some(base_sha.as_str())
            });
            if !still_eligible {
                continue;
            }
            if let Some(worker) = host.state.agents.get_mut(&wid) {
                delivery::mark_settled(worker, reason, reason == "removed");
                let _ = host.persist();
                host.update_agent(&wid);
                if reason == "merged" {
                    merged_to_clean.push(wid.clone());
                }
                reconciled.push(json!({"workerId": wid, "reason": reason}));
            }
        }
    }
    if !merged_to_clean.is_empty() {
        worktree_gc::spawn_cleanup_workers(shared, merged_to_clean, false);
    }
    Ok(json!({"reconciled": reconciled}))
}

pub(super) async fn handle_cleanup_settled(
    shared: &Shared,
    request: &Value,
) -> Result<Value, String> {
    let parent_id = text(request, "parentAgentId")?.to_owned();
    let candidate_ids: Vec<String> = {
        let host = shared.borrow();
        if let Some(tok) = request["token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let caller = agent_by_token(&host.state, tok)?;
            if caller != parent_id && !is_ancestor(&host.state, &parent_id, &caller) {
                return Err(
                    "Cannot clean up settled workers outside your subordinate subtree".into(),
                );
            }
        }
        host.state
            .agents
            .values()
            .filter(|w| {
                w["archivedAt"].is_null()
                    && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                    && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
                    && w.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                        == Some(parent_id.as_str())
                    && w.pointer("/lineage/worktreeRemoved")
                        .and_then(Value::as_bool)
                        != Some(true)
                    && (!w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                        || !w.pointer("/lineage/settledAt").is_none_or(Value::is_null))
                    && (w
                        .pointer("/lineage/worktreeDir")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                        || w.pointer("/lineage/runDir")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.is_empty()))
            })
            .filter_map(|w| w["id"].as_str().map(str::to_owned))
            .collect()
    };
    let home = shared.borrow().home.clone();
    let mut cleaned_ids: Vec<String> = Vec::new();
    let mut failed_items: Vec<Value> = Vec::new();
    for wid in candidate_ids {
        let reserved = {
            let mut host = shared.borrow_mut();
            let parent_cwd = host
                .state
                .agents
                .get(&parent_id)
                .and_then(|p| p["cwd"].as_str())
                .map(str::to_owned);
            let Some(w) = host.state.agents.get(&wid) else {
                continue;
            };
            if !w["archivedAt"].is_null()
                || matches!(w["status"].as_str(), Some("running" | "initializing"))
                || w.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                || w.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true)
                || w.pointer("/lineage/worktreeRemoved")
                    .and_then(Value::as_bool)
                    == Some(true)
                || (w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                    && w.pointer("/lineage/settledAt").is_none_or(Value::is_null))
            {
                continue;
            }
            let wt = w
                .pointer("/lineage/worktreeDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|dir| {
                    (
                        w.pointer("/lineage/repoRoot")
                            .and_then(Value::as_str)
                            .unwrap_or(dir)
                            .to_owned(),
                        dir.to_owned(),
                        w.pointer("/lineage/worktreeBranch")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        w.pointer("/lineage/baseSha")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        parent_cwd
                            .clone()
                            .or_else(|| {
                                w.pointer("/lineage/repoRoot")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned)
                            })
                            .unwrap_or_else(|| dir.to_owned()),
                    )
                });
            let run_dir = w
                .pointer("/lineage/runDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if wt.is_none() && run_dir.is_none() {
                continue;
            }
            if let Some(worker) = host.state.agents.get_mut(&wid) {
                execution::mark_cleaning(worker);
            }
            (wt, run_dir)
        };

        let (wt_info, run_dir_info) = reserved;
        let mut err_msg: Option<String> = None;
        let mut had_new_changes = false;

        if let Some((root, dir, branch, base_sha, target_cwd)) = wt_info {
            if Path::new(&dir).is_dir() {
                let still_settled =
                    git::worktree_changes_already_in_target(&target_cwd, &dir, &base_sha)
                        .await
                        .unwrap_or(false);
                if !still_settled {
                    had_new_changes = true;
                    err_msg =
                        Some("Worktree has new unapplied changes since settlement; skipped".into());
                }
            }
            if err_msg.is_none() {
                match git::remove_worker_worktree(&root, &dir, true).await {
                    Ok(_) => {
                        if let Some(br) = branch {
                            let _ = git::delete_worker_branch(&root, &br).await;
                        }
                    }
                    Err(e) => {
                        err_msg = Some(e);
                    }
                }
            }
        }
        if err_msg.is_none()
            && let Some(run_dir) = run_dir_info
        {
            remove_isolated_run_dir_async(&home, &run_dir).await;
            if Path::new(&run_dir).exists() {
                err_msg = Some("Could not remove worker run directory".into());
            }
        }

        let mut host = shared.borrow_mut();
        if let Some(worker) = host.state.agents.get_mut(&wid) {
            delivery::clear_cleaning(worker);
            if err_msg.is_none() {
                delivery::mark_settled(worker, "cleaned", true);
            } else if had_new_changes {
                delivery::undo_settlement(worker);
            }
        }
        if let Some(e) = err_msg {
            host.update_agent(&wid);
            failed_items.push(json!({"workerId": wid, "error": e}));
        } else {
            remove_review_diff_artifact(&host.home, &wid);
            host.update_agent(&wid);
            cleaned_ids.push(wid);
        }
    }
    if !cleaned_ids.is_empty() || !failed_items.is_empty() {
        let mut host = shared.borrow_mut();
        host.persist().map_err(|e| e.to_string())?;
        host.update_agent(&parent_id);
    }
    Ok(json!({
        "parentAgentId": parent_id,
        "cleanedWorkerIds": cleaned_ids,
        "failed": failed_items,
    }))
}
