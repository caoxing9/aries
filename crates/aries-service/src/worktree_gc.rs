//! Safe workspace & orchestration worktree lifecycle management:
//! - Auto-archiving clean managed worktree workspaces after branch or PR merge
//!   (`config["autoArchiveAfterMerge"]`).
//! - Safe disk reclamation of archived managed worktree directories under
//!   `<home>/worktrees/` (`config["archivedWorktreeCleanup"]`: `"off"` |
//!   `"immediate"` | `"7d"` | `"30d"`), keeping git branches intact so
//!   `workspace.recovery.restore.request` can still restore them.
//! - Automatic cleanup of settled orchestration worker worktrees / run dirs
//!   (`config["orchestration"]["autoCleanupSettledWorktrees"]`, default `true`).
//! - Storage inspection (`worktrees.storage.request`) and one-click safe
//!   cleanup (`worktrees.cleanup.request`) for Settings › Maintenance.

use crate::{git, host::Shared, orchestration};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

fn now() -> Value {
    json!(chrono::Utc::now().to_rfc3339())
}

fn age_secs_of(iso: Option<&str>) -> Option<u64> {
    let raw = iso?.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed = chrono::DateTime::parse_from_rfc3339(raw).ok()?;
    let delta = chrono::Utc::now().signed_duration_since(parsed.with_timezone(&chrono::Utc));
    Some(delta.num_seconds().max(0) as u64)
}

/// Minimum archive age in seconds before an archived managed worktree is
/// reclaimed automatically, or `None` when disabled.
pub fn archived_cleanup_min_age_secs(config: &Value) -> Option<u64> {
    match config["archivedWorktreeCleanup"].as_str() {
        Some("immediate") => Some(0),
        Some("7d") => Some(7 * 86_400),
        Some("30d") => Some(30 * 86_400),
        _ => None,
    }
}

pub fn auto_archive_after_merge(config: &Value) -> bool {
    config["autoArchiveAfterMerge"].as_bool().unwrap_or(false)
}

