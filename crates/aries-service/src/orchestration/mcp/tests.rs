use super::{
    OrchMcpCall, OrchMcpQualifier, OrchMcpTool, ParsedOrchMcpCall, mcp_instructions,
    mcp_tool_request, mcp_tools, parse_orch_mcp_call,
};
use serde_json::{Value, json};

#[test]
fn send_preserves_explicit_and_unspecified_worker_delivery() {
    for notify in [Value::Null, json!(false), json!(true)] {
        let (_, req) = mcp_tool_request(
            "orch_send",
            "tok",
            &json!({"workerId":"w1","prompt":"Check again","notifyParent":notify}),
            false,
        )
        .unwrap();
        assert_eq!(req["notifyParent"], notify);
    }
}

#[test]
fn every_dedicated_tool_schema_is_compact_typed_and_plugin_name_safe() {
    let tools = mcp_tools(false);
    assert_eq!(tools.len(), OrchMcpTool::ALL.len());
    for (tool, schema) in OrchMcpTool::ALL.into_iter().zip(tools.iter()) {
        let name = schema["name"].as_str().unwrap();
        assert_eq!(name, tool.tool_name());
        let claude_plugin_name = format!("mcp__plugin_aries-orchestration_aries_orch__{name}");
        assert!(
            claude_plugin_name.len() <= 64,
            "{claude_plugin_name} exceeds 64-char limit ({} chars)",
            claude_plugin_name.len()
        );
        let bytes = serde_json::to_vec(schema).unwrap().len();
        assert!(
            bytes < 850,
            "{name} schema too large for ACP per-tool budget ({bytes} bytes)"
        );
        let props = schema["inputSchema"]["properties"].as_object().unwrap();
        assert!(
            !props.contains_key("action"),
            "{name} must not expose a multiplexed action discriminator"
        );
        assert!(
            !props.contains_key("timeoutSecs"),
            "{name} must not expose timeoutSecs"
        );
        for (prop_name, prop_schema) in props {
            assert!(
                prop_schema["type"].is_string(),
                "{name}.{prop_name} must declare an explicit JSON schema type: {prop_schema}"
            );
        }
        let desc = schema["description"].as_str().unwrap().to_ascii_lowercase();
        assert!(!desc.contains("coding"), "{name} should be domain-agnostic");
    }

    let delegate = tools.iter().find(|t| t["name"] == "orch_delegate").unwrap();
    assert_eq!(delegate["inputSchema"]["required"], json!(["prompt"]));
    assert!(
        delegate["description"]
            .as_str()
            .unwrap()
            .to_ascii_lowercase()
            .contains("native")
    );
    let instructions = mcp_instructions(false).to_ascii_lowercase();
    assert!(instructions.contains("native"));
    assert!(instructions.contains("orch_targets"));
    assert!(instructions.contains("scripts"));
}

#[test]
fn delegate_schema_and_dispatch_allow_saved_roles_and_forked_context() {
    let delegate = super::schema::tool_schema(OrchMcpTool::Delegate);
    let props = &delegate["inputSchema"]["properties"];
    assert!(props["role"].get("enum").is_none());
    assert!(
        props["context"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mode| mode == "fork")
    );
    let (_, req) = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({"to":"@auditor","prompt":"Check this","context":"fork"}),
        false,
    )
    .unwrap();
    assert_eq!(req["to"], "@auditor");
    assert_eq!(req["context"]["mode"], "fork");
    assert!(req["role"].is_null() && req["route"].is_null());
}

#[test]
fn messages_only_exposes_only_orch_send_and_rejects_other_tools() {
    let tools = mcp_tools(true);
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "orch_send");
    assert_eq!(
        tools[0]["inputSchema"]["required"],
        json!(["workerId", "prompt"])
    );
    assert!(serde_json::to_vec(&tools[0]).unwrap().len() < 850);

    let (tool, req) = mcp_tool_request(
        "orch_send",
        "tok",
        &json!({"workerId": "c1", "prompt": "hi"}),
        true,
    )
    .unwrap();
    assert_eq!(tool, OrchMcpTool::Send);
    assert_eq!(req["type"], "agent.worker.send.request");
    assert_eq!(req["workerId"], "c1");
    assert_eq!(req["text"], "hi");

    let denied = mcp_tool_request("orch_delegate", "tok", &json!({"prompt": "x"}), true);
    assert!(denied.is_err());
    assert!(denied.unwrap_err().contains("orch_send"));

    let unknown = mcp_tool_request("aries_orch", "tok", &json!({"action": "send"}), true);
    assert!(unknown.is_err());
}

