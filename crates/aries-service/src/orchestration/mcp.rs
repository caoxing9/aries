use super::router::agent_route_or_default;
use super::*;

/// Compact tool schema for `aries mcp-orch`, strictly < 850 bytes so ACP hosts
/// that drop large tool schemas (e.g. Antigravity) always accept it cleanly.
pub(crate) fn mcp_tool_schema() -> Value {
    json!({
        "name": "aries_orch",
        "description": "Cross-provider: targets=providers/models; delegate; no scripts; native otherwise.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["targets", "route", "delegate", "status", "send", "read", "diff", "artifacts", "apply", "cleanup", "cancel", "board"]},
                "to": {"type": "string"},
                "route": {"type": "object"},
                "prompt": {"type": "string"},
                "effort": {"type": "string"},
                "workerId": {"type": "string"},
                "role": {"type": "string", "enum": ["worker", "reviewer"]},
                "isolation": {"type": "string", "enum": ["readonly", "isolated", "worktree", "shared"]},
                "context": {"type": "string"},
                "notifyParent": {"type": "boolean"},
                "group": {"type": "string"},
                "label": {},
                "full": {"type": "boolean"},
                "force": {"type": "boolean"},
                "op": {"type": "string"},
                "itemId": {"type": "string"},
                "title": {},
                "kind": {},
                "path": {"type": "string"}
            },
            "required": ["action"]
        }
    })
}

/// `aries mcp-orch` flag: only messages to the conversations the user
/// mentions, for a session without cross-provider collaboration.
pub const MESSAGES_ONLY: &str = "--messages-only";

/// The same tool with nothing but `send`, for `MESSAGES_ONLY`.
pub(crate) fn mcp_messages_schema() -> Value {
    json!({
        "name": "aries_orch",
        "description": "Send a message to another conversation the user mentioned",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["send"]},
                "workerId": {"type": "string", "description": "That conversation's Aries id"},
                "prompt": {"type": "string", "description": "The message"}
            },
            "required": ["action", "workerId", "prompt"]
        }
    })
}

/// Maps one `aries_orch` `tools/call` argument object onto the Aries service
/// request it stands for (pure, so the forwarding is testable).
pub(crate) fn mcp_call_request(token: &str, args: &Value) -> Result<Value, String> {
    let action = args["action"].as_str().unwrap_or_default();
    match action {
        "targets" => Ok(json!({
            "type": "agent.orchestration.targets.request",
            "token": token,
        })),
        "route" => Ok(json!({
            "type": "agent.orchestration.route.request",
            "token": token,
            "to": args["to"],
            "route": args["route"],
        })),
        "delegate" | "spawn" => {
            let to = args["to"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let route = agent_route_or_default(args.get("route"), to, !token.trim().is_empty())
                .unwrap_or(Value::Null);
            Ok(json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": args["to"],
            "route": route,
            "context": mcp_delegate_context(args),
            "prompt": args["prompt"],
            "role": args["role"],
            "isolation": args["isolation"],
            "wakeGroupId": args["group"],
            "label": args["label"],
            "thinkingOptionId": args["effort"],
            "notifyParent": args["notifyParent"].as_bool().unwrap_or(true),
            }))
        }
        "status" => Ok(json!({
            "type": "agent.worker.list.request",
            "token": token,
            "workerIds": args["workerId"].as_str().map(|id| json!([id])).unwrap_or(Value::Null),
        })),
        "send" => Ok(json!({
            "type": "agent.worker.send.request",
            "token": token,
            "workerId": args["workerId"],
            "text": if args["prompt"].is_string() { args["prompt"].clone() } else { args["text"].clone() },
        })),
        "read" => Ok(json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": args["workerId"],
            "full": args["full"],
        })),
        "diff" => Ok(json!({
            "type": "agent.worker.diff.request",
            "token": token,
            "workerId": args["workerId"],
        })),
        "artifacts" => Ok(json!({
            "type": "agent.worker.artifacts.request",
            "token": token,
            "workerId": args["workerId"],
            "path": args["path"],
        })),
        "apply" => {
            let paths = if args["paths"].is_array() {
                args["paths"].clone()
            } else if let Some(p) = args["path"].as_str().filter(|s| !s.is_empty()) {
                json!([p])
            } else {
                Value::Null
            };
            Ok(json!({
                "type": "agent.worker.apply.request",
                "token": token,
                "workerId": args["workerId"],
                "removeWorktree": args["removeWorktree"].as_bool().unwrap_or(true),
                "overwrite": args["overwrite"].as_bool().unwrap_or(false),
                "paths": paths,
            }))
        }
        "cleanup" => Ok(json!({
            "type": "agent.worker.cleanup.request",
            "token": token,
            "workerId": args["workerId"],
            "force": args["force"].as_bool().unwrap_or(false),
        })),
        "cancel" => Ok(json!({
            "type": "agent.worker.cancel.request",
            "token": token,
            "workerId": args["workerId"],
        })),
        "board" => {
            let op = args["op"].as_str().unwrap_or("list");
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
                other => Err(format!("Unsupported board op: {other}")),
            }
        }
        "board_list" => Ok(json!({
            "type": "agent.board.list.request",
            "token": token,
        })),
        "board_read" => Ok(json!({
            "type": "agent.board.read.request",
            "token": token,
            "itemId": args["itemId"],
        })),
        "board_publish" => Ok(json!({
            "type": "agent.board.publish.request",
            "token": token,
            "title": args["title"],
            "kind": args["kind"],
            "summary": if args["summary"].is_string() { args["summary"].clone() } else { args["label"].clone() },
            "content": if args["content"].is_string() { args["content"].clone() } else { args["prompt"].clone() },
            "sourcePath": if args["sourcePath"].is_string() { args["sourcePath"].clone() } else { args["path"].clone() },
        })),
        "board_update" => Ok(json!({
            "type": "agent.board.update.request",
            "token": token,
            "itemId": args["itemId"],
            "title": args["title"],
            "summary": if args["summary"].is_string() { args["summary"].clone() } else { args["label"].clone() },
            "content": if args["content"].is_string() { args["content"].clone() } else { args["prompt"].clone() },
        })),
        "board_delete" => {
            let wildcard = args["itemId"].as_str() == Some("*");
            let clear_all = args["clearAll"] == true || wildcard;
            Ok(json!({
                "type": "agent.board.delete.request",
                "token": token,
                "itemId": if wildcard { Value::Null } else { args["itemId"].clone() },
                "clearAll": clear_all,
            }))
        }
        _ => Err(format!("Unsupported action: {action}")),
    }
}