pub fn auto_cleanup_settled_worktrees(config: &Value) -> bool {
    config
        .pointer("/orchestration/autoCleanupSettledWorktrees")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

pub fn auto_cleanup_settled_enabled(home: &Path) -> bool {
    crate::config::read(home)
        .map(|cfg| auto_cleanup_settled_worktrees(&cfg))
        .unwrap_or(true)
}

fn canon_key(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn workspace_has_active_agent(host: &crate::host::Host, workspace_id: &str) -> bool {
    host.state.agents.iter().any(|(id, a)| {
        a["workspaceId"].as_str() == Some(workspace_id)
            && (matches!(a["status"].as_str(), Some("running" | "initializing"))
                || host.has_live_session(id))
    })
}

/// Component-aware path containment check in both directions so opening a workspace
/// at `<managed-worktree>/packages/app` protects `<managed-worktree>` from deletion.
pub(crate) fn paths_overlap(ref_dir: &Path, candidate: &Path) -> bool {
    ref_dir.starts_with(candidate) || candidate.starts_with(ref_dir)
}

/// Returns `true` only when `worker` is a supervised (non-promoted) child whose
/// parent conversation is archived. Promoted conversations own their checkout
/// independently and must never be cleaned up because their former parent was archived.
fn is_supervised_parent_archived(state: &crate::state::State, worker: &Value) -> bool {
    if worker
        .pointer("/lineage/visibility")
        .and_then(Value::as_str)
        == Some("promoted")
    {
        return false;
    }
    worker
        .pointer("/lineage/parentAgentId")
        .and_then(Value::as_str)
        .and_then(|pid| state.agents.get(pid))
        .is_some_and(|p| !p["archivedAt"].is_null())
}

struct ReferencedDirs {
    active_workspaces: Vec<(String, PathBuf)>,
    active_agents: Vec<(String, PathBuf)>,
    all_set: HashSet<PathBuf>,
    all_paths: Vec<PathBuf>,
}

impl ReferencedDirs {
    fn build(host: &crate::host::Host) -> Self {
        let mut active_ws_ids: HashSet<&str> = HashSet::new();
        let mut active_agents: Vec<(String, PathBuf)> = Vec::new();
        let mut all_set: HashSet<PathBuf> = HashSet::new();
        for (id, a) in &host.state.agents {
            let live = a["archivedAt"].is_null()
                || matches!(a["status"].as_str(), Some("running" | "initializing"))
                || host.has_live_session(id);
            if live && let Some(ws_id) = a["workspaceId"].as_str() {
                active_ws_ids.insert(ws_id);
            }
            for d in [
                a["cwd"].as_str(),
                a.pointer("/lineage/worktreeDir").and_then(Value::as_str),
                a.pointer("/lineage/runDir").and_then(Value::as_str),
            ]
            .into_iter()
            .flatten()
            .filter(|d| !d.is_empty())
            {
                let canon = canon_key(Path::new(d));
                all_set.insert(canon.clone());
                if live {
                    active_agents.push((id.clone(), canon));
                }
            }
        }
        let mut active_workspaces: Vec<(String, PathBuf)> = Vec::new();
        for (id, w) in &host.state.workspaces {
            let Some(d) = w["workspaceDirectory"].as_str().filter(|d| !d.is_empty()) else {
                continue;
            };
            let canon = canon_key(Path::new(d));
            all_set.insert(canon.clone());
            if w["archivedAt"].is_null() || active_ws_ids.contains(id.as_str()) {
                active_workspaces.push((id.clone(), canon));
            }
        }
        let all_paths: Vec<PathBuf> = all_set.iter().cloned().collect();
        Self {
            active_workspaces,
            active_agents,
            all_set,
            all_paths,
        }
    }

    fn is_referenced_active(
        &self,
        target_key: &Path,
        skip_workspace_id: Option<&str>,
        skip_agent_id: Option<&str>,
    ) -> bool {
        if self.active_workspaces.iter().any(|(id, path)| {
            skip_workspace_id != Some(id.as_str()) && paths_overlap(path, target_key)
        }) {
            return true;
        }
        self.active_agents
            .iter()
            .any(|(id, path)| skip_agent_id != Some(id.as_str()) && paths_overlap(path, target_key))
    }

    fn is_referenced_any(&self, target_key: &Path) -> bool {
        self.all_set.contains(target_key)
            || self
                .all_paths
                .iter()
                .any(|path| paths_overlap(path, target_key))
    }
}

pub(crate) fn is_dir_referenced_active(
    host: &crate::host::Host,
    target_key: &Path,
    skip_workspace_id: Option<&str>,
    skip_agent_id: Option<&str>,
) -> bool {
    ReferencedDirs::build(host).is_referenced_active(target_key, skip_workspace_id, skip_agent_id)
}

pub(crate) fn is_dir_referenced_any(host: &crate::host::Host, target_key: &Path) -> bool {
    ReferencedDirs::build(host).is_referenced_any(target_key)
}

/// Called right after `checkout_merge_request` or `checkout_pr_merge_request`
/// succeeds in `cwd`. Records `mergedAt` and the confirmed `merged_head_sha`
/// on any matching active worktree workspace, and when `autoArchiveAfterMerge`
/// is enabled + the worktree is clean, idle, and matches the merged commit,
/// archives it (and reclaims disk immediately if configured).
pub async fn after_workspace_merge(
    shared: &Shared,
    cwd: &str,
    merged_head_sha: Option<&str>,
) -> Option<String> {
    let confirmed_sha = merged_head_sha
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let (home, ws_id, root, base, should_archive, cleanup_immediately) = {
        let mut host = shared.borrow_mut();
        let home = host.home.clone();
        let found = host
            .state
            .workspaces
            .iter()
            .find(|(_, w)| {
                w["archivedAt"].is_null()
                    && w["workspaceKind"] == "worktree"
                    && w["workspaceDirectory"].as_str() == Some(cwd)
            })
            .map(|(id, _)| id.clone())?;
        let (root, base) = if let Some(ws) = host.state.workspaces.get_mut(&found) {
            ws["mergedAt"] = now();
            if let Some(ref sha) = confirmed_sha {
                ws["mergedHeadSha"] = json!(sha);
            } else if let Some(obj) = ws.as_object_mut() {
                obj.remove("mergedHeadSha");
            }
            (
                ws["projectRootPath"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                ws.pointer("/gitRuntime/baseBranch")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
        } else {
            return None;
        };
        let _ = host.persist();
        let config = crate::config::read(&home).unwrap_or(Value::Null);
        let auto_archive = auto_archive_after_merge(&config)
            && git::is_managed_worktree_path(&home, cwd)
            && !workspace_has_active_agent(&host, &found);
        let immediate = archived_cleanup_min_age_secs(&config) == Some(0);
        (home, found, root, base, auto_archive, immediate)
    };
    if !should_archive {
        return None;
    }
    if git::is_worktree_clean(cwd).await != Ok(true) {
        return None;
    }
    // Verify local HEAD actually matches the confirmed merged commit (or is an ancestor of base)
    // so an unpushed local commit beyond a merged PR never gets auto-archived.
    let local_matches_merged = match confirmed_sha.as_deref() {
        Some(expected) => git::head_sha(cwd).await.is_some_and(|cur| cur == expected),
        None => git::is_branch_merged(&root, cwd, base.as_deref()).await,
    };
    if !local_matches_merged {
        return None;
    }
    let archived_children = {
        let mut host = shared.borrow_mut();
        let still_ok = host.state.workspaces.get(&ws_id).is_some_and(|w| {
            w["archivedAt"].is_null()
                && w["workspaceKind"] == "worktree"
                && w["workspaceDirectory"].as_str() == Some(cwd)
        }) && !workspace_has_active_agent(&host, &ws_id);
        if still_ok {
            host.archive_workspace_now(&ws_id)
                .map(|(_, children)| children)
        } else {
            None
        }
    };
    let Some(archived_children) = archived_children else {
        return None;
    };
    let _ = home;
    if !archived_children.is_empty() {
        spawn_cleanup_workers(shared, archived_children, true);
    }
    if cleanup_immediately {
        let shared = shared.clone();
        let id = ws_id.clone();
        tokio::task::spawn_local(async move {
            let _ = cleanup_archived_workspace(shared, id).await;
        });
    }
    Some(ws_id)
}

/// Spawns immediate safe cleanup for a freshly archived workspace when
/// `archivedWorktreeCleanup == "immediate"`.
pub fn maybe_cleanup_archived_workspace(shared: &Shared, workspace_id: String) {
    let should = {
        let host = shared.borrow();
        let config = crate::config::read(&host.home).unwrap_or(Value::Null);
        archived_cleanup_min_age_secs(&config) == Some(0)
            && host
                .state
                .workspaces
                .get(&workspace_id)
                .is_some_and(|w| w["workspaceKind"] == "worktree" && !w["archivedAt"].is_null())
    };
    if should {
        let shared = shared.clone();
        tokio::task::spawn_local(async move {
            let _ = cleanup_archived_workspace(shared, workspace_id).await;
        });
    }
}

/// Safely removes the managed checkout directory of an archived `worktree`
/// workspace when it is clean, idle, and merged (either merged via Aries or
/// ancestor of its base branch). Keeps the local git branch intact.
pub async fn cleanup_archived_workspace(
    shared: Shared,
    workspace_id: String,
) -> Result<bool, String> {
    let (home, dir, root, base, merged_head_sha) = {
        let host = shared.borrow();
        let Some(ws) = host.state.workspaces.get(&workspace_id) else {
            return Ok(false);
        };
        if ws["workspaceKind"] != "worktree"
            || ws["archivedAt"].is_null()
            || !ws["worktreeCleanedAt"].is_null()
        {
            return Ok(false);
        }
        if workspace_has_active_agent(&host, &workspace_id) {
            return Ok(false);
        }
        let dir = ws["workspaceDirectory"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let root = ws["projectRootPath"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if !git::is_managed_worktree_path(&host.home, &dir) {
            return Ok(false);
        }
        let base = ws
            .pointer("/gitRuntime/baseBranch")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let merged_head_sha = (!ws["mergedAt"].is_null())
            .then(|| ws["mergedHeadSha"].as_str().map(str::to_owned))
            .flatten();
        (host.home.clone(), dir, root, base, merged_head_sha)
    };

    if !Path::new(&dir).is_dir() {
        let mut host = shared.borrow_mut();
        if let Some(ws) = host.state.workspaces.get_mut(&workspace_id)
            && !ws["archivedAt"].is_null()
            && ws["worktreeCleanedAt"].is_null()
        {
            ws["worktreeCleanedAt"] = now();
            let _ = host.persist();
        }
        return Ok(false);
    }

    if git::is_worktree_clean(&dir).await != Ok(true) {
        return Ok(false);
    }
    let merged_at_matches_head = match merged_head_sha.as_deref() {
        Some(expected_sha) => git::head_sha(&dir)
            .await
            .is_some_and(|cur| cur == expected_sha),
        None => false,
    };
    if !merged_at_matches_head && !git::is_branch_merged(&root, &dir, base.as_deref()).await {
        return Ok(false);
    }

    // Re-verify still archived, idle, and not referenced by any other active workspace/worker after async git checks.
    {
        let host = shared.borrow();
        let target_key = canon_key(Path::new(&dir));
        let ok = host.state.workspaces.get(&workspace_id).is_some_and(|ws| {
            ws["workspaceKind"] == "worktree"
                && !ws["archivedAt"].is_null()
                && ws["worktreeCleanedAt"].is_null()
        }) && !workspace_has_active_agent(&host, &workspace_id)
            && !is_dir_referenced_active(&host, &target_key, Some(&workspace_id), None);
        if !ok {
            return Ok(false);
        }
    }

    git::remove_archived_workspace_worktree(&home, &root, &dir).await?;
    {
        let mut host = shared.borrow_mut();
        if let Some(ws) = host.state.workspaces.get_mut(&workspace_id) {
            ws["worktreeCleanedAt"] = now();
            let _ = host.persist();
        }
    }
    Ok(true)
}

/// Safely removes one settled (or archived & clean) worker's isolated worktree
/// or run directory. Returns `Ok(true)` if disk state was removed.
pub async fn cleanup_worker_if_safe(
    shared: &Shared,
    worker_id: &str,
    allow_archived_clean: bool,
) -> Result<bool, String> {
    let (home, wt_info, run_dir_info, settled) = {
        let mut host = shared.borrow_mut();
        let home = host.home.clone();
        let parent_cwd = host
            .state
            .agents
            .get(worker_id)
            .and_then(|w| w.pointer("/lineage/parentAgentId").and_then(Value::as_str))
            .and_then(|pid| host.state.agents.get(pid))
            .and_then(|p| p["cwd"].as_str())
            .map(str::to_owned);
        let parent_archived = host
            .state
            .agents
            .get(worker_id)
            .is_some_and(|w| is_supervised_parent_archived(&host.state, w));
        let Some(w) = host.state.agents.get_mut(worker_id) else {
            return Ok(false);
        };
        if matches!(w["status"].as_str(), Some("running" | "initializing"))
            || w.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
            || w.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true)
            || w.pointer("/lineage/worktreeRemoved")
                .and_then(Value::as_bool)
                == Some(true)
        {
            return Ok(false);
        }
        let settled = !w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
            || !w.pointer("/lineage/settledAt").is_none_or(Value::is_null);
        let archived = !w["archivedAt"].is_null();
        if !settled && !(allow_archived_clean && (archived || parent_archived)) {
            return Ok(false);
        }
        let wt = w
            .pointer("/lineage/worktreeDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|dir| {
                (
                    w.pointer("/lineage/repoRoot")
                        .and_then(Value::as_str)
                        .or(parent_cwd.as_deref())
                        .unwrap_or(dir)
                        .to_owned(),
                    dir.to_owned(),
                    w.pointer("/lineage/worktreeBranch")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    w.pointer("/lineage/baseSha")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            });
        let rdir = (w.pointer("/lineage/isolation").and_then(Value::as_str)
            == Some("isolated-dir"))
        .then(|| {
            w.pointer("/lineage/runDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .flatten();
        if wt.is_none() && rdir.is_none() {
            return Ok(false);
        }
        if let Some((ref _root, ref dir, _, _)) = wt
            && !git::is_managed_worktree_path(&home, dir)
        {
            return Ok(false);
        }
        if w["lineage"].is_object() {
            w["lineage"]["cleaning"] = json!(true);
        }
        (home, wt, rdir, settled)
    };

    let result: Result<bool, String> = async {
        if let Some((root, dir, branch, base_sha)) = wt_info {
            let exists = Path::new(&dir).is_dir();
            if !settled {
                if exists && git::is_worktree_clean(&dir).await != Ok(true) {
                    return Ok(false);
                }
                if let Some(ref br) = branch
                    && git::branch_has_changes_since(&root, br, base_sha.as_deref()).await
                {
                    return Ok(false);
                }
            }
            // Re-verify ownership, live status, and active overlapping references after async git checks.
            {
                let host = shared.borrow();
                let target_key = canon_key(Path::new(&dir));
                let still_eligible =
                    host.state.agents.get(worker_id).is_some_and(|w| {
                        let s = !w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                            || !w.pointer("/lineage/settledAt").is_none_or(Value::is_null);
                        let a = !w["archivedAt"].is_null();
                        let pa = is_supervised_parent_archived(&host.state, w);
                        !matches!(w["status"].as_str(), Some("running" | "initializing"))
                            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                            && (s || (allow_archived_clean && (a || pa)))
                    }) && !is_dir_referenced_active(&host, &target_key, None, Some(worker_id));
                if !still_eligible {
                    return Ok(false);
                }
            }
            if exists {
                git::remove_worker_worktree(&root, &dir, true).await?;
            }
            if let Some(ref br) = branch {
                let _ = git::delete_worker_branch(&root, br).await;
            }
            return Ok(true);
        }
        if let Some(dir) = run_dir_info {
            let p = Path::new(&dir);
            if !settled && p.is_dir() && dir_has_any_file(p) {
                return Ok(false);
            }
            {
                let host = shared.borrow();
                let target_key = canon_key(p);
                if is_dir_referenced_active(&host, &target_key, None, Some(worker_id)) {
                    return Ok(false);
                }
            }
            orchestration::remove_isolated_run_dir_async(&home, &dir).await;
            return Ok(true);
        }
        Ok(false)
    }
    .await;

    let mut host = shared.borrow_mut();
    if let Some(w) = host.state.agents.get_mut(worker_id)
        && let Some(lineage) = w["lineage"].as_object_mut()
    {
        lineage.remove("cleaning");
        if matches!(result, Ok(true)) {
            lineage.insert("worktreeRemoved".into(), json!(true));
        }
    }
    if matches!(result, Ok(true)) {
        let _ = host.persist();
        host.update_agent(worker_id);
    }
    result
}

fn dir_has_any_file(path: &Path) -> bool {
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                return true;
            }
            if meta.is_dir() && !meta.file_type().is_symlink() {
                stack.push(entry.path());
            }
        }
    }
    false
}

/// Spawns async cleanup for a list of settled/archived child workers when
/// `orchestration.autoCleanupSettledWorktrees` is enabled.
pub fn spawn_cleanup_workers(shared: &Shared, worker_ids: Vec<String>, allow_archived_clean: bool) {
    if worker_ids.is_empty() {
        return;
    }
    let enabled = {
        let host = shared.borrow();
        auto_cleanup_settled_enabled(&host.home)
    };
    if !enabled {
        return;
    }
    let shared = shared.clone();
    tokio::task::spawn_local(async move {
        for wid in worker_ids {
            let _ = cleanup_worker_if_safe(&shared, &wid, allow_archived_clean).await;
        }
    });
}

struct SweepGuard(Shared);
impl Drop for SweepGuard {
    fn drop(&mut self) {
        self.0.borrow_mut().worktree_sweep_running = false;
    }
}

/// Runs a non-overlapping background sweep of eligible archived workspace
/// worktrees and settled orchestration worker worktrees / run directories.
pub fn spawn_periodic_sweep(shared: &Shared) {
    {
        let mut host = shared.borrow_mut();
        if host.worktree_sweep_running {
            return;
        }
        host.worktree_sweep_running = true;
    }
    let shared = shared.clone();
    tokio::task::spawn_local(async move {
        let _guard = SweepGuard(shared.clone());
        let (ws_ids, worker_ids) = {
            let host = shared.borrow();
            let config = crate::config::read(&host.home).unwrap_or(Value::Null);
            let mut ws_ids = Vec::new();
            if let Some(min_age) = archived_cleanup_min_age_secs(&config) {
                for (id, ws) in &host.state.workspaces {
                    if ws["workspaceKind"] != "worktree"
                        || ws["archivedAt"].is_null()
                        || !ws["worktreeCleanedAt"].is_null()
                    {
                        continue;
                    }
                    let dir = ws["workspaceDirectory"].as_str().unwrap_or_default();
                    if !git::is_managed_worktree_path(&host.home, dir) || !Path::new(dir).is_dir() {
                        continue;
                    }
                    let age = age_secs_of(ws["archivedAt"].as_str()).unwrap_or(0);
                    if age >= min_age {
                        ws_ids.push(id.clone());
                    }
                }
            }
            let mut worker_ids = Vec::new();
            if auto_cleanup_settled_worktrees(&config) {
                for (id, w) in &host.state.agents {
                    if matches!(w["status"].as_str(), Some("running" | "initializing"))
                        || w.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                        || w.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true)
                        || w.pointer("/lineage/worktreeRemoved")
                            .and_then(Value::as_bool)
                            == Some(true)
                    {
                        continue;
                    }
                    let has_dir = w
                        .pointer("/lineage/worktreeDir")
                        .and_then(Value::as_str)
                        .is_some_and(|d| !d.is_empty() && Path::new(d).is_dir())
                        || w.pointer("/lineage/runDir")
                            .and_then(Value::as_str)
                            .is_some_and(|d| !d.is_empty() && Path::new(d).is_dir());
                    if !has_dir {
                        continue;
                    }
                    let archived = !w["archivedAt"].is_null();
                    let settled_ts = w
                        .pointer("/lineage/appliedAt")
                        .and_then(Value::as_str)
                        .or_else(|| w.pointer("/lineage/settledAt").and_then(Value::as_str));
                    let parent_archived = is_supervised_parent_archived(&host.state, w);
                    if archived || parent_archived {
                        worker_ids.push((id.clone(), true));
                    } else if let Some(ts) = settled_ts {
                        // Give user-owned empty workers a 10-minute grace period for follow-ups;
                        // applied/merged or agent-managed workers can be swept right away.
                        let reason = w.pointer("/lineage/settledReason").and_then(Value::as_str);
                        let managed_by = w.pointer("/lineage/managedBy").and_then(Value::as_str);
                        let grace = if reason == Some("empty") && managed_by != Some("agent") {
                            600
                        } else {
                            0
                        };
                        if age_secs_of(Some(ts)).unwrap_or(0) >= grace {
                            worker_ids.push((id.clone(), false));
                        }
                    }
                }
            }
            (ws_ids, worker_ids)
        };

        for ws_id in ws_ids {
            let _ = cleanup_archived_workspace(shared.clone(), ws_id).await;
        }
        for (wid, allow_archived_clean) in worker_ids {
            let _ = cleanup_worker_if_safe(&shared, &wid, allow_archived_clean).await;
        }
    });
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Bucket {
    Active,
    Cleanable,
    Skipped,
}

enum CleanTarget {
    Workspace(String),
    Worker {
        id: String,
        allow_archived_clean: bool,
    },
    OrphanWorktree(PathBuf),
}

struct ClassifiedEntry {
    path: PathBuf,
    bucket: Bucket,
    target: Option<CleanTarget>,
}

async fn classify_managed_dirs(shared: &Shared) -> Vec<ClassifiedEntry> {
    struct WsSnap {
        id: String,
        dir: PathBuf,
        root: String,
        base: Option<String>,
        archived: bool,
        merged_head_sha: Option<String>,
        active_agent: bool,
    }
    struct WorkerSnap {
        id: String,
        dir: PathBuf,
        is_worktree: bool,
        root: String,
        branch: Option<String>,
        base_sha: Option<String>,
        running: bool,
        settled: bool,
        archived: bool,
        parent_archived: bool,
    }

    let (home, mut ws_snaps, mut worker_snaps) = {
        let host = shared.borrow();
        let home = host.home.clone();
        let ws_snaps: Vec<WsSnap> = host
            .state
            .workspaces
            .iter()
            .filter_map(|(id, ws)| {
                if ws["workspaceKind"] != "worktree" {
                    return None;
                }
                let dir = ws["workspaceDirectory"].as_str()?;
                if !git::is_managed_worktree_path(&home, dir) {
                    return None;
                }
                Some(WsSnap {
                    id: id.clone(),
                    dir: PathBuf::from(dir),
                    root: ws["projectRootPath"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    base: ws
                        .pointer("/gitRuntime/baseBranch")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    archived: !ws["archivedAt"].is_null(),
                    merged_head_sha: (!ws["mergedAt"].is_null())
                        .then(|| ws["mergedHeadSha"].as_str().map(str::to_owned))
                        .flatten(),
                    active_agent: workspace_has_active_agent(&host, id),
                })
            })
            .collect();
        let worker_snaps: Vec<WorkerSnap> = host
            .state
            .agents
            .iter()
            .filter_map(|(id, w)| {
                let running = matches!(w["status"].as_str(), Some("running" | "initializing"))
                    || w.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                    || w.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true);
                let settled = !w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                    || !w.pointer("/lineage/settledAt").is_none_or(Value::is_null);
                let archived = !w["archivedAt"].is_null();
                let parent_archived = is_supervised_parent_archived(&host.state, w);
                if let Some(wt) = w
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && git::is_managed_worktree_path(&home, s))
                {
                    let parent_cwd = w
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .and_then(|pid| host.state.agents.get(pid))
                        .and_then(|p| p["cwd"].as_str());
                    return Some(WorkerSnap {
                        id: id.clone(),
                        dir: PathBuf::from(wt),
                        is_worktree: true,
                        root: w
                            .pointer("/lineage/repoRoot")
                            .and_then(Value::as_str)
                            .or(parent_cwd)
                            .unwrap_or(wt)
                            .to_owned(),
                        branch: w
                            .pointer("/lineage/worktreeBranch")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        base_sha: w
                            .pointer("/lineage/baseSha")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        running,
                        settled,
                        archived,
                        parent_archived,
                    });
                }
                if w.pointer("/lineage/isolation").and_then(Value::as_str) == Some("isolated-dir")
                    && let Some(rdir) = w
                        .pointer("/lineage/runDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                {
                    return Some(WorkerSnap {
                        id: id.clone(),
                        dir: PathBuf::from(rdir),
                        is_worktree: false,
                        root: String::new(),
                        branch: None,
                        base_sha: None,
                        running,
                        settled,
                        archived,
                        parent_archived,
                    });
                }
                None
            })
            .collect();
        (home, ws_snaps, worker_snaps)
    };

    // Prioritize active entries first so an archived record sharing a directory never shadows an active one.
    ws_snaps.sort_by_key(|ws| ws.archived && !ws.active_agent);
    worker_snaps.sort_by_key(|w| !(w.running || (!w.settled && !w.archived && !w.parent_archived)));

    let refs = {
        let host = shared.borrow();
        ReferencedDirs::build(&host)
    };
    let mut out: Vec<ClassifiedEntry> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    for ws in ws_snaps {
        if !ws.dir.is_dir() {
            continue;
        }
        let key = canon_key(&ws.dir);
        if !seen.insert(key.clone()) {
            continue;
        }
        let overlapped_active = refs.is_referenced_active(&key, Some(&ws.id), None);
        let (bucket, target) = if !ws.archived || ws.active_agent || overlapped_active {
            (Bucket::Active, None)
        } else {
            let dir_str = ws.dir.to_string_lossy();
            let clean = git::is_worktree_clean(&dir_str).await == Ok(true);
            let merged_at_ok = match ws.merged_head_sha.as_deref() {
                Some(sha) => clean && git::head_sha(&dir_str).await.is_some_and(|h| h == sha),
                None => false,
            };
            let merged = clean
                && (merged_at_ok
                    || git::is_branch_merged(&ws.root, &dir_str, ws.base.as_deref()).await);
            if clean && merged {
                (Bucket::Cleanable, Some(CleanTarget::Workspace(ws.id)))
            } else {
                (Bucket::Skipped, None)
            }
        };
        out.push(ClassifiedEntry {
            path: ws.dir,
            bucket,
            target,
        });
    }

    for w in worker_snaps {
        if !w.dir.is_dir() {
            continue;
        }
        let key = canon_key(&w.dir);
        if !seen.insert(key.clone()) {
            continue;
        }
        let overlapped_active = refs.is_referenced_active(&key, None, Some(&w.id));
        let (bucket, target) = if w.running || overlapped_active {
            (Bucket::Active, None)
        } else if w.settled {
            (
                Bucket::Cleanable,
                Some(CleanTarget::Worker {
                    id: w.id,
                    allow_archived_clean: false,
                }),
            )
        } else if w.archived || w.parent_archived {
            let clean_and_empty = if w.is_worktree {
                let dir_str = w.dir.to_string_lossy();
                let clean = git::is_worktree_clean(&dir_str).await == Ok(true);
                let unchanged = match w.branch.as_deref() {
                    Some(br) => {
                        !git::branch_has_changes_since(&w.root, br, w.base_sha.as_deref()).await
                    }
                    None => true,
                };
                clean && unchanged
            } else {
                !dir_has_any_file(&w.dir)
            };
            if clean_and_empty {
                (
                    Bucket::Cleanable,
                    Some(CleanTarget::Worker {
                        id: w.id,
                        allow_archived_clean: true,
                    }),
                )
            } else {
                (Bucket::Skipped, None)
            }
        } else {
            (Bucket::Active, None)
        };
        out.push(ClassifiedEntry {
            path: w.dir,
            bucket,
            target,
        });
    }

    // Any remaining directories directly under `<home>/worktrees/` are orphans not
    // referenced by any workspace or worker in state.json.
    let wt_root = home.join("worktrees");
    if let Ok(entries) = std::fs::read_dir(&wt_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() || entry.file_type().is_ok_and(|t| t.is_symlink()) {
                continue;
            }
            let key = canon_key(&p);
            if !seen.insert(key.clone()) {
                continue;
            }
            let referenced = refs.is_referenced_any(&key);
            if referenced {
                out.push(ClassifiedEntry {
                    path: p,
                    bucket: Bucket::Active,
                    target: None,
                });
                continue;
            }
            let dir_str = p.to_string_lossy();
            let clean = match git::is_worktree_clean(&dir_str).await {
                Ok(c) => c,
                Err(_) => !p.join(".git").exists(),
            };
            let (bucket, target) = if clean {
                (
                    Bucket::Cleanable,
                    Some(CleanTarget::OrphanWorktree(p.clone())),
                )
            } else {
                (Bucket::Skipped, None)
            };
            out.push(ClassifiedEntry {
                path: p,
                bucket,
                target,
            });
        }
    }

    out
}

async fn summarize_entries(entries: &[ClassifiedEntry]) -> Value {
    let paths: Vec<PathBuf> = entries.iter().map(|e| e.path.clone()).collect();
    let sizes: HashMap<PathBuf, u64> = tokio::task::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|p| {
                let b = git::dir_size_bytes(&p);
                (p, b)
            })
            .collect()
    })
    .await
    .unwrap_or_default();

    let (mut active_count, mut active_bytes) = (0u64, 0u64);
    let (mut cleanable_count, mut cleanable_bytes) = (0u64, 0u64);
    let (mut skipped_count, mut skipped_bytes) = (0u64, 0u64);

    for entry in entries {
        let bytes = sizes.get(&entry.path).copied().unwrap_or(0);
        match entry.bucket {
            Bucket::Active => {
                active_count += 1;
                active_bytes = active_bytes.saturating_add(bytes);
            }
            Bucket::Cleanable => {
                cleanable_count += 1;
                cleanable_bytes = cleanable_bytes.saturating_add(bytes);
            }
            Bucket::Skipped => {
                skipped_count += 1;
                skipped_bytes = skipped_bytes.saturating_add(bytes);
            }
        }
    }

    json!({
        "totalCount": active_count + cleanable_count + skipped_count,
        "totalBytes": active_bytes.saturating_add(cleanable_bytes).saturating_add(skipped_bytes),
        "activeCount": active_count,
        "activeBytes": active_bytes,
        "cleanableCount": cleanable_count,
        "cleanableBytes": cleanable_bytes,
        "skippedCount": skipped_count,
        "skippedBytes": skipped_bytes,
    })
}

