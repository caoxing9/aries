use super::super::router::agent_route_or_default;
use super::OrchMcpTool;
use serde_json::{Value, json};

pub(crate) fn mcp_tool_request(
    tool_name: &str,
    token: &str,
    args: &Value,
    messages_only: bool,
) -> Result<(OrchMcpTool, Value), String> {
    let Some(tool) = OrchMcpTool::from_tool_name(tool_name.trim()) else {
        if messages_only {
            return Err(format!(
                "Unknown orchestration tool `{tool_name}`. Use `orch_send`."
            ));
        }
        let available = OrchMcpTool::ALL
            .iter()
            .map(|t| t.tool_name())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(format!(
            "Unknown orchestration tool `{tool_name}`. Available tools: {available}."
        ));
    };
    if messages_only && tool != OrchMcpTool::Send {
        return Err(
            "Cross-provider collaboration is off in settings: only `orch_send` to a conversation the user mentioned works"
                .into(),
        );
    }
    let request = match tool {
        OrchMcpTool::Targets => json!({
            "type": "agent.orchestration.targets.request",
            "token": token,
        }),
        OrchMcpTool::Route => json!({
            "type": "agent.orchestration.route.request",
            "token": token,
            "to": args["to"],
            "route": args["route"],
            "agentHost": args["agentHost"],
        }),
        OrchMcpTool::Delegate => {
            let to = args["to"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let picks_default = !token.trim().is_empty() && args["agentHost"].is_null();
            let route =
                agent_route_or_default(args.get("route"), to, picks_default).unwrap_or(Value::Null);
            json!({
                "type": "agent.worker.spawn.request",
                "token": token,
                "to": args["to"],
                "agentHost": args["agentHost"],
                "route": route,
                "context": mcp_delegate_context(args),
                "prompt": args["prompt"],
                "role": args["role"],
                "isolation": args["isolation"],
                "wakeGroupId": args["group"],
                "label": args["label"],
                "thinkingOptionId": args["effort"],
                "notifyParent": args["notifyParent"].as_bool().unwrap_or(true),
            })
        }
        OrchMcpTool::Status => json!({
            "type": "agent.worker.list.request",
            "token": token,
            "workerIds": args["workerId"].as_str().map(|id| json!([id])).unwrap_or(Value::Null),
            "operationId": args["operationId"],
        }),
        OrchMcpTool::Wait => json!({
            "type": "agent.worker.wait.request",
            "token": token,
            "workerId": args["workerId"],
            "workerIds": args["workerIds"],
            "wakeGroupId": if args["wakeGroupId"].is_string() { args["wakeGroupId"].clone() } else { args["group"].clone() },
            "timeoutSecs": args["timeoutSecs"],
            "all": args["all"],
        }),
        OrchMcpTool::Send => json!({
            "type": "agent.worker.send.request",
            "token": token,
            "workerId": args["workerId"],
            "text": if args["prompt"].is_string() { args["prompt"].clone() } else { args["text"].clone() },
            "deliveryMode": if args["deliveryMode"].is_string() { args["deliveryMode"].clone() } else { args["mode"].clone() },
            "notifyParent": args["notifyParent"],
            "operationId": args["operationId"],
        }),
        OrchMcpTool::Read => json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": args["workerId"],
            "full": args["full"],
            "offset": args["offset"],
            "maxChars": args["maxChars"],
            "operationId": args["operationId"],
        }),
        OrchMcpTool::Diff => json!({
            "type": "agent.worker.diff.request",
            "token": token,
            "workerId": args["workerId"],
        }),
        OrchMcpTool::Artifacts => json!({
            "type": "agent.worker.artifacts.request",
            "token": token,
            "workerId": args["workerId"],
            "path": args["path"],
        }),
        OrchMcpTool::Apply => {
            let paths = if args["paths"].is_array() {
                args["paths"].clone()
            } else if let Some(p) = args["path"].as_str().filter(|s| !s.is_empty()) {
                json!([p])
            } else {
                Value::Null
            };
            json!({
                "type": "agent.worker.apply.request",
                "token": token,
                "workerId": args["workerId"],
                "removeWorktree": args["removeWorktree"].as_bool().unwrap_or(true),
                "overwrite": args["overwrite"].as_bool().unwrap_or(false),
                "paths": paths,
            })
        }
        OrchMcpTool::Cleanup => json!({
            "type": "agent.worker.cleanup.request",
            "token": token,
            "workerId": args["workerId"],
            "force": args["force"].as_bool().unwrap_or(false),
        }),
        OrchMcpTool::Cancel => json!({
            "type": "agent.worker.cancel.request",
            "token": token,
            "workerId": args["workerId"],
        }),
        OrchMcpTool::Board => board_request(token, args)?,
        OrchMcpTool::Subagents => subagents_request(token, args)?,
    };
    Ok((tool, request))
}