#[test]
fn parses_all_managed_provider_tool_names_and_rejects_foreign_servers() {
    for tool in OrchMcpTool::ALL {
        let name = tool.tool_name();
        assert_eq!(
            parse_orch_mcp_call(name),
            Some(ParsedOrchMcpCall {
                call: OrchMcpCall::Tool(tool),
                qualifier: OrchMcpQualifier::Bare,
            })
        );
        assert_eq!(
            parse_orch_mcp_call(&format!("MCP Tool {name}")),
            Some(ParsedOrchMcpCall {
                call: OrchMcpCall::Tool(tool),
                qualifier: OrchMcpQualifier::AcpTitle,
            })
        );
        for qualified in [
            format!("mcp__aries_orch__{name}"),
            format!("mcp__plugin_aries-orchestration_aries_orch__{name}"),
            format!("mcp__plugin_aries-messages_aries_orch__{name}"),
            format!("aries_orch.{name}"),
            format!("aries_orch/{name}"),
            format!("aries_orch:{name}"),
            format!("aries-orch.{name}"),
        ] {
            assert_eq!(
                parse_orch_mcp_call(&qualified),
                Some(ParsedOrchMcpCall {
                    call: OrchMcpCall::Tool(tool),
                    qualifier: OrchMcpQualifier::ServerQualified,
                }),
                "{qualified}"
            );
        }
    }

    assert_eq!(
        parse_orch_mcp_call("aries_orch"),
        Some(ParsedOrchMcpCall {
            call: OrchMcpCall::LegacyMultiplex,
            qualifier: OrchMcpQualifier::Bare,
        })
    );
    assert_eq!(
        parse_orch_mcp_call("MCP Tool aries_orch"),
        Some(ParsedOrchMcpCall {
            call: OrchMcpCall::LegacyMultiplex,
            qualifier: OrchMcpQualifier::AcpTitle,
        })
    );
    for legacy_qualified in [
        "mcp__aries_orch__aries_orch",
        "mcp__plugin_aries-orchestration_aries_orch__aries_orch",
        "aries_orch.aries_orch",
        "aries_orch/aries_orch",
        "aries_orch:aries_orch",
        "aries-orch.aries_orch",
    ] {
        assert_eq!(
            parse_orch_mcp_call(legacy_qualified),
            Some(ParsedOrchMcpCall {
                call: OrchMcpCall::LegacyMultiplex,
                qualifier: OrchMcpQualifier::ServerQualified,
            }),
            "{legacy_qualified}"
        );
    }

    for rejected in [
        "",
        "   ",
        "MCP Tool custom_exec",
        "mcp__evil__orch_delegate",
        "evil/orch_delegate",
        "other.orch_send",
        "other:aries_orch",
        "mcp__other__aries_orch",
        "aries_orch.unknown_tool",
        "aries_orch/exec",
        "File /home/.aries/service/skills/aries-orchestration/SKILL.md",
        "rg aries_orch crates/",
    ] {
        assert_eq!(parse_orch_mcp_call(rejected), None, "{rejected}");
    }
}

#[test]
fn dispatches_explicit_errors_for_missing_ops_and_unknown_tools() {
    let missing_board_op = mcp_tool_request("orch_board", "tok", &json!({"title": "Note"}), false);
    assert!(
        missing_board_op.as_ref().is_err_and(
            |e| e.contains("Missing required parameter `op`") && e.contains("orch_board")
        ),
        "{missing_board_op:?}"
    );

    let bad_board_op = mcp_tool_request("orch_board", "tok", &json!({"op": "nope"}), false);
    assert!(
        bad_board_op
            .as_ref()
            .is_err_and(|e| e.contains("Unsupported board op: nope")),
        "{bad_board_op:?}"
    );

    let missing_sub_op = mcp_tool_request("orch_subagents", "tok", &json!({}), false);
    assert!(
        missing_sub_op.as_ref().is_err_and(
            |e| e.contains("Missing required parameter `op`") && e.contains("orch_subagents")
        ),
        "{missing_sub_op:?}"
    );

    let unknown = mcp_tool_request("aries_orch", "tok", &json!({"prompt": "hi"}), false);
    assert!(
        unknown
            .as_ref()
            .is_err_and(|e| e.contains("Unknown orchestration tool") && e.contains("orch_delegate")),
        "{unknown:?}"
    );

    let (tool, req) = mcp_tool_request(
        "orch_board",
        "tok",
        &json!({"op": "delete", "itemId": "*", "clearAll": false}),
        false,
    )
    .unwrap();
    assert_eq!(tool, OrchMcpTool::Board);
    assert_eq!(req["itemId"], Value::Null);
    assert_eq!(req["clearAll"], true);
}
