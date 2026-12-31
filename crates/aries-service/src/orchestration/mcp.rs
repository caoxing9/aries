mod dispatch;
mod schema;
#[cfg(test)]
mod tests;

use super::inbox;
use serde_json::{Value, json};
use std::path::Path;

pub const MESSAGES_ONLY: &str = "--messages-only";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OrchMcpTool {
    Targets,
    Route,
    Delegate,
    Status,
    Wait,
    Send,
    Read,
    Diff,
    Artifacts,
    Apply,
    Cleanup,
    Cancel,
    Board,
    Subagents,
}

impl OrchMcpTool {
    pub(crate) const ALL: [Self; 14] = [
        Self::Targets,
        Self::Route,
        Self::Delegate,
        Self::Status,
        Self::Wait,
        Self::Send,
        Self::Read,
        Self::Diff,
        Self::Artifacts,
        Self::Apply,
        Self::Cleanup,
        Self::Cancel,
        Self::Board,
        Self::Subagents,
    ];

    pub(crate) const fn tool_name(self) -> &'static str {
        match self {
            Self::Targets => "orch_targets",
            Self::Route => "orch_route",
            Self::Delegate => "orch_delegate",
            Self::Status => "orch_status",
            Self::Wait => "orch_wait",
            Self::Send => "orch_send",
            Self::Read => "orch_read",
            Self::Diff => "orch_diff",
            Self::Artifacts => "orch_artifacts",
            Self::Apply => "orch_apply",
            Self::Cleanup => "orch_cleanup",
            Self::Cancel => "orch_cancel",
            Self::Board => "orch_board",
            Self::Subagents => "orch_subagents",
        }
    }

    pub(crate) const fn action_name(self) -> &'static str {
        match self {
            Self::Targets => "targets",
            Self::Route => "route",
            Self::Delegate => "delegate",
            Self::Status => "status",
            Self::Wait => "wait",
            Self::Send => "send",
            Self::Read => "read",
            Self::Diff => "diff",
            Self::Artifacts => "artifacts",
            Self::Apply => "apply",
            Self::Cleanup => "cleanup",
            Self::Cancel => "cancel",
            Self::Board => "board",
            Self::Subagents => "subagents",
        }
    }

    pub(crate) fn from_tool_name(name: &str) -> Option<Self> {
        match name {
            "orch_targets" => Some(Self::Targets),
            "orch_route" => Some(Self::Route),
            "orch_delegate" => Some(Self::Delegate),
            "orch_status" => Some(Self::Status),
            "orch_wait" => Some(Self::Wait),
            "orch_send" => Some(Self::Send),
            "orch_read" => Some(Self::Read),
            "orch_diff" => Some(Self::Diff),
            "orch_artifacts" => Some(Self::Artifacts),
            "orch_apply" => Some(Self::Apply),
            "orch_cleanup" => Some(Self::Cleanup),
            "orch_cancel" => Some(Self::Cancel),
            "orch_board" => Some(Self::Board),
            "orch_subagents" => Some(Self::Subagents),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OrchMcpCall {
    Tool(OrchMcpTool),
    LegacyMultiplex,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OrchMcpQualifier {
    ServerQualified,
    AcpTitle,
    Bare,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ParsedOrchMcpCall {
    pub(crate) call: OrchMcpCall,
    pub(crate) qualifier: OrchMcpQualifier,
}

const MANAGED_SERVER_PREFIXES: &[&str] = &[
    "mcp__aries_orch__",
    "mcp__plugin_aries-orchestration_aries_orch__",
    "mcp__plugin_aries-messages_aries_orch__",
    "aries_orch.",
    "aries_orch/",
    "aries_orch:",
    "aries-orch.",
    "aries-orch/",
    "aries-orch:",
];

pub(crate) fn parse_orch_mcp_call(name: &str) -> Option<ParsedOrchMcpCall> {
    let lower = name.trim().to_ascii_lowercase();
    let (acp_title, norm) = match lower.strip_prefix("mcp tool ") {
        Some(rest) => (true, rest.trim_start()),
        None => (false, lower.as_str()),
    };
    if norm.is_empty() || norm.bytes().any(|b| b.is_ascii_whitespace()) {
        return None;
    }
    for prefix in MANAGED_SERVER_PREFIXES {
        if let Some(tool) = norm.strip_prefix(prefix) {
            return parse_unqualified_orch_tool(tool).map(|call| ParsedOrchMcpCall {
                call,
                qualifier: OrchMcpQualifier::ServerQualified,
            });
        }
    }
    if norm.contains("__") || norm.contains(['.', '/', ':']) {
        return None;
    }
    parse_unqualified_orch_tool(norm).map(|call| ParsedOrchMcpCall {
        call,
        qualifier: if acp_title {
            OrchMcpQualifier::AcpTitle
        } else {
            OrchMcpQualifier::Bare
        },
    })
}

fn parse_unqualified_orch_tool(tool: &str) -> Option<OrchMcpCall> {
    if let Some(canonical) = OrchMcpTool::from_tool_name(tool) {
        return Some(OrchMcpCall::Tool(canonical));
    }
    matches!(tool, "aries_orch" | "aries-orch").then_some(OrchMcpCall::LegacyMultiplex)
}

#[cfg(test)]
pub(crate) use dispatch::mcp_tool_request;
#[cfg(test)]
pub(crate) use schema::mcp_instructions;
pub(crate) use schema::mcp_tools;

pub async fn run_mcp_stdio(
    home: &Path,
    messages_only: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, Write};
    let token = std::env::var("ARIES_AGENT_TOKEN").unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    let tools = mcp_tools(messages_only);
    let instructions = schema::mcp_instructions(messages_only);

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
        let Some(req_id) = msg.get("id").cloned() else {
            continue;
        };
        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "aries-orch", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": instructions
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
                "result": {"tools": tools}
            }),
            "tools/call" => {
                let tool_name = msg["params"]["name"].as_str().unwrap_or_default();
                let args = &msg["params"]["arguments"];
                match dispatch::mcp_tool_request(tool_name, &token, args, messages_only) {
                    Ok((tool, req)) => match crate::request_service(home, req).await {
                        Ok(answer) => {
                            let rendered = format_mcp_tool_answer(tool, &answer);
                            json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "content": [{"type": "text", "text": rendered}]
                                }
                            })
                        }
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

pub(crate) fn format_mcp_tool_answer(tool: OrchMcpTool, answer: &Value) -> String {
    let pending = answer["pendingInbox"].as_array();
    let compact = match tool {
        OrchMcpTool::Status if answer["summary"].is_array() => {
            let mut out = json!({
                "parentAgentId": answer["parentAgentId"],
                "workers": answer["summary"],
            });
            if answer["operation"].is_object() {
                out["operation"] = answer["operation"].clone();
            }
            if let Some(items) = pending.filter(|list| !list.is_empty()) {
                out["pendingInbox"] = json!(items);
            }
            out
        }
        OrchMcpTool::Delegate if answer["workerId"].is_string() => {
            let mut out = json!({
                "workerId": answer["workerId"],
                "operationId": answer["operationId"],
                "provider": answer.pointer("/agent/provider"),
                "model": answer.pointer("/agent/model"),
                "role": answer.pointer("/agent/lineage/role"),
                "label": answer.pointer("/agent/lineage/label"),
                "isolation": answer["isolation"],
                "status": answer.pointer("/agent/status"),
                "notifyParent": answer["notifyParent"],
                "delivery": answer["delivery"],
                "remainingDepth": answer["remainingDepth"],
                "next": answer["next"],
            });
            if let Some(reason) = answer["routeReason"].as_str() {
                out["routeReason"] = json!(reason);
            }
            if answer["usedFallback"] == true {
                out["usedFallback"] = json!(true);
            }
            if let Some(items) = pending.filter(|list| !list.is_empty()) {
                out["pendingInbox"] = json!(items);
            }
            out
        }
        _ => answer.clone(),
    };
    let mut text = serde_json::to_string_pretty(&compact).unwrap_or_default();
    if let Some(items) = pending
        && let Some(note) = inbox::format_mid_turn_inbox_note(items)
    {
        text.push_str("\n\n");
        text.push_str(&note);
    }
    text
}
