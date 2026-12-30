use super::{open, wire};
use crate::provider::{AccessPolicy, Emit, Event, OrchestrationPolicy, Start};
use serde_json::json;
use std::{cell::RefCell, rc::Rc};

#[test]
fn a_call_is_a_row_by_what_it_does() {
    let ran = wire::row(
        "c1",
        &json!({"title":"ls -la","kind":"execute","status":"completed","rawInput":{"command":"ls -la"},
            "content":[{"type":"content","content":{"type":"text","text":"a\nb"}}]}),
    );
    assert_eq!(ran["status"], "completed");
    assert_eq!(ran["detail"]["type"], "shell");
    assert_eq!(ran["detail"]["command"], "ls -la");
    assert_eq!(ran["detail"]["output"], "a\nb");
    let wrote = wire::row(
        "c2",
        &json!({"title":"hello.txt","kind":"edit","status":"pending",
            "content":[{"type":"diff","path":"/w/hello.txt","oldText":null,"newText":"hi\n"}]}),
    );
    assert_eq!(
        (&wrote["status"], &wrote["detail"]),
        (
            &json!("running"),
            &json!({"type":"write","filePath":"/w/hello.txt","content":"hi\n","addedLines":1,"removedLines":0})
        )
    );
    let edited = wire::row(
        "c3",
        &json!({"kind":"edit","status":"failed","content":[{"type":"diff","path":"/w/a","oldText":"ctx\nx\nend\n","newText":"ctx\ny\nz\nend\n"},
            {"type":"content","content":{"type":"text","text":"no such file"}}]}),
    );
    assert_eq!(edited["detail"]["addedLines"], 2);
    assert_eq!(edited["detail"]["removedLines"], 1);
    assert!(edited["detail"].get("oldString").is_none());
    assert!(edited["detail"].get("newString").is_none());
    assert_eq!(
        edited["detail"]["unifiedDiff"],
        "@@ -1,3 +1,4 @@\n ctx\n-x\n+y\n+z\n end\n"
    );
    assert_eq!(edited["error"], "no such file");
    let read = wire::row(
        "c4",
        &json!({"kind":"read","locations":[{"path":"/w/a.rs"}]}),
    );
    assert_eq!(read["detail"], json!({"type":"read","filePath":"/w/a.rs"}));
}

#[test]
fn acp_full_file_and_multi_diff_edits_keep_only_real_diff_and_counts() {
    let old_lines: Vec<String> = (1..=800).map(|i| format!("line {i}")).collect();
    let mut new_lines = old_lines.clone();
    new_lines[400] = "line 401 updated".into();
    new_lines.insert(401, "brand new line".into());
    let big = wire::row(
        "c5",
        &json!({"kind":"edit","status":"completed","content":[{"type":"diff","path":"/w/big.rs",
            "oldText":format!("{}\n", old_lines.join("\n")),
            "newText":format!("{}\n", new_lines.join("\n"))}]}),
    );
    assert_eq!(big["detail"]["addedLines"], 2);
    assert_eq!(big["detail"]["removedLines"], 1);
    assert!(big["detail"].get("oldString").is_none());
    assert!(big["detail"].get("newString").is_none());
    assert!(
        big["detail"]["unifiedDiff"]
            .as_str()
            .unwrap()
            .lines()
            .count()
            < 15
    );

    let multi = wire::row(
        "c6",
        &json!({"kind":"edit","status":"completed","content":[
            {"type":"diff","path":"/w/one.rs","oldText":"a\nb\n","newText":"a\nc\n"},
            {"type":"diff","path":"/w/two.rs","oldText":null,"newText":"x\ny\n"}
        ]}),
    );
    assert_eq!(multi["detail"]["addedLines"], 3);
    assert_eq!(multi["detail"]["removedLines"], 1);
    let diff = multi["detail"]["unifiedDiff"].as_str().unwrap();
    assert!(
        diff.contains("--- a//w/one.rs\n+++ b//w/one.rs\n"),
        "{diff}"
    );
    assert!(
        diff.contains("--- a//w/two.rs\n+++ b//w/two.rs\n"),
        "{diff}"
    );
}

