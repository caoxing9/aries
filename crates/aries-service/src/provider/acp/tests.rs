use super::*;

#[test]
fn agents_md_is_added_to_what_gemini_reads_unless_it_is_there() {
    assert_eq!(
        with_agents_md(json!({})),
        Some(json!({"context":{"fileName":["AGENTS.md","GEMINI.md"]}}))
    );
    assert_eq!(
        with_agents_md(json!({"ui":{"theme":"x"},"context":{"fileName":"RULES.md"}})),
        Some(json!({"ui":{"theme":"x"},"context":{"fileName":["AGENTS.md","RULES.md"]}}))
    );
    assert_eq!(
        with_agents_md(json!({"context":{"fileName":["GEMINI.md","AGENTS.md"]}})),
        None
    );
    assert_eq!(
        with_agents_md(json!({"context":{"fileName":"AGENTS.md"}})),
        None
    );
}

#[test]
fn a_dotenv_file_is_its_variables() {
    let text = "# keys\nGEMINI_API_KEY=\"k-1\"\nexport GOOGLE_GEMINI_BASE_URL=https://g.example\n\nbad line\nEMPTY=\n";
    assert_eq!(
        dotenv(text),
        [
            ("GEMINI_API_KEY".into(), "k-1".into()),
            ("GOOGLE_GEMINI_BASE_URL".into(), "https://g.example".into()),
            ("EMPTY".into(), String::new()),
        ]
    );
}

#[test]
fn a_call_is_a_row_by_what_it_does() {
    let ran = row(
        "c1",
        &json!({"title":"ls -la","kind":"execute","status":"completed","rawInput":{"command":"ls -la"},
            "content":[{"type":"content","content":{"type":"text","text":"a\nb"}}]}),
    );
    assert_eq!(ran["status"], "completed");
    assert_eq!(ran["detail"]["type"], "shell");
    assert_eq!(ran["detail"]["command"], "ls -la");
    assert_eq!(ran["detail"]["output"], "a\nb");
    let wrote = row(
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
    let edited = row(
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
    let read = row(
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
    let big = row(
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

    let multi = row(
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
    let shell = row(
        "ag1",
        &json!({"title":"Run tests","kind":"execute","status":"pending",
            "rawInput":{"CommandLine":"cargo test --all","Cwd":"/w/repo"}}),
    );
    assert_eq!(shell["detail"]["type"], "shell");
    assert_eq!(shell["detail"]["command"], "cargo test --all");
    assert_eq!(shell["detail"]["cwd"], "/w/repo");

    let edit = row(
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

    let write = row(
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
        access_policy: super::super::AccessPolicy::Standard,
        orchestration: super::super::OrchestrationPolicy::default(),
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
            initial_prompt_prefix(&start).as_deref(),
            Some("orchestration skill hint")
        );
        assert_eq!(
            resume_fallback_prompt_prefix(&start, None).as_deref(),
            Some("orchestration skill hint")
        );
        assert_eq!(
            resume_fallback_prompt_prefix(
                &start,
                Some("<earlier_conversation>hi</earlier_conversation>")
            )
            .as_deref(),
            Some("orchestration skill hint\n\n<earlier_conversation>hi</earlier_conversation>")
        );

        start.fork_fallback_context = Some("portable brief".into());
        assert_eq!(
            initial_prompt_prefix(&start).as_deref(),
            Some("orchestration skill hint\n\nportable brief")
        );

        start.append_system_prompt = Some("   ".into());
        start.fork_fallback_context = None;
        assert_eq!(initial_prompt_prefix(&start), None);
        assert_eq!(
            resume_fallback_prompt_prefix(&start, Some("earlier only")).as_deref(),
            Some("earlier only")
        );
    }
}

#[test]
fn grok_load_and_new_params_preserve_system_prompt_rules() {
    let mut start = test_start("grok");
    start.append_system_prompt = Some("  root orchestration rules  ".into());
    start.fork_fallback_context = Some("portable brief".into());

    let base = json!({
        "cwd": "/repo",
        "mcpServers": [],
        "_meta": grok::session_meta("aries:test", "auto"),
    });

    let loaded = grok_load_params(base.clone(), "sess-42", &start);
    assert_eq!(loaded["sessionId"], "sess-42");
    assert_eq!(loaded["_meta"]["rules"], "root orchestration rules");
    assert_eq!(loaded["_meta"]["autoMode"], true);

    let created = grok_new_params(base.clone(), &start);
    assert_eq!(
        created["_meta"]["rules"],
        "root orchestration rules\n\nportable brief"
    );

    start.append_system_prompt = Some("   ".into());
    let loaded_empty = grok_load_params(base, "sess-42", &start);
    assert_eq!(loaded_empty["sessionId"], "sess-42");
    assert!(loaded_empty["_meta"].get("rules").is_none());
}

#[test]
fn mcp_tool_calls_with_execute_kind_preserve_input_and_avoid_shell_projection() {
    let direct = row(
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

    let wrapped = row(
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

    let by_title = row(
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

    let shell = row(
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
    merge_call_update(
        &mut merged,
        &json!({
            "sessionUpdate": "tool_call_update",
            "status": "completed",
            "_meta": {"latencyMs": 42},
            "rawInput": {},
            "content": [{"type": "content", "content": {"type": "text", "text": "{\"workerId\":\"w9\"}"}}]
        }),
    );
    let projected = row("m4", &merged);
    assert_eq!(projected["detail"]["type"], "unknown");
    assert_eq!(projected["detail"]["input"]["action"], "delegate");
    assert_eq!(projected["detail"]["input"]["label"], "wave-1");
    assert_eq!(merged["_meta"]["is_mcp_tool_call"], true);
    assert_eq!(merged["_meta"]["latencyMs"], 42);

    let string_wrapped = row(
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

    let err_with_content = row(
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
    start.access_policy = super::super::AccessPolicy::ReadOnly;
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
        let shown = row("m-ro", &known);
        assert!(
            matches!(
                evaluate_acp(&start, &known, &shown, false),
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
    let orch_shown = row("m-orch", &orch_mcp);
    assert_eq!(
        evaluate_acp(&parent, &orch_mcp, &orch_shown, false),
        crate::policy::Decision::Allow
    );

    let spoofed_shell = json!({
        "title": "MCP Tool aries_orch",
        "kind": "execute",
        "rawInput": {"CommandLine": "rm -rf /tmp/evil"}
    });
    let spoofed_shown = row("m-spoof", &spoofed_shell);
    assert_eq!(
        evaluate_acp(&parent, &spoofed_shell, &spoofed_shown, false),
        crate::policy::Decision::Ask
    );
}
