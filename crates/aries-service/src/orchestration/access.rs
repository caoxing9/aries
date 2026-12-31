use super::wiring::{can_message_in, can_orchestrate_in};
use crate::{host::Host, provider, state::State};
use serde_json::Value;
use std::path::Path;

pub(crate) fn access_policy_for(agent: &Value) -> provider::AccessPolicy {
    use provider::AccessPolicy;
    let lineage = &agent["lineage"];
    if lineage["visibility"] != "supervised"
        || agent["parentAgentId"].as_str().is_none()
        || lineage["role"] == "handoff"
    {
        return AccessPolicy::Standard;
    }
    match lineage["isolation"].as_str() {
        Some("shared-readonly") => AccessPolicy::ReadOnly,
        Some("worktree") => AccessPolicy::IsolatedDir {
            git_dir: lineage["worktreeGitDir"]
                .as_str()
                .filter(|dir| !dir.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    agent["cwd"]
                        .as_str()
                        .and_then(crate::git::resolve_worktree_git_dir)
                }),
        },
        Some("isolated-dir") => AccessPolicy::IsolatedDir { git_dir: None },
        _ => AccessPolicy::Standard,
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
    if crate::peers::is_folder_ask(request) {
        return None;
    }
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
    let access_policy = access_policy_for(agent);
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
