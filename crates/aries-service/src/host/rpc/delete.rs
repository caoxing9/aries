use super::super::{
    Shared,
    history_sync::{Told, tell_codex},
};
use serde_json::{Value, json};
use std::path::PathBuf;

struct SurvivorRefs {
    paths: Vec<PathBuf>,
    root_ids: Vec<String>,
}

pub(super) async fn handle(
    shared: &Shared,
    request: &Value,
    reply: impl Fn(Value) -> Value,
) -> Result<Value, String> {
    let (gone, git_cleanups, dirs_to_remove, run_dirs_to_remove, home) = {
        let mut host = shared.borrow_mut();
        let mut gone: Vec<String> = Vec::new();
        for id in request["agentIds"].as_array().ok_or("Missing agentIds")? {
            let id = id.as_str().ok_or("Invalid agentIds")?;
            let Some(agent) = host.state.agents.get(id) else {
                continue;
            };
            if agent["archivedAt"].is_null() {
                return Err("Only an archived conversation can be deleted".into());
            }
            for id in std::iter::once(id.to_owned())
                .chain(crate::orchestration::workers_under(&host.state, id))
            {
                if !gone.contains(&id) {
                    gone.push(id);
                }
            }
        }

        let mut git_cleanups: Vec<(String, Option<String>, Option<String>)> = Vec::new();
        let mut run_dirs: Vec<String> = Vec::new();
        let mut board_roots: Vec<String> = Vec::new();
        for id in &gone {
            if let Some(agent) = host.state.agents.get(id) {
                let wt_dir = agent
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let wt_branch = agent
                    .pointer("/lineage/worktreeBranch")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                if wt_dir.is_some() || wt_branch.is_some() {
                    let repo_root = agent
                        .pointer("/lineage/repoRoot")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            agent
                                .pointer("/lineage/workspaceDir")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        })
                        .or(wt_dir.as_deref())
                        .unwrap_or_default()
                        .to_owned();
                    if !repo_root.is_empty() {
                        git_cleanups.push((repo_root, wt_dir, wt_branch));
                    }
                }
                if let Some(run_dir) = agent
                    .pointer("/lineage/runDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    run_dirs.push(run_dir.to_owned());
                }
                if let Some(root_id) = agent
                    .pointer("/lineage/rootAgentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    && (!host.state.agents.contains_key(root_id)
                        || gone.iter().any(|g| g == root_id))
                    && (host.state.boards.contains_key(root_id)
                        || crate::orchestration::board_dir(&host.home, root_id).exists())
                    && !board_roots.iter().any(|b| b == root_id)
                {
                    board_roots.push(root_id.to_owned());
                }
            }
            if (host.state.boards.contains_key(id)
                || crate::orchestration::board_dir(&host.home, id).exists())
                && !board_roots.iter().any(|b| b == id)
            {
                board_roots.push(id.clone());
            }
        }

        let survivor_refs = {
            let mut paths = Vec::new();
            let mut root_ids = Vec::new();
            for (aid, agent) in &host.state.agents {
                if gone.contains(aid) {
                    continue;
                }
                for p in [
                    agent["cwd"].as_str(),
                    agent.pointer("/lineage/runDir").and_then(Value::as_str),
                ]
                .into_iter()
                .flatten()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                {
                    let pb = PathBuf::from(p);
                    paths.push(std::fs::canonicalize(&pb).unwrap_or(pb));
                }
                for rid in [
                    agent
                        .pointer("/lineage/rootAgentId")
                        .and_then(Value::as_str),
                    agent["parentAgentId"].as_str(),
                    agent
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str),
                ]
                .into_iter()
                .flatten()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                {
                    root_ids.push(rid.to_owned());
                }
            }
            SurvivorRefs { paths, root_ids }
        };

        let mut removed_boards: Vec<String> = Vec::new();
        let mut dirs_to_remove: Vec<PathBuf> = Vec::new();
        let mut run_dirs_to_remove: Vec<String> = Vec::new();
        let home = host.home.clone();
        for run_dir in run_dirs {
            let pb = PathBuf::from(&run_dir);
            let canon = std::fs::canonicalize(&pb).unwrap_or(pb);
            let used_by_survivor = survivor_refs
                .paths
                .iter()
                .any(|sp| sp == &canon || sp.starts_with(&canon));
            if !used_by_survivor {
                run_dirs_to_remove.push(run_dir);
            }
        }
        for board_id in board_roots {
            let bdir = crate::orchestration::board_dir(&home, &board_id);
            let canon_bdir = std::fs::canonicalize(&bdir).unwrap_or_else(|_| bdir.clone());
            let has_surviving_path = survivor_refs
                .paths
                .iter()
                .any(|sp| sp.starts_with(&canon_bdir) || sp.starts_with(&bdir));
            let has_surviving_ref = survivor_refs.root_ids.iter().any(|r| r == &board_id);
            if !has_surviving_path && !has_surviving_ref {
                let (existed, dir) =
                    crate::orchestration::take_board_for_root(&home, &mut host.state, &board_id);
                if existed {
                    removed_boards.push(board_id);
                }
                if let Some(dir) = dir {
                    dirs_to_remove.push(dir);
                }
            } else if has_surviving_path && !has_surviving_ref {
                let (existed, dir) =
                    crate::orchestration::take_board_shared_only(&home, &mut host.state, &board_id);
                if existed {
                    removed_boards.push(board_id);
                }
                if let Some(dir) = dir {
                    dirs_to_remove.push(dir);
                }
            }
        }

        tell_codex(&host, &gone, &Told::Archived(false));
        host.forget(&gone).map_err(|error| error.to_string())?;
        for agent in &gone {
            host.publish("agent_update", json!({"kind": "remove", "agentId": agent}));
        }
        for board_id in removed_boards {
            host.publish(
                "board_update",
                json!({"kind": "remove", "boardId": board_id}),
            );
        }
        (gone, git_cleanups, dirs_to_remove, run_dirs_to_remove, home)
    };

    for run_dir in run_dirs_to_remove {
        crate::orchestration::remove_isolated_run_dir_async(&home, &run_dir).await;
    }
    crate::orchestration::remove_dirs_blocking(dirs_to_remove).await;
    for (root, wt_dir, wt_branch) in git_cleanups {
        if let Some(dir) = wt_dir {
            let _ = crate::git::remove_worker_worktree(&root, &dir, true).await;
        }
        if let Some(branch) = wt_branch {
            let _ = crate::git::delete_worker_branch(&root, &branch).await;
        }
    }
    Ok(reply(json!({"agentIds": gone})))
}
