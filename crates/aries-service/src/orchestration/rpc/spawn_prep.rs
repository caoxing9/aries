use super::super::{
    MAX_CONTEXT_TOTAL_CHARS,
    board::{
        board_runs_dir, board_shared_dir_if_exists, ensure_board, remove_isolated_run_dir_async,
    },
    context::{
        SpawnContextAttachment, SpawnContextSpec, build_handoff_brief, build_side_context_brief,
        format_review_diff_context, normalize_isolation, read_attached_board_item,
        read_attached_context_file,
    },
    now, truncate_chars,
};
use crate::{
    git,
    host::{self, Host},
    provider,
    state::State,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) struct SpawnPlan {
    pub(super) mention: bool,
    pub(super) agent_initiated: bool,
    pub(super) prompt: String,
    pub(super) role: String,
    pub(super) isolation: String,
    pub(super) wake_group: Option<String>,
    pub(super) label: Option<String>,
    pub(super) context_spec: Option<SpawnContextSpec>,
    pub(super) notify_parent: bool,
    pub(super) mention_task: Option<String>,
    pub(super) home: PathBuf,
    pub(super) parent_id: String,
    pub(super) root_id: String,
    pub(super) automation_run_id: Option<String>,
    pub(super) automation_run_was_running: bool,
    pub(super) stopped_at_step1: bool,
    pub(super) parent_cwd: String,
    pub(super) workspace_id: String,
    pub(super) child_depth: u8,
    pub(super) remaining_depth: u8,
    pub(super) effective_timeout_secs: Option<u64>,
    pub(super) parent_rank: u8,
    pub(super) parent_provider: String,
    pub(super) parent_session_id: Option<String>,
    pub(super) agent_host: Option<Value>,
    pub(super) target_provider: String,
    pub(super) target_family: &'static str,
    pub(super) target_model: Option<String>,
    pub(super) route_reason: Option<String>,
    pub(super) used_fallback: bool,
    pub(super) target_thinking: Option<String>,
    pub(super) child_mode: String,
    pub(super) agent_role: Option<crate::roles::AgentRole>,
    pub(super) resolved_attachments: Vec<String>,
}

pub(super) struct PreparedWorkspace {
    pub(super) isolation: &'static str,
    pub(super) worktree: Option<Value>,
    pub(super) side_git_snapshot: Option<String>,
    pub(super) wants_review_diff: bool,
    pub(super) review_diff: Option<git::ReviewDiff>,
}

fn trimmed_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().map(str::trim).filter(|s| !s.is_empty())
}

pub(super) fn resolve_context_attachments(
    home: &Path,
    state: &State,
    root_id: &str,
    cwd: &str,
    context_spec: Option<&SpawnContextSpec>,
) -> Result<Vec<String>, String> {
    let Some(ctx) = context_spec else {
        return Ok(Vec::new());
    };
    ctx.attachments
        .iter()
        .map(|att| match att {
            SpawnContextAttachment::Message { text: body, label } => Ok(match label.as_deref() {
                Some(lbl) => format!("### Attached Message ({lbl})\n{body}"),
                None => format!("### Attached Message\n{body}"),
            }),
            SpawnContextAttachment::File { path } => {
                read_attached_context_file(home, root_id, cwd, path)
            }
            SpawnContextAttachment::Board { item_id } => {
                read_attached_board_item(home, state, root_id, item_id)
            }
        })
        .collect()
}

