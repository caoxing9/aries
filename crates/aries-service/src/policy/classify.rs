use super::{PolicyContext, ToolRequest};
use crate::orchestration::{
    OrchMcpCall, OrchMcpQualifier, OrchMcpTool, ParsedOrchMcpCall, parse_orch_mcp_call,
};

fn parse_authorized_orch_mcp_tool(
    ctx: &PolicyContext<'_>,
    req: &ToolRequest<'_>,
) -> Option<ParsedOrchMcpCall> {
    if is_shell_tool(req) {
        return None;
    }
    let parsed = parse_orch_mcp_call(req.name)?;
    match parsed.qualifier {
        OrchMcpQualifier::ServerQualified => Some(parsed),
        OrchMcpQualifier::AcpTitle if ctx.is_acp && req.detail_type == "mcp" => Some(parsed),
        OrchMcpQualifier::AcpTitle | OrchMcpQualifier::Bare => None,
    }
}

pub(super) fn is_aries_orch_mcp_tool(ctx: &PolicyContext<'_>, req: &ToolRequest<'_>) -> bool {
    parse_authorized_orch_mcp_tool(ctx, req).is_some()
}

pub(super) fn is_aries_orch_send_mcp_tool(ctx: &PolicyContext<'_>, req: &ToolRequest<'_>) -> bool {
    matches!(
        parse_authorized_orch_mcp_tool(ctx, req).map(|parsed| parsed.call),
        Some(OrchMcpCall::Tool(OrchMcpTool::Send) | OrchMcpCall::LegacyMultiplex)
    )
}

pub(super) fn is_plan_exit(req: &ToolRequest<'_>) -> bool {
    req.kind == "plan" || req.name == "ExitPlanMode" || req.detail_type == "plan"
}

pub(super) fn is_shell_tool(req: &ToolRequest<'_>) -> bool {
    if req.detail_type == "mcp" {
        return false;
    }
    req.detail_type == "shell"
        || matches!(
            req.name,
            "Bash" | "shell" | "run_command" | "run_shell_command" | "execute"
        )
}

pub fn is_read_tool(req: &ToolRequest<'_>) -> bool {
    if req.detail_type == "mcp" {
        return false;
    }
    matches!(req.detail_type, "read" | "search" | "think")
        || matches!(
            req.name,
            "Read"
                | "Grep"
                | "Glob"
                | "LS"
                | "NotebookRead"
                | "ViewFile"
                | "read_file"
                | "read_many_files"
                | "view_file"
                | "view_file_outline"
                | "view_code_item"
                | "list_dir"
                | "list_directory"
                | "grep_search"
                | "find_by_name"
                | "glob"
                | "grep"
        )
}

pub fn is_write_tool(req: &ToolRequest<'_>) -> bool {
    if req.detail_type == "mcp" {
        return false;
    }
    matches!(req.detail_type, "edit" | "write")
        || matches!(
            req.name,
            "Edit"
                | "Write"
                | "MultiEdit"
                | "NotebookEdit"
                | "apply_patch"
                | "write_file"
                | "edit_file"
                | "write_to_file"
                | "replace_file_content"
                | "multi_replace_file_content"
                | "delete_file"
        )
}