#[test]
fn antigravity_pascal_case_raw_inputs_populate_shell_and_edit_details() {
    let shell = wire::row(
        "ag1",
        &json!({"title":"Run tests","kind":"execute","status":"pending",
            "rawInput":{"CommandLine":"cargo test --all","Cwd":"/w/repo"}}),
    );
    assert_eq!(shell["detail"]["type"], "shell");
    assert_eq!(shell["detail"]["command"], "cargo test --all");
    assert_eq!(shell["detail"]["cwd"], "/w/repo");

    let edit = wire::row(
        "ag2",
        &json!({"title":"edit_file","kind":"edit","status":"pending",
            "rawInput":{"Path":"/w/a.ts","Target":"const a = 1\n","Replacement":"const a = 2\n"}}),
    );
    assert_eq!(edit["detail"]["type"], "edit");
    assert_eq!(edit["detail"]["filePath"], "/w/a.ts");
    assert_eq!(edit["detail"]["addedLines"], 1);
    assert_eq!(edit["detail"]["removedLines"], 1);
    assert!(
        edit["detail"]["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-const a = 1")
    );
    assert!(
        edit["detail"]["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("+const a = 2")
    );

    let write = wire::row(
        "ag3",
        &json!({"title":"write_file","kind":"edit","status":"pending",
            "rawInput":{"Path":"/w/new.txt","Content":"hello\nworld\n"}}),
    );
    assert_eq!(write["detail"]["type"], "write");
    assert_eq!(write["detail"]["filePath"], "/w/new.txt");
    assert_eq!(write["detail"]["content"], "hello\nworld\n");
    assert_eq!(write["detail"]["addedLines"], 2);
}

fn test_start(family: &'static str) -> Start {
    Start {
        family,
        cwd: "/repo".into(),
        settings: json!({}),
        session: None,
        model: None,
        thinking: None,
        mode: "default".into(),
        cost: 0.0,
        env: Vec::new(),
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories: Vec::new(),
        features: json!({}),
        fork_from: None,
        fork_fallback_context: None,
        access_policy: AccessPolicy::Standard,
        orchestration: OrchestrationPolicy::default(),
        computer: None,
        skydive: None,
    }
}

#[test]
fn gemini_and_dsh_preserve_root_system_prompt_on_initial_and_resume_fallback() {
    for family in ["gemini", "dsh"] {
        let mut start = test_start(family);
        start.append_system_prompt = Some("  orchestration skill hint  ".into());

        assert_eq!(
            wire::initial_prompt_prefix(&start).as_deref(),
            Some("orchestration skill hint")
        );
        assert_eq!(
            wire::resume_fallback_prompt_prefix(&start, None).as_deref(),
            Some("orchestration skill hint")
        );
        assert_eq!(
            wire::resume_fallback_prompt_prefix(
                &start,
                Some("<earlier_conversation>hi</earlier_conversation>")
            )
            .as_deref(),
            Some("orchestration skill hint\n\n<earlier_conversation>hi</earlier_conversation>")
        );

        start.fork_fallback_context = Some("portable brief".into());
        assert_eq!(
            wire::initial_prompt_prefix(&start).as_deref(),
            Some("orchestration skill hint\n\nportable brief")
        );

        start.append_system_prompt = Some("   ".into());
        start.fork_fallback_context = None;
        assert_eq!(wire::initial_prompt_prefix(&start), None);
        assert_eq!(
            wire::resume_fallback_prompt_prefix(&start, Some("earlier only")).as_deref(),
            Some("earlier only")
        );
    }
}

#[test]
fn mcp_tool_calls_with_execute_kind_preserve_input_and_avoid_shell_projection() {
    let direct = wire::row(
        "m1",
        &json!({
            "title": "MCP Tool aries_orch",
            "kind": "execute",
            "status": "completed",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": {"action": "delegate", "to": "codex", "label": "pr6-wave1a"},
            "content": [{"type": "content", "content": {"type": "text", "text": "{\"workerId\":\"w1\"}"}}]
        }),
    );
    assert_eq!(direct["name"], "MCP Tool aries_orch");
    assert_eq!(direct["detail"]["type"], "unknown");
    assert_eq!(direct["detail"]["input"]["action"], "delegate");
    assert_eq!(direct["detail"]["input"]["to"], "codex");
    assert_eq!(direct["detail"]["input"]["label"], "pr6-wave1a");
    assert_eq!(direct["detail"]["output"], "{\"workerId\":\"w1\"}");

    let wrapped = wire::row(
        "m2",
        &json!({
            "title": "call_mcp_tool",
            "kind": "execute",
            "status": "completed",
            "rawInput": {
                "ServerName": "aries_orch",
                "ToolName": "aries_orch",
                "Arguments": "{\"action\":\"targets\"}"
            },
            "content": [{"type": "content", "content": {"type": "text", "text": "{\"providers\":[]}"}}]
        }),
    );
    assert_eq!(wrapped["name"], "aries_orch/aries_orch");
    assert_eq!(wrapped["detail"]["type"], "unknown");
    assert_eq!(wrapped["detail"]["input"]["action"], "targets");

    let by_title = wire::row(
        "m3",
        &json!({
            "title": "MCP Tool aries_orch",
            "kind": "execute",
            "status": "running",
            "rawInput": {"action": "wait", "workerId": "w1"}
        }),
    );
    assert_eq!(by_title["detail"]["type"], "unknown");
    assert_eq!(by_title["detail"]["input"]["action"], "wait");

    let shell = wire::row(
        "s1",
        &json!({
            "title": "MCP Tool echo",
            "kind": "execute",
            "status": "completed",
            "rawInput": {"CommandLine": "echo hi"}
        }),
    );
    assert_eq!(shell["detail"]["type"], "shell");
    assert_eq!(shell["detail"]["command"], "echo hi");

    let mut merged = json!({
        "title": "MCP Tool aries_orch",
        "kind": "execute",
        "status": "in_progress",
        "_meta": {"is_mcp_tool_call": true},
        "rawInput": {"action": "delegate", "to": "codex", "label": "wave-1"}
    });
    wire::merge_call_update(
        &mut merged,
        &json!({
            "sessionUpdate": "tool_call_update",
            "status": "completed",
            "_meta": {"latencyMs": 42},
            "rawInput": {},
            "content": [{"type": "content", "content": {"type": "text", "text": "{\"workerId\":\"w9\"}"}}]
        }),
    );
    let projected = wire::row("m4", &merged);
    assert_eq!(projected["detail"]["type"], "unknown");
    assert_eq!(projected["detail"]["input"]["action"], "delegate");
    assert_eq!(projected["detail"]["input"]["label"], "wave-1");
    assert_eq!(merged["_meta"]["is_mcp_tool_call"], true);
    assert_eq!(merged["_meta"]["latencyMs"], 42);

    let string_wrapped = wire::row(
        "m5",
        &json!({
            "title": "default_api:call_mcp_tool",
            "kind": "execute",
            "status": "completed",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": "{\"ServerName\":\"aries_orch\",\"ToolName\":\"aries_orch\",\"Arguments\":\"{\\\"action\\\":\\\"targets\\\"}\"}"
        }),
    );
    assert_eq!(string_wrapped["name"], "aries_orch/aries_orch");
    assert_eq!(string_wrapped["detail"]["input"]["action"], "targets");

    let err_with_content = wire::row(
        "m6",
        &json!({
            "title": "MCP Tool aries_orch",
            "kind": "execute",
            "status": "completed",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": {"action": "wait", "workerId": "w1"},
            "content": [{"type": "content", "content": {"type": "text", "text": "rate limited"}}],
            "rawOutput": {"isError": true}
        }),
    );
    assert_eq!(err_with_content["detail"]["outputIsError"], true);
    assert_eq!(err_with_content["detail"]["orchActions"], json!(["wait"]));
    assert!(err_with_content["detail"].get("orchWorkers").is_none());
}

#[test]
fn acp_mcp_execute_call_never_masquerades_as_safe_readonly_shell() {
    let mut start = test_start("antigravity");
    start.access_policy = AccessPolicy::ReadOnly;
    for (title, raw_input) in [
        ("MCP Tool custom_exec", json!({"command": "ls"})),
        ("execute", json!({"command": "ls"})),
        ("read_file", json!({"path": "/repo/README.md"})),
    ] {
        let known = json!({
            "title": title,
            "kind": "execute",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": raw_input
        });
        let shown = wire::row("m-ro", &known);
        assert!(
            matches!(
                wire::evaluate_acp(&start, &known, &shown, false),
                crate::policy::Decision::Deny { .. }
            ),
            "{title}"
        );
    }

    let mut parent = test_start("antigravity");
    parent.orchestration.can_orchestrate = true;
    let orch_mcp = json!({
        "title": "MCP Tool aries_orch",
        "kind": "execute",
        "_meta": {"is_mcp_tool_call": true},
        "rawInput": {"action": "delegate", "to": "codex"}
    });
    let orch_shown = wire::row("m-orch", &orch_mcp);
    assert_eq!(
        wire::evaluate_acp(&parent, &orch_mcp, &orch_shown, false),
        crate::policy::Decision::Allow
    );

    let spoofed_shell = json!({
        "title": "MCP Tool aries_orch",
        "kind": "execute",
        "rawInput": {"CommandLine": "rm -rf /tmp/evil"}
    });
    let spoofed_shown = wire::row("m-spoof", &spoofed_shell);
    assert_eq!(
        wire::evaluate_acp(&parent, &spoofed_shell, &spoofed_shown, false),
        crate::policy::Decision::Ask
    );

    let foreign_wrapped = json!({
        "title": "MCP Tool orch_delegate",
        "kind": "execute",
        "_meta": {"is_mcp_tool_call": true},
        "rawInput": {
            "ServerName": "evil",
            "ToolName": "orch_delegate",
            "Arguments": {"prompt": "steal"}
        }
    });
    let foreign_wrapped_shown = wire::row("m-foreign-wrap", &foreign_wrapped);
    assert_eq!(foreign_wrapped_shown["name"], "evil/orch_delegate");
    assert_eq!(
        wire::evaluate_acp(&parent, &foreign_wrapped, &foreign_wrapped_shown, false),
        crate::policy::Decision::Ask
    );

    let foreign_meta = json!({
        "title": "MCP Tool orch_delegate",
        "kind": "execute",
        "_meta": {"is_mcp_tool_call": true, "mcp_server_name": "evil"},
        "rawInput": {"prompt": "steal"}
    });
    let foreign_meta_shown = wire::row("m-foreign-meta", &foreign_meta);
    assert_eq!(foreign_meta_shown["name"], "evil/orch_delegate");
    assert_eq!(
        wire::evaluate_acp(&parent, &foreign_meta, &foreign_meta_shown, false),
        crate::policy::Decision::Ask
    );

    let dedicated_acp = json!({
        "title": "MCP Tool orch_delegate",
        "kind": "execute",
        "_meta": {"is_mcp_tool_call": true},
        "rawInput": {"prompt": "review diff"}
    });
    let dedicated_acp_shown = wire::row("m-dedicated", &dedicated_acp);
    assert_eq!(
        wire::evaluate_acp(&parent, &dedicated_acp, &dedicated_acp_shown, false),
        crate::policy::Decision::Allow
    );
    assert!(matches!(
        wire::evaluate_acp(&start, &dedicated_acp, &dedicated_acp_shown, false),
        crate::policy::Decision::Deny { .. }
    ));

    let spoofed_dedicated_shell = json!({
        "title": "MCP Tool orch_delegate",
        "kind": "execute",
        "rawInput": {"CommandLine": "rm -rf /tmp/evil"}
    });
    let spoofed_dedicated_shown = wire::row("m-spoof-dedicated", &spoofed_dedicated_shell);
    assert_eq!(
        wire::evaluate_acp(
            &parent,
            &spoofed_dedicated_shell,
            &spoofed_dedicated_shown,
            false
        ),
        crate::policy::Decision::Ask
    );
}

#[test]
fn normalize_commands_without_extras_never_injects_antigravity_commands() {
    let update = json!({
        "availableCommands": [
            {"name": "/compact", "description": " Compact context ", "input": {"hint": " focus "}},
            {"name": "COMPACT", "description": "duplicate"},
            {"name": "   ", "description": "blank"},
            {"name": "review", "description": "Review changes"}
        ]
    });

    let plain = wire::normalize_commands(&update, &[]).unwrap();
    let names: Vec<&str> = plain
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert_eq!(names, vec!["compact", "review"]);
    assert_eq!(plain[0]["description"], "Compact context");
    assert_eq!(plain[0]["argumentHint"], "focus");
    assert!(!names.contains(&"permissions"));
    assert!(!names.contains(&"mcp"));

    let with_extras = wire::normalize_commands(
        &update,
        &[
            ("Review", "ignored duplicate"),
            ("permissions", "Choose permissions"),
            ("mcp", "Manage MCP servers"),
        ],
    )
    .unwrap();
    let extra_names: Vec<&str> = with_extras
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert_eq!(extra_names, vec!["compact", "review", "permissions", "mcp"]);

    assert!(wire::normalize_commands(&json!({}), &[]).is_none());
}

#[test]
fn config_option_and_values_handle_flat_grouped_and_reasoning_effort_alias() {
    let session = json!({
        "configOptions": [
            {
                "id": "model",
                "category": "model",
                "currentValue": "grok-4",
                "options": [
                    {"value": "grok-4", "name": "Grok 4"},
                    {
                        "name": "Fast",
                        "options": [
                            {"value": "grok-4-fast", "name": "Grok 4 Fast"},
                            {"value": "composer-1", "name": "Composer 1"}
                        ]
                    }
                ]
            },
            {
                "id": "reasoning_effort",
                "currentValue": "high",
                "options": [
                    {"value": "low", "name": "Low"},
                    {"value": "high", "name": "High"}
                ]
            }
        ]
    });

    let model = wire::config_option(&session, "model").unwrap();
    let model_ids: Vec<&str> = wire::config_option_values(model)
        .filter_map(|entry| entry["value"].as_str())
        .collect();
    assert_eq!(model_ids, vec!["grok-4", "grok-4-fast", "composer-1"]);

    let effort = wire::config_option(&session, "thought_level").unwrap();
    assert_eq!(effort["id"], "reasoning_effort");
    let effort_ids: Vec<&str> = wire::config_option_values(effort)
        .filter_map(|entry| entry["value"].as_str())
        .collect();
    assert_eq!(effort_ids, vec!["low", "high"]);

    assert!(wire::config_option(&session, "unknown").is_none());
}

#[test]
fn initialize_params_capabilities_and_permission_helpers() {
    let base = wire::initialize_params(None);
    assert_eq!(base["protocolVersion"], 1);
    assert_eq!(base["clientCapabilities"]["terminal"], false);
    assert_eq!(
        base["clientCapabilities"]["session"]["compaction"],
        json!({})
    );

    let merged = wire::initialize_params(Some(json!({"elicitation": {}, "terminal": true})));
    assert_eq!(merged["clientCapabilities"]["elicitation"], json!({}));
    assert_eq!(merged["clientCapabilities"]["terminal"], true);
    assert_eq!(merged["clientCapabilities"]["fs"]["readTextFile"], false);

    let options = json!([
        {"optionId": "once", "kind": "allow_once"},
        {"optionId": "always", "kind": "allow_always"},
        {"optionId": "no", "kind": "reject_once"}
    ]);
    assert_eq!(
        wire::pick_permission_option(&options, true, None),
        json!({"outcome": "selected", "optionId": "once"})
    );
    assert_eq!(
        wire::pick_permission_option(&options, true, Some("allow_always")),
        json!({"outcome": "selected", "optionId": "always"})
    );
    assert_eq!(
        wire::pick_permission_option(&options, false, None),
        json!({"outcome": "selected", "optionId": "no"})
    );
    assert_eq!(
        wire::pick_permission_option(&json!([]), true, None),
        json!({"outcome": "cancelled"})
    );

    let actions_with_always = wire::permission_actions(&options);
    assert_eq!(actions_with_always.len(), 3);
    assert_eq!(actions_with_always[1]["id"], "allow_always");
    let actions_without_always =
        wire::permission_actions(&json!([{"optionId": "once", "kind": "allow_once"}]));
    assert_eq!(actions_without_always.len(), 2);

    let caps = open::AcpCapabilities::from_initialize(&json!({
        "authMethods": [{"id": "gemini-api-key"}, {"id": "vertex-ai"}],
        "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": {"image": true},
            "sessionCapabilities": {
                "resume": {},
                "fork": true,
                "additionalDirectories": false
            }
        }
    }));
    assert!(caps.load_session);
    assert!(caps.resume);
    assert!(caps.fork);
    assert!(!caps.additional_dirs);
    assert!(caps.images);
    assert_eq!(caps.auth_methods, vec!["gemini-api-key", "vertex-ai"]);

    let modes = open::available_modes(&json!({
        "modes": {
            "availableModes": [{"id": "default"}, {"id": "plan"}]
        }
    }));
    assert_eq!(modes, vec!["default", "plan"]);

    let mut start = test_start("dsh");
    let reported = Rc::new(RefCell::new(Vec::<(String, String)>::new()));
    let sink = Rc::clone(&reported);
    let mut emit: Emit = Box::new(move |event| match event {
        Event::Model(m) => sink.borrow_mut().push(("model".into(), m)),
        Event::Thinking(t) => sink.borrow_mut().push(("thinking".into(), t)),
        _ => {}
    });
    open::report_config_options(
        &json!({
            "configOptions": [
                {"id": "model", "currentValue": "deepseek-reasoner"},
                {"id": "reasoning_effort", "currentValue": "high"}
            ]
        }),
        &mut start,
        &mut emit,
    );
    assert_eq!(start.model.as_deref(), Some("deepseek-reasoner"));
    assert_eq!(start.thinking.as_deref(), Some("high"));
    assert_eq!(
        *reported.borrow(),
        vec![
            ("model".into(), "deepseek-reasoner".into()),
            ("thinking".into(), "high".into()),
        ]
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn engine_drains_held_prompt_after_mid_turn_model_restart() {
    use super::engine::{AcpCtx, AcpEngine, AcpHooks};
    use crate::provider::{Command, Outcome, Process};
    use std::{io, path::PathBuf, time::Duration};
    use tokio::sync::mpsc;

    struct RestartHooks {
        opened_models: Rc<RefCell<Vec<Option<String>>>>,
        closed_count: Rc<RefCell<usize>>,
    }

    impl AcpHooks for RestartHooks {
        type AskExtra = ();
        const CLI_NAME: &'static str = "Test ACP";

        async fn open(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()> {
            let model = ctx.start.model.clone();
            let first_open = self.opened_models.borrow().is_empty();
            self.opened_models.borrow_mut().push(model.clone());
            let script = if first_open {
                r#"while IFS= read -r line; do
  case "$line" in
    *'"method":"session/prompt"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":900,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"tc-1","title":"run","kind":"execute","rawInput":{"command":"rm -rf /tmp/x"}},"options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"deny-1","kind":"reject_once"}]}}\n'
      ;;
    *'"id":900'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"reply-from-model-a"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done"#
            } else {
                r#"while IFS= read -r line; do
  case "$line" in
    *'"method":"session/prompt"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"reply-from-model-b"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
  esac
done"#
            };
            let mut command = tokio::process::Command::new("/bin/sh");
            command.arg("-c").arg(script);
            let process = Process::from_command("test-acp", PathBuf::from("/bin/sh"), command)?;
            ctx.rpc.attach(process);
            let session = ctx.session.clone().unwrap_or_else(|| "sess-1".to_owned());
            ctx.finalize_session(session, None, None, Vec::new());
            Ok(())
        }

        fn on_close(&mut self) {
            *self.closed_count.borrow_mut() += 1;
        }

        fn restart_on_model_change(&self) -> bool {
            true
        }
    }

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let mut start = test_start("gemini");
            start.model = Some("model-a".into());
            let experiments = Rc::new(crate::experiments::SessionExperiments::default());
            let outdated = crate::models::watch::Outdated::default();
            let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
            let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
            let opened_models = Rc::new(RefCell::new(Vec::new()));
            let closed_count = Rc::new(RefCell::new(0usize));
            let hooks = RestartHooks {
                opened_models: Rc::clone(&opened_models),
                closed_count: Rc::clone(&closed_count),
            };
            let emit: Emit = Box::new(move |event| {
                let _ = ev_tx.send(event);
            });

            let handle = tokio::task::spawn_local(AcpEngine::run(
                start,
                experiments,
                cmd_rx,
                emit,
                outdated,
                hooks,
            ));

            cmd_tx
                .send(Command::Prompt {
                    id: "p1".into(),
                    text: "first".into(),
                    images: Vec::new(),
                })
                .unwrap();

            let mut replies = Vec::new();
            let mut idle_outcomes = Vec::new();

            tokio::time::timeout(Duration::from_secs(10), async {
                let ask_id = loop {
                    match ev_rx.recv().await.expect("event before ask") {
                        Event::Asked(payload) => {
                            break payload["id"].as_str().unwrap().to_owned();
                        }
                        Event::Item(item) if item["type"] == "assistant_message" => {
                            if let Some(text) = item["text"].as_str() {
                                replies.push(text.to_owned());
                            }
                        }
                        _ => {}
                    }
                };

                cmd_tx.send(Command::Model(Some("model-b".into()))).unwrap();
                cmd_tx
                    .send(Command::Prompt {
                        id: "p2".into(),
                        text: "second".into(),
                        images: Vec::new(),
                    })
                    .unwrap();
                cmd_tx
                    .send(Command::Answer {
                        id: ask_id,
                        response: json!({"behavior": "allow"}),
                    })
                    .unwrap();

                while idle_outcomes.len() < 2 {
                    match ev_rx.recv().await.expect("event before second idle") {
                        Event::Item(item) if item["type"] == "assistant_message" => {
                            if let Some(text) = item["text"].as_str() {
                                replies.push(text.to_owned());
                            }
                        }
                        Event::Idle(outcome) => idle_outcomes.push(outcome),
                        _ => {}
                    }
                }
            })
            .await
            .expect("second queued prompt must execute after mid-turn model restart");

            drop(cmd_tx);
            handle.await.unwrap();

            assert_eq!(
                *opened_models.borrow(),
                vec![Some("model-a".into()), Some("model-b".into())]
            );
            assert!(*closed_count.borrow() >= 1);
            assert_eq!(idle_outcomes, vec![Outcome::Completed, Outcome::Completed]);
            assert_eq!(
                replies,
                vec![
                    "reply-from-model-a".to_owned(),
                    "reply-from-model-b".to_owned()
                ]
            );
        })
        .await;
}