pub(super) async fn prepare_workspace(
    plan: &SpawnPlan,
    from_dirty: bool,
) -> Result<PreparedWorkspace, String> {
    let has_git_head = git::head_sha(&plan.parent_cwd).await.is_some();
    let isolation = normalize_isolation(Some(&plan.isolation), has_git_head);
    let worktree = if isolation == "worktree" {
        let wt_label = plan.label.as_deref().unwrap_or(&plan.role);
        Some(
            git::worktree_for_worker(&plan.home, &plan.parent_cwd, None, wt_label, from_dirty)
                .await?,
        )
    } else {
        None
    };
    let side_git_snapshot = if plan.context_spec.as_ref().is_some_and(|c| c.mode == "fork") {
        git::workspace_snapshot(&plan.parent_cwd, 3_000).await
    } else {
        None
    };
    let wants_review_diff = plan
        .context_spec
        .as_ref()
        .is_some_and(|c| c.mode == "diff" || c.include_diff);
    let review_diff = if wants_review_diff {
        git::review_diff_context(&plan.parent_cwd, 24_000).await
    } else {
        None
    };
    Ok(PreparedWorkspace {
        isolation,
        worktree,
        side_git_snapshot,
        wants_review_diff,
        review_diff,
    })
}

pub(super) async fn cleanup_prepared_workspace(
    home: &Path,
    worktree: Option<&Value>,
    allocated_run_dir: Option<&str>,
) {
    if let Some(wt) = worktree
        && let (Some(root), Some(dir)) = (wt["repoRoot"].as_str(), wt["path"].as_str())
    {
        let _ = git::remove_worker_worktree(root, dir, true).await;
        if let Some(branch) = wt["branch"].as_str() {
            let _ = git::delete_worker_branch(root, branch).await;
        }
    }
    if let Some(run_dir) = allocated_run_dir {
        remove_isolated_run_dir_async(home, run_dir).await;
    }
}

fn prepare_child_dirs(
    host: &mut Host,
    worker_id: &str,
    plan: &SpawnPlan,
    prepared: &PreparedWorkspace,
    allocated_run_dir: &mut Option<String>,
) -> Result<(Option<String>, Option<String>, String), String> {
    let board_shared = if prepared.isolation == "isolated-dir"
        || plan.target_provider != plan.parent_provider
        || plan.agent_initiated
    {
        let root_ws = host
            .state
            .agents
            .get(&plan.root_id)
            .and_then(|a| a["cwd"].as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&plan.parent_cwd)
            .to_owned();
        Some(
            ensure_board(host, &plan.root_id, &root_ws)?
                .display()
                .to_string(),
        )
    } else {
        board_shared_dir_if_exists(&host.home, &host.state, &plan.parent_id)
    };
    let isolated_run_dir = if prepared.isolation == "isolated-dir" {
        let run_path = board_runs_dir(&host.home, &plan.root_id).join(worker_id);
        fs::create_dir_all(&run_path)
            .map_err(|e| format!("Could not create isolated run directory: {e}"))?;
        let dir_str = fs::canonicalize(&run_path)
            .unwrap_or(run_path)
            .display()
            .to_string();
        *allocated_run_dir = Some(dir_str.clone());
        Some(dir_str)
    } else {
        None
    };
    let child_cwd = prepared
        .worktree
        .as_ref()
        .and_then(|w| w["path"].as_str())
        .or(isolated_run_dir.as_deref())
        .unwrap_or(&plan.parent_cwd)
        .to_owned();
    Ok((board_shared, isolated_run_dir, child_cwd))
}

