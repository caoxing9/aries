use super::OrchMcpTool;
use serde_json::{Value, json};

pub(crate) fn mcp_instructions(messages_only: bool) -> &'static str {
    if messages_only {
        "Send messages to other Aries conversations the user mentioned using orch_send."
    } else {
        "Cross-provider async collaboration via dedicated orch_* tools (orch_targets, orch_route, orch_delegate, orch_wait, orch_send, orch_status, orch_read, orch_diff, orch_artifacts, orch_apply, orch_cleanup, orch_cancel, orch_board, orch_subagents). Use the requested saved @role even on the same provider. Use agentHost only when the user requests a paired computer. Use native tools for other same-provider work on this computer. Choose notifyParent per task (default true). Follow each response's next field. Never write discovery scripts or polling loops."
    }
}

pub(crate) fn mcp_tools(messages_only: bool) -> Vec<Value> {
    if messages_only {
        return vec![messages_only_send_schema()];
    }
    OrchMcpTool::ALL.into_iter().map(tool_schema).collect()
}

fn messages_only_send_schema() -> Value {
    json!({
        "name": OrchMcpTool::Send.tool_name(),
        "description": "Send a message to another Aries conversation the user mentioned.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workerId": {"type": "string", "description": "That conversation's Aries id"},
                "prompt": {"type": "string", "description": "The message"}
            },
            "required": ["workerId", "prompt"]
        }
    })
}

pub(crate) fn tool_schema(tool: OrchMcpTool) -> Value {
    match tool {
        OrchMcpTool::Targets => json!({
            "name": tool.tool_name(),
            "description": "List ready providers, saved @roles, models, efforts, quota, and allowAutoRoute flags, and in agentHosts the paired computers whose agents can be used, with their status and models.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Route => json!({
            "name": tool.tool_name(),
            "description": "Preview which provider and model a target or route spec resolves to without spawning.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": {"type": "string"},
                    "route": {"type": "object"},
                    "agentHost": {"type": "string", "description": "Name or id of a paired computer from orch_targets agentHosts: its agent works on this computer's folder. Fails when it cannot be reached; never runs here instead."}
                }
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Delegate => json!({
            "name": tool.tool_name(),
            "description": "Delegate to a saved @role or provider. Use readonly for reviews. Use native tools for other same-provider work on this computer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "prompt": {"type": "string"},
                    "to": {"type": "string"},
                    "route": {"type": "object"},
                    "agentHost": {"type": "string", "description": "Paired computer from orch_targets; its agent works on the folder here."},
                    "role": {"type": "string", "description": "Execution defaults only. Use to=@name for a saved role."},
                    "isolation": {"type": "string", "enum": ["readonly", "isolated", "worktree", "shared"]},
                    "context": {"type": "string", "enum": ["clean", "brief", "diff", "attach", "fork"]},
                    "path": {"type": "string"},
                    "notifyParent": {"type": "boolean"},
                    "group": {"type": "string"},
                    "label": {"type": "string"},
                    "effort": {"type": "string"}
                },
                "required": ["prompt"]
            }
        }),
        OrchMcpTool::Status => json!({
            "name": tool.tool_name(),
            "description": "Check worker phase, live activity, waiting approvals, and unread completions.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"}
                }
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Wait => json!({
            "name": tool.tool_name(),
            "description": "Block without polling until targeted worker(s) settle or pause for human approval.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"},
                    "workerIds": {"type": "array", "items": {"type": "string"}},
                    "group": {"type": "string"},
                    "all": {"type": "boolean"}
                }
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Send => json!({
            "name": tool.tool_name(),
            "description": "Send a message to an existing worker or mentioned Aries conversation.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"},
                    "prompt": {"type": "string"},
                    "mode": {"type": "string", "enum": ["queue", "steer", "interrupt"]},
                    "notifyParent": {"type": "boolean", "description": "Return this worker task's result to the lead. Defaults to true for new tasks. Live steering keeps the current task's delivery."}
                },
                "required": ["workerId", "prompt"]
            }
        }),
        OrchMcpTool::Read => json!({
            "name": tool.tool_name(),
            "description": "Read a worker's reply and execution evidence.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"},
                    "offset": {"type": "integer"},
                    "full": {"type": "boolean"}
                },
                "required": ["workerId"]
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Diff => json!({
            "name": tool.tool_name(),
            "description": "Inspect uncommitted worktree diff produced by a worker.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"}
                },
                "required": ["workerId"]
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Artifacts => json!({
            "name": tool.tool_name(),
            "description": "List or read files produced in a worker's isolated output directory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"},
                    "path": {"type": "string"}
                },
                "required": ["workerId"]
            },
            "annotations": {"readOnlyHint": true}
        }),
        OrchMcpTool::Apply => json!({
            "name": tool.tool_name(),
            "description": "Apply verified changes from an agent-managed worker worktree or isolated output dir.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"},
                    "path": {"type": "string"},
                    "paths": {"type": "array", "items": {"type": "string"}},
                    "removeWorktree": {"type": "boolean"},
                    "overwrite": {"type": "boolean"}
                },
                "required": ["workerId"]
            }
        }),
        OrchMcpTool::Cleanup => json!({
            "name": tool.tool_name(),
            "description": "Clean up a settled worker and remove its worktree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"},
                    "force": {"type": "boolean"}
                },
                "required": ["workerId"]
            }
        }),
        OrchMcpTool::Cancel => json!({
            "name": tool.tool_name(),
            "description": "Cancel a running worker.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workerId": {"type": "string"}
                },
                "required": ["workerId"]
            }
        }),
        OrchMcpTool::Board => json!({
            "name": tool.tool_name(),
            "description": "List, read, publish, update, or delete shared collaboration board notes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "op": {"type": "string", "enum": ["list", "read", "publish", "update", "delete"]},
                    "itemId": {"type": "string"},
                    "title": {"type": "string"},
                    "kind": {"type": "string", "enum": ["note", "file", "diff", "verdict"]},
                    "prompt": {"type": "string"},
                    "path": {"type": "string"},
                    "clearAll": {"type": "boolean"}
                },
                "required": ["op"]
            }
        }),
        OrchMcpTool::Subagents => json!({
            "name": tool.tool_name(),
            "description": "List or clean up finished native provider sub-agents.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "op": {"type": "string", "enum": ["list", "delete", "cleanup"]},
                    "subagentId": {"type": "string"},
                    "subagentIds": {"type": "array", "items": {"type": "string"}},
                    "all": {"type": "boolean"},
                    "force": {"type": "boolean"}
                },
                "required": ["op"]
            }
        }),
    }
}