fn board_request(token: &str, args: &Value) -> Result<Value, String> {
    let op = args["op"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let Some(op) = op else {
        return Err(
            "Missing required parameter `op` for orch_board (expected: list, read, publish, update, delete)"
                .into(),
        );
    };
    match op {
        "list" => Ok(json!({
            "type": "agent.board.list.request",
            "token": token,
        })),
        "read" => Ok(json!({
            "type": "agent.board.read.request",
            "token": token,
            "itemId": args["itemId"],
        })),
        "publish" => Ok(json!({
            "type": "agent.board.publish.request",
            "token": token,
            "title": args["title"],
            "kind": args["kind"],
            "summary": if args["summary"].is_string() { args["summary"].clone() } else { args["label"].clone() },
            "content": if args["content"].is_string() { args["content"].clone() } else { args["prompt"].clone() },
            "sourcePath": if args["sourcePath"].is_string() { args["sourcePath"].clone() } else { args["path"].clone() },
        })),
        "update" => Ok(json!({
            "type": "agent.board.update.request",
            "token": token,
            "itemId": args["itemId"],
            "title": args["title"],
            "summary": if args["summary"].is_string() { args["summary"].clone() } else { args["label"].clone() },
            "content": if args["content"].is_string() { args["content"].clone() } else { args["prompt"].clone() },
        })),
        "delete" => {
            let wildcard = args["itemId"].as_str() == Some("*");
            let clear_all = args["clearAll"] == true || wildcard;
            Ok(json!({
                "type": "agent.board.delete.request",
                "token": token,
                "itemId": if wildcard { Value::Null } else { args["itemId"].clone() },
                "clearAll": clear_all,
            }))
        }
        other => Err(format!(
            "Unsupported board op: {other} (expected: list, read, publish, update, delete)"
        )),
    }
}

fn subagents_request(token: &str, args: &Value) -> Result<Value, String> {
    let op = args["op"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let Some(op) = op else {
        return Err(
            "Missing required parameter `op` for orch_subagents (expected: list, delete, cleanup)"
                .into(),
        );
    };
    match op {
        "list" => Ok(json!({
            "type": "agent.provider_subagents.list.request",
            "token": token,
        })),
        "delete" | "cleanup" => {
            let single = args["subagentId"]
                .as_str()
                .or_else(|| args["itemId"].as_str())
                .or_else(|| args["workerId"].as_str());
            let wildcard = single == Some("*");
            let ids = if args["subagentIds"].is_array() {
                args["subagentIds"].clone()
            } else if args["workerIds"].is_array() {
                args["workerIds"].clone()
            } else {
                Value::Null
            };
            let clear_all = args["all"] == true
                || args["clearAll"] == true
                || wildcard
                || (op == "cleanup" && single.is_none() && ids.is_null());
            Ok(json!({
                "type": "agent.provider_subagents.delete.request",
                "token": token,
                "subagentId": if wildcard { Value::Null } else { json!(single) },
                "subagentIds": ids,
                "all": clear_all,
                "force": args["force"].as_bool().unwrap_or(false),
            }))
        }
        other => Err(format!(
            "Unsupported subagents op: {other} (expected: list, delete, cleanup)"
        )),
    }
}

fn mcp_delegate_context(args: &Value) -> Value {
    let raw = &args["context"];
    if !raw.is_null() && !raw.is_string() {
        return raw.clone();
    }
    let mode = raw.as_str().map(str::trim).filter(|s| !s.is_empty());
    let attachment = args["path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| match p.strip_prefix("board:") {
            Some(item) => json!({"kind": "board", "itemId": item.trim()}),
            None => json!({"kind": "file", "path": p}),
        });
    if mode.is_none() && attachment.is_none() {
        return Value::Null;
    }
    let mut context = json!({"mode": mode.unwrap_or("attach")});
    if let Some(att) = attachment {
        context["attachments"] = json!([att]);
    }
    context
}