/// Returns live storage statistics across managed worktrees and isolated worker runs.
pub async fn storage_report(shared: &Shared) -> Result<Value, String> {
    let entries = classify_managed_dirs(shared).await;
    Ok(summarize_entries(&entries).await)
}

pub async fn cleanup_all_eligible(shared: &Shared) -> Result<Value, String> {
    let entries = classify_managed_dirs(shared).await;
    let home = shared.borrow().home.clone();
    let all_paths: Vec<PathBuf> = entries.iter().map(|e| e.path.clone()).collect();
    let size_map: HashMap<PathBuf, u64> = tokio::task::spawn_blocking(move || {
        all_paths
            .into_iter()
            .map(|p| {
                let b = git::dir_size_bytes(&p);
                (p, b)
            })
            .collect()
    })
    .await
    .unwrap_or_default();

    let mut cleaned_count = 0u64;
    let mut freed_bytes = 0u64;
    let mut active_count = 0u64;
    let mut active_bytes = 0u64;
    let mut skipped_count = 0u64;
    let mut skipped_bytes = 0u64;

    for entry in entries {
        let bytes = size_map.get(&entry.path).copied().unwrap_or(0);
        match entry.bucket {
            Bucket::Active => {
                active_count += 1;
                active_bytes = active_bytes.saturating_add(bytes);
                continue;
            }
            Bucket::Skipped => {
                skipped_count += 1;
                skipped_bytes = skipped_bytes.saturating_add(bytes);
                continue;
            }
            Bucket::Cleanable => {}
        }
        let Some(target) = entry.target else {
            skipped_count += 1;
            skipped_bytes = skipped_bytes.saturating_add(bytes);
            continue;
        };
        let removed = match target {
            CleanTarget::Workspace(id) => cleanup_archived_workspace(shared.clone(), id)
                .await
                .unwrap_or(false),
            CleanTarget::Worker {
                id,
                allow_archived_clean,
            } => cleanup_worker_if_safe(shared, &id, allow_archived_clean)
                .await
                .unwrap_or(false),
            CleanTarget::OrphanWorktree(path) => {
                let path_str = path.to_string_lossy().into_owned();
                if git::is_managed_worktree_path(&home, &path_str) {
                    let clean = match git::is_worktree_clean(&path_str).await {
                        Ok(c) => c,
                        Err(_) => !path.join(".git").exists(),
                    };
                    let still_orphan = clean && {
                        let host = shared.borrow();
                        !is_dir_referenced_any(&host, &canon_key(&path))
                    };
                    if still_orphan {
                        tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&path))
                            .await
                            .is_ok_and(|res| res.is_ok())
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
        };
        if removed {
            cleaned_count += 1;
            freed_bytes = freed_bytes.saturating_add(bytes);
        } else {
            skipped_count += 1;
            skipped_bytes = skipped_bytes.saturating_add(bytes);
        }
    }

    let storage = json!({
        "totalCount": active_count + skipped_count,
        "totalBytes": active_bytes.saturating_add(skipped_bytes),
        "activeCount": active_count,
        "activeBytes": active_bytes,
        "cleanableCount": 0u64,
        "cleanableBytes": 0u64,
        "skippedCount": skipped_count,
        "skippedBytes": skipped_bytes,
    });
    Ok(json!({
        "cleanedCount": cleaned_count,
        "freedBytes": freed_bytes,
        "skippedCount": skipped_count,
        "storage": storage,
    }))
}
