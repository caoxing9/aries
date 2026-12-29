use super::super::{
    board::{
        copy_isolated_dir_artifacts, list_all_run_dir_relative_paths_checked, merge_applied_paths,
        remove_isolated_run_dir_async,
    },
    delivery, execution, inbox, operation,
    settlement::can_manage_mention,
    text,
    tree::{agent_by_token, is_ancestor},
};
use crate::{git, host::Shared, worktree_gc};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

enum ApplyTarget {
    Worktree {
        parent_cwd: String,
        parent_ws: Option<String>,
        worker_cwd: String,
        base_sha: String,
        repo_root: String,
        branch: Option<String>,
    },
    IsolatedDir {
        parent_cwd: String,
        parent_ws: Option<String>,
        run_dir: String,
        home: PathBuf,
    },
}

struct ApplyGuard {
    shared: Shared,
    worker_id: String,
}

impl Drop for ApplyGuard {
    fn drop(&mut self) {
        if let Ok(mut host) = self.shared.try_borrow_mut()
            && let Some(worker) = host.state.agents.get_mut(&self.worker_id)
            && let Some(lineage) = worker["lineage"].as_object_mut()
        {
            lineage.remove("cleaning");
        }
    }
}

pub(super) async fn handle_apply(shared: &Shared, request: &Value) -> Result<Value, String> {
    let worker_id = text(request, "workerId")?.to_owned();
    let remove_after = request["removeWorktree"]
        .as_bool()
        .unwrap_or_else(|| worktree_gc::auto_cleanup_settled_enabled(&shared.borrow().home));
    let overwrite = request["overwrite"].as_bool().unwrap_or(false);
    let selected_paths: Option<Vec<String>> = match request.get("paths") {
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for entry in arr {
                let s = entry
                    .as_str()
                    .ok_or("Invalid paths entry: expected string")?;
                out.push(s.to_owned());
            }
            Some(out)
        }
        Some(Value::Null) | None => None,
        Some(_) => return Err("Invalid paths: expected array of relative paths".into()),
    };

    let target = {
        let mut host = shared.borrow_mut();
        if let Some(tok) = request["token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let caller = agent_by_token(&host.state, tok)?;
            if caller == worker_id || !is_ancestor(&host.state, &worker_id, &caller) {
                return Err("Cannot apply a worker outside your subordinate subtree".into());
            }
            if let Some(worker) = host.state.agents.get(&worker_id)
                && worker["lineage"]["userMention"] == true
                && (worker["lineage"]["managedBy"] != "agent"
                    || worker["lineage"]["parentAgentId"] != caller
                    || !can_manage_mention(&host, &caller))
            {
                return Err("This mention requires the user to apply changes".into());
            }
        }
        let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
        if matches!(worker["status"].as_str(), Some("running" | "initializing")) {
            return Err("Worker is still running: stop it before applying changes".into());
        }
        if worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true) {
            return Err("Worker is still settling its diff and artifacts: retry shortly".into());
        }
        if worker.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true) {
            return Err("Worker is currently being cleaned up".into());
        }
        let parent_id = worker
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .ok_or("Worker has no parent conversation")?;
        let parent = host
            .state
            .agents
            .get(parent_id)
            .ok_or("Unknown parent conversation")?;
        let parent_cwd = parent["cwd"]
            .as_str()
            .ok_or("Missing parent directory")?
            .to_owned();
        let parent_ws = parent["workspaceId"].as_str().map(str::to_owned);
        let isolation = worker
            .pointer("/lineage/isolation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let target = if isolation == "isolated-dir" {
            let run_dir = worker
                .pointer("/lineage/runDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or("Missing worker run directory")?
                .to_owned();
            ApplyTarget::IsolatedDir {
                parent_cwd,
                parent_ws,
                run_dir,
                home: host.home.clone(),
            }
        } else {
            let wt_dir = worker
                .pointer("/lineage/worktreeDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or("This worker does not run in an isolated worktree or run directory")?
                .to_owned();
            let base = worker
                .pointer("/lineage/baseSha")
                .and_then(Value::as_str)
                .ok_or("Missing worker base commit")?
                .to_owned();
            let root = worker
                .pointer("/lineage/repoRoot")
                .and_then(Value::as_str)
                .unwrap_or(&parent_cwd)
                .to_owned();
            let branch = worker
                .pointer("/lineage/worktreeBranch")
                .and_then(Value::as_str)
                .map(str::to_owned);
            ApplyTarget::Worktree {
                parent_cwd,
                parent_ws,
                worker_cwd: wt_dir,
                base_sha: base,
                repo_root: root,
                branch,
            }
        };
        if let Some(w) = host.state.agents.get_mut(&worker_id) {
            execution::mark_cleaning(w);
        }
        target
    };
    let _apply_guard = ApplyGuard {
        shared: shared.clone(),
        worker_id: worker_id.clone(),
    };

    match target {
        ApplyTarget::IsolatedDir {
            parent_cwd,
            parent_ws,
            run_dir,
            home,
        } => {
            let src = PathBuf::from(&run_dir);
            let dst = PathBuf::from(&parent_cwd);
            let selected_for_copy = selected_paths.clone();
            let (copied, all_files, scan_complete) = tokio::task::spawn_blocking(move || {
                let copied = copy_isolated_dir_artifacts(
                    &src,
                    &dst,
                    selected_for_copy.as_deref(),
                    overwrite,
                )?;
                let (all_files, scan_complete) = list_all_run_dir_relative_paths_checked(&src);
                Ok::<(Vec<String>, Vec<String>, bool), String>((copied, all_files, scan_complete))
            })
            .await
            .map_err(|e| e.to_string())??;
            let (merged_applied, fully_applied, overlapped_ref) = {
                let host = shared.borrow();
                let existing = host
                    .state
                    .agents
                    .get(&worker_id)
                    .and_then(|w| w.pointer("/lineage/appliedPaths"));
                let merged = merge_applied_paths(existing, &copied);
                let full = scan_complete
                    && (all_files.is_empty() || all_files.iter().all(|f| merged.contains(f)));
                let canon_run =
                    fs::canonicalize(&run_dir).unwrap_or_else(|_| PathBuf::from(&run_dir));
                let overlapped = worktree_gc::is_dir_referenced_active(
                    &host,
                    &canon_run,
                    None,
                    Some(&worker_id),
                );
                (merged, full, overlapped)
            };
            let mut removed_dir = false;
            if remove_after && fully_applied && !overlapped_ref {
                remove_isolated_run_dir_async(&home, &run_dir).await;
                removed_dir = !Path::new(&run_dir).exists();
            }
            let mut host = shared.borrow_mut();
            if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                delivery::clear_cleaning(worker);
                if fully_applied {
                    delivery::mark_applied(worker, json!(merged_applied), None, removed_dir);
                } else {
                    delivery::set_applied_paths(worker, json!(merged_applied));
                }
            }
            if fully_applied
                && let Some(parent_id) = host
                    .state
                    .agents
                    .get(&worker_id)
                    .and_then(|w| w.pointer("/lineage/parentAgentId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            {
                let mut consumed = 0usize;
                if let Some(queue) = host.state.inbox.get_mut(&parent_id) {
                    consumed = inbox::consume_read_deliveries(queue, &worker_id, None);
                    if queue.is_empty() {
                        host.state.inbox.remove(&parent_id);
                    }
                }
                operation::mark_consumed_by_read(&mut host.state, &parent_id, &worker_id, None);
                if consumed > 0 {
                    host.update_agent(&parent_id);
                }
            }
            if let Some(ws) = parent_ws {
                host.mark_workspace_stale(&ws);
            }
            host.persist().map_err(|e| e.to_string())?;
            host.update_agent(&worker_id);
            Ok(json!({
                "workerId": worker_id,
                "applied": true,
                "fullyApplied": fully_applied,
                "isolation": "isolated-dir",
                "copiedFiles": copied,
                "appliedPaths": merged_applied,
            }))
        }
        ApplyTarget::Worktree {
            parent_cwd,
            parent_ws,
            worker_cwd,
            base_sha,
            repo_root,
            branch,
        } => {
            let summary = git::apply_worker_worktree(
                &parent_cwd,
                &worker_cwd,
                &base_sha,
                selected_paths.as_deref(),
            )
            .await?;
            let all_changed_res = git::worker_changed_files(&worker_cwd, &base_sha).await;
            let all_changed_ok = all_changed_res.is_ok();
            let all_changed = all_changed_res.unwrap_or_default();
            let applied_now: Vec<String> = summary["appliedFiles"]
                .as_array()
                .or_else(|| summary["files"].as_array())
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let (merged_applied, fully_applied, overlapped_ref) = {
                let host = shared.borrow();
                let existing = host
                    .state
                    .agents
                    .get(&worker_id)
                    .and_then(|w| w.pointer("/lineage/appliedPaths"));
                let newly = if selected_paths.is_none() && !all_changed.is_empty() {
                    &all_changed
                } else {
                    &applied_now
                };
                let merged = merge_applied_paths(existing, newly);
                let full = all_changed_ok
                    && (selected_paths.is_none()
                        || all_changed.is_empty()
                        || all_changed.iter().all(|f| merged.contains(f)));
                let canon_wt =
                    fs::canonicalize(&worker_cwd).unwrap_or_else(|_| PathBuf::from(&worker_cwd));
                let overlapped =
                    worktree_gc::is_dir_referenced_active(&host, &canon_wt, None, Some(&worker_id));
                (merged, full, overlapped)
            };
            let diff_stat_clean = json!({
                "additions": summary["additions"],
                "deletions": summary["deletions"],
                "files": summary["files"],
            });
            let mut removed_wt = false;
            if remove_after
                && fully_applied
                && !overlapped_ref
                && git::remove_worker_worktree(&repo_root, &worker_cwd, false)
                    .await
                    .is_ok()
                && !Path::new(&worker_cwd).exists()
            {
                removed_wt = true;
                if let Some(ref br) = branch {
                    let _ = git::delete_worker_branch(&repo_root, br).await;
                }
            }
            let mut host = shared.borrow_mut();
            if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                delivery::clear_cleaning(worker);
                if selected_paths.is_none() || worker["lineage"]["diffStat"].is_null() {
                    delivery::set_diff_stat(worker, diff_stat_clean.clone());
                }
                if fully_applied {
                    delivery::mark_applied(worker, json!(merged_applied), None, removed_wt);
                } else {
                    delivery::set_applied_paths(worker, json!(merged_applied));
                }
            }
            if fully_applied
                && let Some(parent_id) = host
                    .state
                    .agents
                    .get(&worker_id)
                    .and_then(|w| w.pointer("/lineage/parentAgentId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            {
                let mut consumed = 0usize;
                if let Some(queue) = host.state.inbox.get_mut(&parent_id) {
                    consumed = inbox::consume_read_deliveries(queue, &worker_id, None);
                    if queue.is_empty() {
                        host.state.inbox.remove(&parent_id);
                    }
                }
                operation::mark_consumed_by_read(&mut host.state, &parent_id, &worker_id, None);
                if consumed > 0 {
                    host.update_agent(&parent_id);
                }
            }
            if let Some(ws) = parent_ws {
                host.mark_workspace_stale(&ws);
            }
            host.persist().map_err(|e| e.to_string())?;
            host.update_agent(&worker_id);
            Ok(json!({
                "workerId": worker_id,
                "applied": true,
                "fullyApplied": fully_applied,
                "isolation": "worktree",
                "diffStat": diff_stat_clean,
                "appliedFiles": applied_now,
                "appliedPaths": merged_applied,
            }))
        }
    }
}