fn build_lineage(
    plan: &SpawnPlan,
    prepared: &PreparedWorkspace,
    isolated_run_dir: Option<&str>,
    managed_by: &str,
    origin_turn_key: Option<&str>,
) -> Value {
    let mut lineage = json!({
        "parentAgentId": plan.parent_id,
        "rootAgentId": plan.root_id,
        "role": plan.role,
        "visibility": "supervised",
        "isolation": prepared.isolation,
        "managedBy": managed_by,
        "depth": plan.child_depth,
        "label": plan.label,
        "wakeGroupId": plan.wake_group,
        "notifyParent": plan.notify_parent,
    });
    if let Some(turn_key) = origin_turn_key {
        lineage["originTurnKey"] = json!(turn_key);
    }
    if let Some(ref task) = plan.mention_task {
        lineage["userMention"] = json!(true);
        lineage["mentionTask"] = json!(task);
    }
    if let Some(ref run_id) = plan.automation_run_id {
        lineage["automationRunId"] = json!(run_id);
    }
    if let Some(secs) = plan.effective_timeout_secs {
        lineage["timeoutSecs"] = json!(secs);
    }
    if let Some(ref reason) = plan.route_reason {
        lineage["routeReason"] = json!(reason);
    }
    if let Some(wt) = &prepared.worktree {
        lineage["worktreeDir"] = wt["path"].clone();
        lineage["workspaceDir"] = json!(plan.parent_cwd);
        if !wt["gitDir"].is_null() {
            lineage["worktreeGitDir"] = wt["gitDir"].clone();
        }
        lineage["worktreeBranch"] = wt["branch"].clone();
        lineage["baseSha"] = wt["baseSha"].clone();
        lineage["repoRoot"] = wt["repoRoot"].clone();
        if wt["fromDirty"] == true {
            lineage["fromDirty"] = json!(true);
        }
        if wt.pointer("/setupResult/ok") == Some(&json!(false))
            && let Some(warn) = wt.pointer("/setupResult/warning").and_then(Value::as_str)
        {
            lineage["setupWarning"] = json!(warn);
        }
    }
    if let Some(run_dir) = isolated_run_dir {
        lineage["runDir"] = json!(run_dir);
        lineage["workspaceDir"] = json!(plan.parent_cwd);
    }
    lineage
}

fn build_fallback_context(
    host: &mut Host,
    worker_id: &str,
    plan: &SpawnPlan,
    prepared: &PreparedWorkspace,
    child_cwd: &str,
) -> (Option<String>, Option<String>) {
    let inline_only = plan.agent_host.is_some();
    let mut review_diff_dir: Option<String> = None;
    let fallback = if let Some(ref ctx) = plan.context_spec {
        let mut sections: Vec<String> = Vec::new();
        if ctx.mode == "fork"
            && let Some(brief) = build_side_context_brief(
                host,
                &plan.parent_id,
                prepared.side_git_snapshot.as_deref(),
                8_000,
            )
        {
            sections.push(format!(
                "[Aries Side Chat · Parent Conversation Context]\n{brief}\n[End parent context]"
            ));
        }
        if ctx.mode == "brief"
            && let Ok(brief_val) = build_handoff_brief(host, &plan.parent_id, None, 8_000)
            && let Some(brief) = trimmed_field(&brief_val, "brief")
        {
            sections.push(format!(
                "[Aries Parent Conversation Brief]\n{brief}\n[End brief]"
            ));
        }
        if !plan.resolved_attachments.is_empty() {
            sections.push(format!(
                "[Aries Attached Context]\n{}\n[End attached context]",
                plan.resolved_attachments.join("\n\n")
            ));
        }
        if (ctx.mode == "diff" || ctx.include_diff)
            && let Some(diff) = prepared.review_diff.as_ref()
        {
            let kept_here = git::ReviewDiff {
                full_patch: diff.full_patch.clone().filter(|_| !inline_only),
                ..diff.clone()
            };
            sections.push(format_review_diff_context(
                &host.home,
                worker_id,
                child_cwd,
                &kept_here,
                &mut review_diff_dir,
            ));
        }
        (!sections.is_empty())
            .then(|| truncate_chars(&sections.join("\n\n"), MAX_CONTEXT_TOTAL_CHARS))
    } else {
        None
    };
    (fallback, review_diff_dir)
}

fn hosted_instructions(isolation: &str) -> Option<&'static str> {
    match isolation {
        "shared-readonly" => Some(
            "The folder is READ-ONLY for you: use folder_list, folder_read, folder_search and commands that only read. Writes are refused. Do not exit plan mode. Reply directly with your findings.",
        ),
        "isolated-dir" => Some(
            "The folder is an ISOLATED output directory made for this task, empty at first. Write all reports, notes, scripts and data in it. The project the task came from is not in it and cannot be reached: work from what the task says, and say so if something is missing.",
        ),
        "shared-rw" => Some(
            "The folder is the shared project itself. The parent conversation and other workers may be changing files in it at the same time: touch only the files your task needs, and do not revert, reformat or delete changes you did not make.",
        ),
        _ => None,
    }
}

