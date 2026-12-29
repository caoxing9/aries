use super::{
    board::board_shared_dir_if_exists,
    wiring::{can_message_in, can_orchestrate_in},
};
use crate::{host::Host, provider, state::State};
use serde_json::Value;
use std::path::Path;

pub(crate) fn access_policy_for(
    home: &Path,
    config: &Value,
    state: &State,
    agent: &Value,
) -> provider::AccessPolicy {
    let Some(lineage) = agent.get("lineage").filter(|v| v.is_object()) else {
        return provider::AccessPolicy::Standard;
    };
    let is_supervised = lineage["visibility"].as_str() == Some("supervised")
        && lineage["role"].as_str() != Some("handoff")
        && agent["parentAgentId"].as_str().is_some();
    if !is_supervised {
        return provider::AccessPolicy::Standard;
    }
    let agent_id = agent["id"].as_str().unwrap_or_default();
    let isolation = lineage["isolation"].as_str().unwrap_or_default();
    let board_shared = (!agent_id.is_empty())
        .then(|| board_shared_dir_if_exists(home, state, agent_id))
        .flatten();
    let parent_cwd = agent["parentAgentId"]
        .as_str()
        .and_then(|pid| state.agents.get(pid))
        .and_then(|p| p["cwd"].as_str())
        .filter(|s| !s.is_empty());
    let prov = agent["provider"].as_str().unwrap_or_default();
    let fam = provider::family(prov, &config["providers"][prov]).unwrap_or(prov);
    let mode = agent["currentModeId"].as_str().unwrap_or_default();
    let autonomous = provider::mode_rank(fam, mode) >= 2;
    match isolation {
        "shared-readonly" => provider::AccessPolicy::ReadOnly,
        "worktree" => {
            let Some(wt_dir) = lineage["worktreeDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))
            else {
                return provider::AccessPolicy::Standard;
            };
            let workspace_dir = lineage["workspaceDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| lineage["repoRoot"].as_str().filter(|s| !s.is_empty()))
                .or(parent_cwd)
                .unwrap_or(wt_dir)
                .to_owned();
            let git_dir = lineage["worktreeGitDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| crate::git::resolve_worktree_git_dir(wt_dir));
            provider::AccessPolicy::IsolatedDir {
                run_dir: wt_dir.to_owned(),
                workspace_dir,
                board_shared_dir: board_shared,
                git_dir,
                autonomous,
            }
        }
        "isolated-dir" => {
            let Some(run_dir) = lineage["runDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))
            else {
                return provider::AccessPolicy::Standard;
            };
            let workspace_dir = lineage["workspaceDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or(parent_cwd)
                .unwrap_or(run_dir)
                .to_owned();
            provider::AccessPolicy::IsolatedDir {
                run_dir: run_dir.to_owned(),
                workspace_dir,
                board_shared_dir: board_shared,
                git_dir: None,
                autonomous,
            }
        }
        "shared-rw" => {
            let Some(ws_dir) = agent["cwd"].as_str().filter(|s| !s.is_empty()) else {
                return provider::AccessPolicy::Standard;
            };
            provider::AccessPolicy::SharedWorkspace {
                workspace_dir: ws_dir.to_owned(),
            }
        }
        _ => provider::AccessPolicy::Standard,
    }
}

pub(crate) fn auto_answer_permission(
    host: &Host,
    agent_id: &str,
    request: &Value,
) -> Option<Value> {
    auto_answer_permission_in(&host.home, &host.state, agent_id, request)
}

pub(super) fn auto_answer_permission_in(
    home: &Path,
    state: &State,
    agent_id: &str,
    request: &Value,
) -> Option<Value> {
    let agent = state.agents.get(agent_id)?;
    let config = crate::config::read(home).unwrap_or(Value::Null);
    let prov = agent["provider"].as_str().unwrap_or_default();
    let family = provider::family(prov, &config["providers"][prov]).unwrap_or("claude");
    let mode = agent["currentModeId"].as_str().unwrap_or_default();
    let cwd = agent["cwd"].as_str().unwrap_or_default();
    let additional_directories: Vec<String> = agent["additionalDirectories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let access_policy = access_policy_for(home, &config, state, agent);
    let orchestration = crate::policy::OrchestrationPolicy {
        can_orchestrate: can_orchestrate_in(Some(home), state, agent_id),
        can_message: can_message_in(Some(home), state, agent_id),
        aries_home: Some(home.to_path_buf()),
        memory: crate::memory::enabled(&config),
        todo: crate::todo::enabled(&config),
        borrowed: agent["cwd"]
            .as_str()
            .is_some_and(|cwd| crate::borrow::of_cwd(home, cwd).is_some()),
    };
    let ctx = crate::policy::PolicyContext {
        cwd,
        additional_directories: &additional_directories,
        mode_rank: provider::mode_rank(family, mode),
        access_policy: &access_policy,
        orchestration: &orchestration,
        is_acp: provider::uses_acp_permission_protocol(family),
    };
    crate::policy::evaluate_asked(&ctx, request).to_response()
}
