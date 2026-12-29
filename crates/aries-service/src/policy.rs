mod aries_cli;
mod classify;
mod git;
mod isolated;
mod paths;
mod readonly;
mod sed;

#[cfg(test)]
mod tests;

pub use aries_cli::is_safe_aries_orch_cli;
pub use classify::{is_read_tool, is_write_tool};
pub use isolated::is_safe_isolated_shell;
pub use readonly::is_safe_readonly_shell;

use crate::shell::extract_command;
use serde_json::{Value, json};
use std::{borrow::Cow, path::PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum AccessPolicy {
    #[default]
    Standard,
    ReadOnly,
    IsolatedDir {
        run_dir: String,
        workspace_dir: String,
        board_shared_dir: Option<String>,
        git_dir: Option<String>,
        autonomous: bool,
    },
    SharedWorkspace {
        workspace_dir: String,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OrchestrationPolicy {
    pub can_orchestrate: bool,
    pub can_message: bool,
    pub aries_home: Option<PathBuf>,
    pub memory: bool,
    pub todo: bool,
    pub borrowed: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct PolicyContext<'a> {
    pub cwd: &'a str,
    pub additional_directories: &'a [String],
    pub mode_rank: u8,
    pub access_policy: &'a AccessPolicy,
    pub orchestration: &'a OrchestrationPolicy,
    pub is_acp: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny { message: String },
    Ask,
}

impl Decision {
    pub fn to_response(&self) -> Option<Value> {
        match self {
            Decision::Allow => Some(json!({"behavior": "allow", "selectedActionId": "allow"})),
            Decision::Deny { message } => Some(json!({
                "behavior": "deny",
                "selectedActionId": "deny",
                "message": message,
            })),
            Decision::Ask => None,
        }
    }
}

#[derive(Debug)]
pub struct ToolRequest<'a> {
    pub kind: &'a str,
    pub name: &'a str,
    pub detail_type: &'a str,
    pub command: Option<Cow<'a, str>>,
    pub command_cwd: Option<&'a str>,
    pub file_paths: Vec<&'a str>,
}

impl<'a> ToolRequest<'a> {
    pub fn from_asked(request: &'a Value) -> Self {
        let kind = request["kind"].as_str().unwrap_or_default();
        let name = request["name"].as_str().unwrap_or_default();
        let detail = &request["detail"];
        let detail_type = detail["type"].as_str().unwrap_or_default();
        let input = &request["input"];

        let command = extract_command(detail.get("command"))
            .or_else(|| extract_command(input.get("command")))
            .or_else(|| extract_command(input.get("CommandLine")))
            .or_else(|| extract_command(input.get("command_line")))
            .or_else(|| extract_command(input.get("commandLine")));

        let command_cwd = detail["cwd"]
            .as_str()
            .or_else(|| input["cwd"].as_str())
            .or_else(|| input["Cwd"].as_str())
            .or_else(|| input["dir_path"].as_str())
            .or_else(|| input["directory"].as_str())
            .filter(|s| !s.trim().is_empty());

        let mut file_paths = Vec::new();
        for candidate in [
            detail["filePath"].as_str(),
            input["file_path"].as_str(),
            input["Path"].as_str(),
            input["path"].as_str(),
            input["absolute_path"].as_str(),
            input["TargetFile"].as_str(),
            input["notebook_path"].as_str(),
        ]
        .into_iter()
        .flatten()
        {
            let trimmed = candidate.trim();
            if !trimmed.is_empty() && !file_paths.contains(&trimmed) {
                file_paths.push(trimmed);
            }
        }

        Self {
            kind,
            name,
            detail_type,
            command,
            command_cwd,
            file_paths,
        }
    }
}

pub fn evaluate(ctx: &PolicyContext<'_>, req: &ToolRequest<'_>) -> Decision {
    if matches!(req.kind, "question" | "url") {
        return Decision::Ask;
    }

    if ctx.orchestration.borrowed {
        if crate::borrow::is_folder_tool(req.name)
            && (!matches!(ctx.access_policy, AccessPolicy::ReadOnly)
                || crate::borrow::is_reading_tool(req.name))
        {
            return Decision::Allow;
        }
        if classify::is_shell_tool(req) || is_write_tool(req) {
            return Decision::Deny {
                message: crate::borrow::NOT_HERE.to_owned(),
            };
        }
    }

    if ctx.orchestration.can_orchestrate {
        if !classify::is_shell_tool(req) && classify::is_aries_orch_mcp_tool(req.name) {
            return Decision::Allow;
        }
        if classify::is_shell_tool(req)
            && req.command.as_deref().is_some_and(is_safe_aries_orch_cli)
        {
            return Decision::Allow;
        }
        if let Some(home) = ctx.orchestration.aries_home.as_deref()
            && aries_cli::is_reading_aries_skill(home, req)
        {
            return Decision::Allow;
        }
    }

    if ctx.orchestration.can_message
        && ((!classify::is_shell_tool(req) && classify::is_aries_orch_mcp_tool(req.name))
            || (classify::is_shell_tool(req)
                && req
                    .command
                    .as_deref()
                    .is_some_and(aries_cli::is_safe_aries_send_cli)))
    {
        return Decision::Allow;
    }

    if ctx.orchestration.memory && crate::memory::is_memory_tool(req.name) {
        return Decision::Allow;
    }

    if ctx.orchestration.todo && crate::todo::is_todo_tool(req.name) {
        if matches!(ctx.access_policy, AccessPolicy::ReadOnly) {
            if crate::todo::is_readonly_todo_tool(req.name) {
                return Decision::Allow;
            }
            return Decision::Deny {
                message:
                    "Read-only sessions may only list follow-ups, not propose or resolve them."
                        .into(),
            };
        }
        return Decision::Allow;
    }

    match ctx.access_policy {
        AccessPolicy::ReadOnly => evaluate_readonly(req),
        AccessPolicy::IsolatedDir {
            run_dir,
            workspace_dir,
            board_shared_dir,
            git_dir,
            autonomous,
        } => evaluate_isolated_dir(
            ctx,
            req,
            run_dir,
            workspace_dir,
            board_shared_dir.as_deref(),
            git_dir.is_some(),
            *autonomous,
        ),
        AccessPolicy::SharedWorkspace { workspace_dir } => {
            evaluate_shared_workspace(ctx, req, workspace_dir)
        }
        AccessPolicy::Standard => {
            if ctx.is_acp {
                evaluate_acp_standard(ctx, req)
            } else {
                Decision::Ask
            }
        }
    }
}

pub fn evaluate_asked(ctx: &PolicyContext<'_>, request: &Value) -> Decision {
    let req = ToolRequest::from_asked(request);
    evaluate(ctx, &req)
}

fn evaluate_readonly(req: &ToolRequest<'_>) -> Decision {
    if classify::is_plan_exit(req) {
        return Decision::Deny {
            message: "Read-only side/review session: reply directly with your findings in text instead of calling ExitPlanMode.".to_owned(),
        };
    }
    if is_write_tool(req) {
        return Decision::Deny {
            message: "Read-only worker: file modifications are not permitted. Inspect and reply without editing files.".to_owned(),
        };
    }
    if is_read_tool(req) {
        return Decision::Allow;
    }
    if classify::is_shell_tool(req) {
        if req.command.as_deref().is_some_and(is_safe_readonly_shell) {
            return Decision::Allow;
        }
        return Decision::Deny {
            message: "Read-only session: only strictly read-only inspection is permitted. Use file read/search tools and the provided workspace context instead.".to_owned(),
        };
    }
    Decision::Deny {
        message: format!(
            "Read-only session: tool '{}' is not permitted. Answer directly using file read/search tools and the provided context.",
            if req.name.is_empty() {
                "unknown"
            } else {
                req.name
            }
        ),
    }
}

fn evaluate_isolated_dir(
    ctx: &PolicyContext<'_>,
    req: &ToolRequest<'_>,
    run_dir: &str,
    workspace_dir: &str,
    board_shared_dir: Option<&str>,
    is_git_worktree: bool,
    autonomous: bool,
) -> Decision {
    if is_read_tool(req) {
        return Decision::Allow;
    }
    if ctx.mode_rank >= 4 {
        return Decision::Allow;
    }
    if !autonomous || ctx.mode_rank < 2 {
        return Decision::Ask;
    }
    if is_write_tool(req) {
        if paths::writes_within_roots(req, run_dir, &[]) {
            return Decision::Allow;
        }
        return Decision::Ask;
    }
    if classify::is_shell_tool(req) {
        if req.command.as_deref().is_some_and(|cmd| {
            is_safe_isolated_shell(
                cmd,
                req.command_cwd,
                run_dir,
                workspace_dir,
                board_shared_dir,
                is_git_worktree,
                ctx.orchestration.aries_home.as_deref(),
            )
        }) {
            return Decision::Allow;
        }
        return Decision::Ask;
    }
    Decision::Ask
}

fn evaluate_shared_workspace(
    ctx: &PolicyContext<'_>,
    req: &ToolRequest<'_>,
    workspace_dir: &str,
) -> Decision {
    if is_read_tool(req) {
        return Decision::Allow;
    }
    if ctx.mode_rank >= 4 {
        return Decision::Allow;
    }
    if ctx.mode_rank >= 2 && is_write_tool(req) {
        if paths::writes_within_roots(req, workspace_dir, ctx.additional_directories) {
            return Decision::Allow;
        }
        return Decision::Ask;
    }
    if classify::is_shell_tool(req) && req.command.as_deref().is_some_and(is_safe_readonly_shell) {
        return Decision::Allow;
    }
    Decision::Ask
}

fn evaluate_acp_standard(ctx: &PolicyContext<'_>, req: &ToolRequest<'_>) -> Decision {
    if is_read_tool(req) {
        return Decision::Allow;
    }
    if ctx.mode_rank >= 4 {
        return Decision::Allow;
    }
    if ctx.mode_rank >= 2 && is_write_tool(req) && !req.file_paths.is_empty() {
        let roots = paths::allowed_roots(ctx.cwd, ctx.additional_directories);
        if req
            .file_paths
            .iter()
            .all(|p| paths::path_within_any(p, &roots, false))
        {
            return Decision::Allow;
        }
    }
    Decision::Ask
}