fn build_worker_instructions(
    plan: &SpawnPlan,
    isolation: &str,
    child_cwd: &str,
    isolated_run_dir: Option<&str>,
    board_shared: Option<&str>,
) -> Option<String> {
    if plan.agent_host.is_some() {
        return hosted_instructions(isolation).map(str::to_owned);
    }
    if isolation == "shared-readonly" {
        Some(format!(
            "You are in a READ-ONLY workspace at `{child_cwd}`. Inspect files with read and search tools. Do not modify files or exit plan mode. Reply directly with your findings."
        ))
    } else if let Some(run_dir) = isolated_run_dir {
        let board_note = board_shared
            .map(|s| format!(" Use `aries board read` to read shared board items. The shared directory `{s}` may require approval. Publish notes and files via `orch_board` (`op: \"publish\"`) or `aries board publish`."))
            .unwrap_or_default();
        Some(format!(
            "You are running in an ISOLATED output directory (`{run_dir}`, your current working directory). Write all new or modified files, reports, notes, scripts, or data inside `{run_dir}`. Treat the main workspace at `{}` as READ-ONLY. Your provider may require approval to read files outside the output directory.{board_note}",
            plan.parent_cwd
        ))
    } else if isolation == "shared-rw" {
        Some(format!(
            "You are working directly in the shared workspace `{child_cwd}`. The parent conversation and other workers may be changing files here at the same time: touch only the files your task needs, and do not revert, reformat or delete changes you did not make."
        ))
    } else {
        None
    }
}

fn build_provider_prompt(
    plan: &SpawnPlan,
    isolation: &str,
    isolated_run_dir: Option<&str>,
    has_fork: bool,
) -> String {
    let prompt = if has_fork
        && plan.target_family == "claude"
        && let Some(role) = &plan.agent_role
    {
        role.prompt(&plan.prompt)
    } else {
        plan.prompt.clone()
    };
    if plan.agent_initiated {
        let iso_note = if isolation == "shared-readonly" {
            " You are running in READ-ONLY mode in the shared workspace: inspect files/diffs only and DO NOT modify files."
                .to_owned()
        } else if plan.agent_host.is_some() {
            String::new()
        } else if let Some(run_dir) = isolated_run_dir {
            format!(
                " You are running in an isolated output directory (`{run_dir}`); keep `{}` read-only and request access if needed. Write your outputs inside `{run_dir}`.",
                plan.parent_cwd
            )
        } else {
            String::new()
        };
        format!(
            "[Aries Delegated Task · from parent `{}` · role `{}` · isolation `{}`]{iso_note}\n\
             When finished, summarize your concrete findings/changes clearly in your final reply. \
             Do NOT call `orch_send` or `aries worker send` back to your parent.\n\n{}",
            plan.parent_id,
            plan.agent_role.as_ref().map_or(&plan.role, |r| &r.name),
            isolation,
            prompt
        )
    } else if has_fork && plan.agent_role.is_none() && isolation == "shared-readonly" {
        format!(
            "[Aries Side Question · READ-ONLY]\n\
             Answer concisely from this conversation's context without modifying files or calling ExitPlanMode.\n\n{}",
            prompt
        )
    } else {
        prompt
    }
}

