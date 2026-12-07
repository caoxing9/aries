use super::*;

/// Compact tool schema for `aries mcp-orch`, strictly < 850 bytes so ACP hosts
/// that drop large tool schemas (e.g. Antigravity) always accept it cleanly.
pub(crate) fn mcp_tool_schema() -> Value {
    json!({
        "name": "aries_orch",
        "description": "Cross-provider collab (native for same-provider).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["targets", "delegate", "status", "send", "read", "diff", "artifacts", "apply", "cleanup", "cancel", "board"]},
                "to": {"type": "string"},
                "route": {"type": "object"},
                "prompt": {"type": "string"},
                "effort": {"type": "string"},
                "workerId": {"type": "string"},
                "role": {"type": "string", "enum": ["worker", "reviewer"]},
                "isolation": {"type": "string", "enum": ["readonly", "isolated", "worktree", "shared"]},
                "group": {"type": "string"},
                "label": {"type": "string"},
                "full": {"type": "boolean"},
                "force": {"type": "boolean"},
                "timeoutSecs": {"type": "integer"},
                "op": {"type": "string"},
                "itemId": {"type": "string"},
                "title": {"type": "string"},
                "kind": {"type": "string"},
                "path": {"type": "string"}
            },
            "required": ["action"]
        }
    })
}

/// Ultra-compact stdio MCP server (`aries mcp-orch`) exposing ONE single tool
/// (`aries_orch`, JSON schema < 1KB) for strict no-network sandboxes and
/// ACP hosts that silently drop large MCP tool schemas (e.g. Antigravity >1KB).
pub async fn run_mcp_stdio(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, Write};
    let token = std::env::var("ARIES_AGENT_TOKEN").unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    let schema = mcp_tool_schema();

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
                let action = args["action"].as_str().unwrap_or_default();
                let rpc = match action {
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
                    "delegate" | "spawn" => Ok(json!({
                        "type": "agent.worker.spawn.request",
                        "token": token,
                        "to": args["to"],
                        "route": args["route"],
                        "context": args["context"],
                        "prompt": args["prompt"],
                        "role": args["role"],
                        "isolation": args["isolation"],
                        "wakeGroupId": args["group"],
                        "label": args["label"],
                        "thinkingOptionId": args["effort"],
                        "timeoutSecs": args["timeoutSecs"],
                        "notifyParent": args["notifyParent"].as_bool().unwrap_or(true),
                    })),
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