/// Spawn `context` for an MCP `delegate`: `context` names the mode and `path`
/// attaches one file (`board:<itemId>` for a board item), like `aries delegate
/// --context/--attach`. A full context object passes through unchanged.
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

/// Ultra-compact stdio MCP server (`aries mcp-orch`) exposing ONE single tool
/// (`aries_orch`, JSON schema < 1KB) for strict no-network sandboxes and
/// ACP hosts that silently drop large MCP tool schemas (e.g. Antigravity >1KB).
pub async fn run_mcp_stdio(
    home: &Path,
    messages_only: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, Write};
    let token = std::env::var("ARIES_AGENT_TOKEN").unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    let schema = if messages_only {
        mcp_messages_schema()
    } else {
        mcp_tool_schema()
    };

    for line in stdin.lock().lines() {
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = msg["method"].as_str().unwrap_or_default();
        let req_id = msg.get("id").cloned();
        let Some(req_id) = req_id else {
            // Notification (e.g., notifications/initialized): no response.
            continue;
        };
        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "aries-orch", "version": env!("CARGO_PKG_VERSION")}
                }
            }),
            "ping" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {}
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"tools": [schema]}
            }),
            "tools/call" => {
                let args = &msg["params"]["arguments"];
                let rpc = if messages_only && args["action"] != "send" {
                    Err("Cross-provider collaboration is off in settings: only `send` to a conversation the user mentioned works".into())
                } else {
                    mcp_call_request(&token, args)
                };
                match rpc {
                    Ok(req) => match crate::request_service(home, req).await {
                        Ok(answer) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [{"type": "text", "text": serde_json::to_string_pretty(&answer).unwrap_or_default()}]
                            }
                        }),
                        Err(err) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "isError": true,
                                "content": [{"type": "text", "text": err.to_string()}]
                            }
                        }),
                    },
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "isError": true,
                            "content": [{"type": "text", "text": err}]
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": format!("Method not found: {method}")}
            }),
        };
        writeln!(stdout, "{resp}")?;
        stdout.flush()?;
    }
    Ok(())
}
