use super::ToolRequest;

pub(super) fn is_aries_orch_mcp_tool(name: &str) -> bool {
    let normalized = name.trim().strip_prefix("MCP Tool ").unwrap_or(name.trim());
    normalized == "aries_orch"
        || normalized.ends_with("__aries_orch")
        || normalized.ends_with(".aries_orch")
        || normalized.ends_with("/aries_orch")
        || normalized.ends_with(":aries_orch")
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