pub(super) fn prepare_child_agent(
    host: &mut Host,
    worker_id: &str,
    plan: &SpawnPlan,
    prepared: &PreparedWorkspace,
    managed_by: &str,
    allocated_run_dir: &mut Option<String>,
) -> Result<(Value, String), String> {
    let (board_shared, isolated_run_dir, child_cwd) =
        prepare_child_dirs(host, worker_id, plan, prepared, allocated_run_dir)?;
    let created = now();
    let inherited_feature_values = host
        .state
        .agents
        .get(&plan.parent_id)
        .filter(|_| plan.agent_host.is_none() && plan.target_provider == plan.parent_provider)
        .and_then(|p| p.get("featureValues"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let features = if plan.agent_host.is_some() {
        Vec::new()
    } else {
        host::provider_features(
            &host.home,
            &plan.target_provider,
            Some(&child_cwd),
            &inherited_feature_values,
        )
    };
    let fork_from = (plan
        .context_spec
        .as_ref()
        .is_some_and(|c| c.mode == "fork" && !c.include_diff && c.attachments.is_empty())
        && plan.agent_host.is_none()
        && plan.target_provider == plan.parent_provider
        && child_cwd == plan.parent_cwd)
        .then(|| plan.parent_session_id.clone())
        .flatten();
    let (fork_fallback_context, review_diff_dir) =
        build_fallback_context(host, worker_id, plan, prepared, &child_cwd);
    let worker_instructions = build_worker_instructions(
        plan,
        prepared.isolation,
        &child_cwd,
        isolated_run_dir.as_deref(),
        board_shared.as_deref(),
    );
    let mut extra_dirs: Vec<String> = Vec::new();
    for dir in [
        isolated_run_dir
            .is_some()
            .then_some(plan.parent_cwd.as_str()),
        review_diff_dir.as_deref(),
        board_shared.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .filter(|d| plan.agent_host.is_none() && !d.is_empty() && *d != child_cwd.trim())
    {
        if !extra_dirs.iter().any(|existing| existing == dir) {
            extra_dirs.push(dir.to_owned());
        }
    }
    let provider_prompt = build_provider_prompt(
        plan,
        prepared.isolation,
        isolated_run_dir.as_deref(),
        fork_from.is_some(),
    );
    let origin_turn_key = host.current_turn_key(&plan.parent_id);
    let mut child = json!({
        "id": worker_id,
        "provider": plan.target_provider,
        "cwd": child_cwd,
        "workspaceId": plan.workspace_id,
        "parentAgentId": plan.parent_id,
        "status": "idle",
        "model": plan.target_model,
        "thinkingOptionId": plan.target_thinking,
        "labels": {},
        "currentModeId": plan.child_mode,
        "availableModes": provider::modes(plan.target_family),
        "pendingPermissions": [],
        "title": plan.label.clone().unwrap_or_else(|| truncate_chars(&plan.prompt, 64)),
        "titleCustom": plan.label.is_some(),
        "createdAt": created,
        "updatedAt": created,
        "lineage": build_lineage(
            plan,
            prepared,
            isolated_run_dir.as_deref(),
            managed_by,
            origin_turn_key.as_deref(),
        ),
    });
    if inherited_feature_values
        .as_object()
        .is_some_and(|map| !map.is_empty())
    {
        child["featureValues"] = inherited_feature_values;
    }
    if !features.is_empty() {
        child["features"] = Value::Array(features);
    }
    if !extra_dirs.is_empty() {
        child["additionalDirectories"] = json!(extra_dirs);
    }
    for (k, v) in [
        ("forkFrom", fork_from.as_deref()),
        ("forkFallbackContext", fork_fallback_context.as_deref()),
        ("workerInstructions", worker_instructions.as_deref()),
    ] {
        if let Some(val) = v {
            child[k] = json!(val);
        }
    }
    if let Some(role) = &plan.agent_role {
        role.attach(&mut child);
    }
    if let Some(agent_host) = &plan.agent_host {
        child["agentHost"] = agent_host.clone();
        child["agentHost"]["readOnly"] = json!(prepared.isolation == "shared-readonly");
    }
    if prepared.isolation == "shared-readonly" && prepared.wants_review_diff {
        child["reviewScope"] = json!(
            prepared
                .review_diff
                .as_ref()
                .map_or(&[][..], |diff| diff.scope.as_slice())
        );
    }
    Ok((child, provider_prompt))
}
