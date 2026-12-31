#[test]
fn a_repository_is_known_by_its_origin_however_written() {
    for url in [
        "git@github.com:me/app.git",
        "https://github.com/me/app",
        "https://user@github.com/me/app.git/",
        "ssh://git@github.com:22/me/app.git",
    ] {
        assert_eq!(
            remote_key(url),
            Some(("github.com/me/app".into(), "me/app".into())),
            "{url}"
        );
    }
    assert_eq!(
        remote_key("https://gitlab.example.com/group/sub/app.git"),
        Some(("gitlab.example.com/group/sub/app".into(), "sub/app".into()))
    );
    assert_eq!(remote_key("not a url"), None);
}

#[test]
fn sessions_become_the_projects_of_their_folders() {
    let here = tempfile::tempdir().unwrap();
    let (a, b) = (here.path().join("a"), here.path().join("b"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    let session = |cwd: &Path, id: &str, at: &str, provider: &str| json!({"providerId":provider,"providerHandleId":id,"cwd":cwd,"lastActivityAt":at});
    let gone = here.path().join("gone");
    let found = projects(vec![
        session(&a, "1", "2026-11-01T00:00:00Z", "claude"),
        session(&b, "2", "2026-11-20T00:00:00Z", "codex"),
        session(&a, "3", "2026-11-10T00:00:00Z", "codex"),
        session(&gone, "4", "2026-11-25T00:00:00Z", "claude"),
    ]);
    let paths: Vec<_> = found.iter().map(|p| p["path"].clone()).collect();
    assert_eq!(
        paths,
        [json!(b), json!(a)],
        "newest first, a folder no longer there left out"
    );
    assert_eq!(found[1]["threads"], 2);
    assert_eq!(found[1]["lastActivityAt"], "2026-11-10T00:00:00Z");
    assert_eq!(found[1]["sessions"][0]["providerHandleId"], "3");
    assert_eq!(found[1]["sources"], json!(["codex", "claude"]));
    assert_eq!(found[1]["git"], false);
}

#[test]
fn since_seeks_from_offset_for_codex_and_claude_with_fallback() {
    let dir = tempfile::tempdir().unwrap();

    let codex_path = dir.path().join("codex.jsonl");
    let c1 = format!(
        "{}\n",
        json!({"timestamp":"2026-12-01T00:00:00Z","type":"event_msg","payload":{"type":"item_completed","item":{"id":"u1","type":"UserMessage","content":[{"text":"hi"}]}}})
    );
    let c2 = format!(
        "{}\n",
        json!({"timestamp":"2026-12-01T00:00:01Z","type":"event_msg","payload":{"type":"item_completed","item":{"id":"a1","type":"AgentMessage","content":[{"text":"hello"}]}}})
    );
    fs::write(&codex_path, format!("{c1}{c2}{{\"partial\":")).unwrap();
    let (items1, end1) = since("codex", &codex_path, 0).unwrap();
    assert_eq!(items1.len(), 2);
    assert_eq!(end1, c1.len() + c2.len());
    let c3 = format!(
        "{}\n",
        json!({"timestamp":"2026-12-01T00:00:02Z","type":"event_msg","payload":{"type":"item_completed","item":{"id":"u2","type":"UserMessage","content":[{"text":"next"}]}}})
    );
    fs::write(&codex_path, format!("{c1}{c2}{c3}")).unwrap();
    let (items2, end2) = since("codex", &codex_path, end1).unwrap();
    assert_eq!(items2.len(), 1);
    assert_eq!(items2[0]["text"], "next");
    assert_eq!(end2, c1.len() + c2.len() + c3.len());
    let (items3, end3) = since("codex", &codex_path, end2).unwrap();
    assert!(items3.is_empty());
    assert_eq!(end3, end2);

    let claude_path = dir.path().join("claude.jsonl");
    let l1 = format!(
        "{}\n",
        json!({"type":"user","uuid":"m1","timestamp":"2026-12-01T00:00:00Z","message":{"content":"first"}})
    );
    let l2 = format!(
        "{}\n",
        json!({"type":"assistant","timestamp":"2026-12-01T00:00:01Z","message":{"model":"claude","content":[{"type":"tool_use","id":"call_1","name":"Bash","input":{"command":"echo ok"}}]}})
    );
    let l3 = format!(
        "{}\n",
        json!({"type":"user","uuid":"m2","timestamp":"2026-12-01T00:00:02Z","message":{"content":[{"type":"tool_result","tool_use_id":"call_1","content":"ok"}]}})
    );
    let l4 = format!(
        "{}\n",
        json!({"type":"user","uuid":"m3","timestamp":"2026-12-01T00:00:03Z","message":{"content":"second"}})
    );
    fs::write(&claude_path, format!("{l1}{l2}{l3}{l4}")).unwrap();
    let (cross_items, cross_end) = since("claude", &claude_path, l1.len() + l2.len()).unwrap();
    assert_eq!(cross_items.len(), 2);
    assert_eq!(cross_items[0]["type"], "tool_call");
    assert_eq!(cross_items[0]["status"], "completed");
    assert_eq!(cross_items[1]["text"], "second");
    assert_eq!(cross_end, l1.len() + l2.len() + l3.len() + l4.len());

    let (fast_items, fast_end) =
        since("claude", &claude_path, l1.len() + l2.len() + l3.len()).unwrap();
    assert_eq!(fast_items.len(), 1);
    assert_eq!(fast_items[0]["text"], "second");
    assert_eq!(fast_end, cross_end);
}

use super::*;

#[test]
fn a_session_is_taken_on_the_model_and_effort_it_ran_on_last() {
    let lines = |entries: &[Value]| entries.iter().map(|e| format!("{e}\n")).collect::<String>();
    let claude = lines(&[
        json!({"type":"user","permissionMode":"default","message":{"content":"go"}}),
        json!({"type":"assistant","effort":"high","message":{"model":"claude-sonnet-5-5","content":[]}}),
        json!({"type":"user","message":{"content":"/model opus"}}),
        json!({"type":"assistant","effort":"xhigh","message":{"model":"claude-opus-5-5","content":[]}}),
        // An API error Claude Code answers with itself: not a model it ran on.
        json!({"type":"assistant","message":{"model":"<synthetic>","content":[]}}),
    ]);
    assert_eq!(
        last_choice_in("claude", &claude),
        (Some("claude-opus-5-5".into()), Some("xhigh".into()))
    );
    // An older Claude Code: no effort said.
    let older =
        lines(&[json!({"type":"assistant","message":{"model":"claude-sonnet-4-5","content":[]}})]);
    assert_eq!(
        last_choice_in("claude", &older),
        (Some("claude-sonnet-4-5".into()), None)
    );
    let codex = lines(&[
        json!({"type":"turn_context","payload":{"model":"gpt-5-codex","effort":"medium"}}),
        json!({"type":"turn_context","payload":{"model":"gpt-5.5","effort":"xhigh"}}),
    ]);
    assert_eq!(
        last_choice_in("codex", &codex),
        (Some("gpt-5.5".into()), Some("xhigh".into()))
    );
    // Nothing answered yet, and a line cut short.
    let unanswered =
        lines(&[json!({"type":"user","message":{"content":"go"}})]) + "{\"type\":\"assi";
    assert_eq!(last_choice_in("claude", &unanswered), (None, None));
}

#[test]
fn an_agent_a_session_started_is_read_from_its_own_record() {
    let config = tempfile::tempdir().unwrap();
    let folder = config.path().join("projects/-w");
    let subs = folder.join("s1/subagents");
    fs::create_dir_all(&subs).unwrap();
    fs::write(
        folder.join("s1.jsonl"),
        format!(
            "{}\n",
            json!({"type":"user","uuid":"u1","sessionId":"s1","message":{"content":"go"}})
        ),
    )
    .unwrap();
    fs::write(
        subs.join("agent-x1.meta.json"),
        json!({"toolUseId":"toolu_1","description":"Look around"}).to_string(),
    )
    .unwrap();
    let lines = [
        json!({"type":"user","isSidechain":true,"agentId":"x1","message":{"content":"Look around the folder"}}),
        json!({"type":"user","isSidechain":true,"isMeta":true,"message":{"content":"noted"}}),
        json!({"type":"assistant","isSidechain":true,"agentId":"x1","message":{"content":[{"type":"text","text":"Two files."}]}}),
    ];
    fs::write(
        subs.join("agent-x1.jsonl"),
        lines.iter().map(|l| format!("{l}\n")).collect::<String>(),
    )
    .unwrap();
    let settings = json!({"env":{"CLAUDE_CONFIG_DIR":config.path()}});
    let items = claude_subagent(&settings, "s1", "toolu_1").unwrap();
    let said: Vec<_> = items
        .iter()
        .map(|i| {
            (
                i["type"].as_str().unwrap(),
                i["text"].as_str().unwrap_or_default(),
            )
        })
        .collect();
    assert_eq!(
        said,
        [
            ("user_message", "Look around the folder"),
            ("assistant_message", "Two files.")
        ]
    );
    // Another call's agent, or a session with none: no record.
    assert!(claude_subagent(&settings, "s1", "toolu_2").is_none());
    assert!(claude_subagent(&settings, "s2", "toolu_1").is_none());
    // The session's own record still leaves its agents' words out.
    assert_eq!(read("claude", &settings, "s1").len(), 1);
}

#[test]
fn a_cut_before_the_first_message_leaves_no_session_to_resume() {
    let config = tempfile::tempdir().unwrap();
    let folder = config.path().join("projects/-w");
    fs::create_dir_all(&folder).unwrap();
    let lines = [
        json!({"type":"queue-operation","sessionId":"s1"}),
        json!({"type":"user","uuid":"u1","sessionId":"s1","message":{"content":"hi"}}),
        json!({"type":"assistant","uuid":"a1","sessionId":"s1","message":{"content":[{"type":"text","text":"hello"}]}}),
        json!({"type":"user","uuid":"u2","sessionId":"s1","message":{"content":"more"}}),
    ];
    let record: String = lines.iter().map(|l| format!("{l}\n")).collect();
    fs::write(folder.join("s1.jsonl"), record).unwrap();
    let settings = json!({"env":{"CLAUDE_CONFIG_DIR":config.path()}});
    // Before the first message: nothing said would be left.
    assert_eq!(cut(&settings, "s1", "u1"), Ok(None));
    // Before a later one: a session with what came before, under its own id.
    let fresh = cut(&settings, "s1", "u2").unwrap().unwrap();
    let kept = fs::read_to_string(folder.join(format!("{fresh}.jsonl"))).unwrap();
    assert_eq!(kept.lines().count(), 3);
    assert!(!kept.contains("\"s1\"") && !kept.contains("u2"), "{kept}");
    assert_eq!(
        cut(&settings, "s1", "gone"),
        Err("Claude Code's record does not have that message".to_owned())
    );
}

#[test]
fn claude_code_s_record_is_what_was_said_and_done() {
    let record = [
        json!({"type":"user","uuid":"u1","message":{"content":"fix it"}}),
        json!({"type":"user","isMeta":true,"message":{"content":"a note to itself"}}),
        json!({"type":"user","message":{"content":"<local-command-stdout>set</local-command-stdout>"}}),
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Looking."},
            {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}),
        json!({"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"a sub-agent"}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"a.txt"}]},
            "toolUseResult":{"stdout":"a.txt","stderr":""}}),
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"One file."}]}}),
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Done."}]}}),
        json!({"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error"}]}}),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let items = claude(&record);
    let kinds: Vec<_> = items
        .iter()
        .map(|item| item["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        [
            "user_message",
            "assistant_message",
            "tool_call",
            "tool_call",
            "assistant_message",
            "assistant_message"
        ]
    );
    assert_eq!(
        (&items[0]["text"], &items[0]["messageId"]),
        (&json!("fix it"), &json!("u1"))
    );
    assert_eq!(
        (&items[3]["status"], &items[3]["detail"]["output"]),
        (&json!("completed"), &json!("a.txt"))
    );
    assert_eq!(items[5]["text"], "\n\nDone.");
}

#[test]
fn a_call_stopped_in_a_terminal_is_canceled_not_failed() {
    let refusal = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
    let line = |entry: Value| format!("{entry}\n");
    let asked = line(json!({"type":"user","uuid":"u1","message":{"content":"push it"}}))
        + &line(json!({"type":"assistant","message":{"model":"m","content":[
            {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"false"}},
            {"type":"tool_use","id":"t2","name":"Bash","input":{"command":"git push"}}]}}))
        + &line(json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"Exit code 1"}]}}))
        + &line(
            json!({"type":"user","toolUseResult":"User rejected tool use","message":{"content":[
            {"type":"tool_result","tool_use_id":"t2","is_error":true,"content":refusal}]}}),
        );
    let stopped = line(json!({"type":"user","message":{"content":[
        {"type":"text","text":"[Request interrupted by user for tool use]"}]}}));
    let last = |items: &[Value], id: &str| {
        items
            .iter()
            .rev()
            .find(|item| item["callId"] == id)
            .map(|item| (item["status"].clone(), item["error"].clone()))
    };

    let record = asked.clone() + &stopped;
    let items = claude(&record);
    assert_eq!(last(&items, "t1").unwrap().0, "failed");
    assert_eq!(
        last(&items, "t2").unwrap(),
        (json!("canceled"), Value::Null)
    );
    assert_eq!(items.last().unwrap()["status"], "canceled");
    assert!(
        items
            .iter()
            .all(|item| item["type"] != "user_message" || item["text"] == "push it")
    );

    assert_eq!(last(&claude(&asked), "t2").unwrap().0, "failed");

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s1.jsonl");
    fs::write(&path, &asked).unwrap();
    let (_, end) = since("claude", &path, 0).unwrap();
    fs::write(&path, &record).unwrap();
    let (said, _) = since("claude", &path, end).unwrap();
    assert_eq!(said.len(), 1);
    assert_eq!(last(&said, "t2").unwrap().0, "canceled");
    assert_eq!(said[0]["detail"]["command"], "git push");
}

#[test]
fn a_record_is_read_on_from_where_it_was_read_to() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s1.jsonl");
    let line = |entry: Value| format!("{entry}\n");
    let mut record = line(json!({"type":"user","uuid":"u1","message":{"content":"look"}}))
        + &line(json!({"type":"assistant","message":{"model":"m","content":[
            {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}));
    fs::write(&path, &record).unwrap();
    let (said, end) = since("claude", &path, 0).unwrap();
    assert_eq!((said.len(), end), (2, record.len()));
    assert_eq!(since("claude", &path, end).unwrap(), (vec![], end));

    // The call made before is known when it is answered; the line
    // being written now is left for the next time.
    record += &line(json!({"type":"user","message":{"content":[
        {"type":"tool_result","tool_use_id":"t1","content":"a.txt"}]}}));
    record += &line(
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"One."}]}}),
    );
    let whole = record.len();
    fs::write(&path, format!("{record}{}", r#"{"type":"assis"#)).unwrap();
    let (said, end) = since("claude", &path, end).unwrap();
    assert_eq!(end, whole);
    assert_eq!(
        (
            &said[0]["callId"],
            &said[0]["status"],
            &said[0]["detail"]["command"]
        ),
        (&json!("t1"), &json!("completed"), &json!("ls"))
    );
    assert_eq!((said.len(), &said[1]["text"]), (2, &json!("One.")));

    // A reply that goes on joins what was read of it.
    record += &line(
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Two."}]}}),
    );
    fs::write(&path, &record).unwrap();
    let (said, _) = since("claude", &path, end).unwrap();
    assert_eq!((said.len(), &said[0]["text"]), (1, &json!("\n\nTwo.")));
}

#[test]
fn a_compaction_is_said_and_its_summary_is_not_the_person_s() {
    let record = [
        json!({"type":"user","uuid":"u1","message":{"content":"go"}}),
        json!({"type":"system","subtype":"compact_boundary","content":"Conversation compacted"}),
        json!({"type":"user","uuid":"u2","isCompactSummary":true,"message":{"content":"This session is being continued"}}),
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"On."}]}}),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let kinds: Vec<_> = claude(&record)
        .iter()
        .map(|item| item["type"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(kinds, ["user_message", "compaction", "assistant_message"]);
}

#[test]
fn compaction_history_retains_available_metadata() {
    let record = json!({"type":"system","subtype":"compact_boundary","compactMetadata":{
        "trigger":"manual","preTokens":172000,"postTokens":46000
    }});
    let items = claude(&record.to_string());
    assert_eq!(items[0]["trigger"], "manual");
    assert_eq!(items[0]["beforeTokens"], 172000);
    assert_eq!(items[0]["afterTokens"], 46000);
    let record = json!({"type":"event_msg","payload":{"type":"item_completed",
        "item":{"type":"ContextCompaction","id":"one"}}});
    let items = codex(&record.to_string());
    assert_eq!(items[0]["type"], "compaction");
    assert_eq!(items[0]["compactionId"], "one");
    assert!(items[0]["trigger"].is_null());
}

#[test]
fn codex_s_record_is_its_finished_items() {
    let done = |item: Value| {
        json!({"type":"event_msg","payload":{"type":"item_completed","item":item}}).to_string()
    };
    let record = [
        json!({"type":"response_item","payload":{"type":"message","role":"user"}}).to_string(),
        done(json!({"type":"UserMessage","id":"u","content":[{"type":"text","text":"go"}]})),
        done(json!({"type":"Reasoning","id":"r","summary_text":["Thinking it over"]})),
        done(json!({"type":"CommandExecution","id":"c","command":"ls","cwd":"/w","aggregated_output":"a\n","exit_code":0,"status":"completed"})),
        done(json!({"type":"AgentMessage","id":"a","content":[{"type":"Text","text":"done"}]})),
    ]
    .join("\n");
    let items = codex(&record);
    assert_eq!(items.len(), 4);
    assert_eq!(
        items[0],
        json!({"type":"user_message","text":"go","messageId":"u"})
    );
    assert_eq!(
        items[2]["detail"],
        json!({"type":"shell","command":"ls","cwd":"/w","output":"a\n","exitCode":0})
    );
    assert_eq!(items[3], json!({"type":"assistant_message","text":"done"}));
}

#[test]
fn only_an_id_is_looked_for() {
    assert!(read("claude", &Value::Null, "../../etc/passwd").is_empty());
    assert!(read("codex", &Value::Null, "").is_empty());
    assert!(antigravity_transcript_path(&Value::Null, "../../etc/passwd").is_none());
    assert!(antigravity_transcript_path(&Value::Null, "").is_none());
}

#[test]
fn antigravity_transcript_parses_prompts_tools_results_and_state() {
    let dir = tempfile::tempdir().unwrap();
    let cid = "94bf1a09-a58e-4669-b9d5-23407369b217";
    let log_dir = dir
        .path()
        .join("antigravity-acp/brain")
        .join(cid)
        .join(".system_generated/logs");
    fs::create_dir_all(&log_dir).unwrap();
    let running_lines = [
        json!({
            "step_index": 0,
            "source": "SYSTEM",
            "type": "SYSTEM_MESSAGE",
            "status": "DONE",
            "created_at": "2026-12-02T05:51:28Z",
            "content": "The following is a <SYSTEM_MESSAGE>.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T05:51:28Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Inspect mobile UI\n</SYSTEM_MESSAGE>"
        }),
        json!({
            "step_index": 1,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": "2026-12-02T05:51:29Z",
            "thinking": "Reading mobile files.",
            "tool_calls": [
                {"name": "read_file", "args": {"Path": "\"/w/mobile/src/app/subagent.tsx\""}},
                {"name": "run_command", "args": {"CommandLine": "\"git status\""}}
            ]
        }),
        json!({
            "step_index": 2,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "created_at": "2026-12-02T05:51:30Z",
            "content": "Created At: 2026-12-02T13:51:30+08:00\nCompleted At: 2026-12-02T13:51:31+08:00\nCreated At: 2026-12-02T13:51:30+08:00\nCompleted At: 2026-12-02T13:51:31+08:00\nShowing lines 1-2 of 2\n1: ok"
        }),
    ];
    let running_text: String = running_lines.iter().map(|l| format!("{l}\n")).collect();
    assert_eq!(
        antigravity_transcript_state(&running_text, 0),
        (3, Some("running"))
    );
    let running_items = antigravity(&running_text);
    assert_eq!(running_items[0]["type"], "user_message");
    assert_eq!(running_items[0]["text"], "Inspect mobile UI");
    assert_eq!(running_items[1]["type"], "reasoning");
    assert_eq!(running_items[2]["detail"]["type"], "read");
    assert_eq!(
        running_items[2]["detail"]["filePath"],
        "/w/mobile/src/app/subagent.tsx"
    );
    assert_eq!(running_items[2]["status"], "completed");
    assert_eq!(
        running_items[2]["detail"]["content"],
        "Showing lines 1-2 of 2\n1: ok"
    );
    assert_eq!(running_items[3]["detail"]["type"], "shell");
    assert_eq!(running_items[3]["detail"]["command"], "git status");
    assert_eq!(running_items[3]["status"], "running");

    let done_lines = [
        json!({
            "step_index": 3,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "ERROR",
            "error": "exit 1",
            "created_at": "2026-12-02T05:51:32Z",
            "content": "Created At: 2026-12-02T13:51:32+08:00\nfatal: not a repo"
        }),
        json!({
            "step_index": 4,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": "2026-12-02T05:51:35Z",
            "content": "Report sent to parent agent."
        }),
    ];
    let full_text = format!(
        "{running_text}{}",
        done_lines
            .iter()
            .map(|l| format!("{l}\n"))
            .collect::<String>()
    );
    fs::write(log_dir.join("transcript.jsonl"), &full_text).unwrap();
    assert_eq!(
        antigravity_transcript_state(&full_text, 0),
        (5, Some("completed"))
    );
    assert_eq!(antigravity_transcript_state(&full_text, 5), (5, None));

    let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
    let items = antigravity_subagent(&settings, cid).unwrap();
    assert_eq!(items[3]["status"], "failed");
    assert_eq!(items[3]["error"], "exit 1");
    assert_eq!(items[4]["type"], "assistant_message");
    assert_eq!(items[4]["text"], "Report sent to parent agent.");

    let long_wait_out = format!(
        "[failed] Build (codex) · w1\n{}\n[completed] Test (claude) · w2\n",
        "x".repeat(25_000)
    );
    let orch_record = [
        json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[
            {"name":"run_command","args":{"CommandLine":"aries worker wait --all"}},
            {"name":"run_command","args":{"CommandLine":"aries worker wait w-err"}}
        ]}),
        json!({"step_index":1,"type":"GENERIC","status":"DONE","content":long_wait_out}),
        json!({"step_index":2,"type":"GENERIC","status":"ERROR","error":"timeout"}),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let orch_items = antigravity(&orch_record);
    assert_eq!(orch_items[0]["detail"]["orchActions"], json!(["wait"]));
    assert_eq!(
        orch_items[0]["detail"]["orchWorkers"],
        json!([
            {"workerId":"w1","label":"Build","provider":"codex","phase":"failed","sourceAction":"wait","hasOutcome":true},
            {"workerId":"w2","label":"Test","provider":"claude","phase":"completed","sourceAction":"wait","hasOutcome":true}
        ])
    );
    assert_eq!(orch_items[1]["status"], "failed");
    assert_eq!(orch_items[1]["detail"]["orchActions"], json!(["wait"]));
    assert!(orch_items[1]["detail"].get("orchWorkers").is_none());
}

#[test]
fn imported_claude_and_codex_records_keep_assistant_timestamps() {
    let claude_record = [
        json!({"type":"user","uuid":"u1","timestamp":"2026-12-01T08:30:00Z","message":{"content":"hi"}}),
        json!({"type":"assistant","timestamp":"2026-12-01T08:30:45Z","message":{"model":"m","content":[{"type":"text","text":"hello"}]}}),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let c_items = claude(&claude_record);
    assert_eq!(c_items[0]["at"], "2026-12-01T08:30:00Z");
    assert_eq!(c_items[1]["at"], "2026-12-01T08:30:45Z");

    let codex_record = [
        json!({"type":"event_msg","timestamp":"2026-12-01T09:00:00Z","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"go"}]}}}),
        json!({"type":"event_msg","timestamp":"2026-12-01T09:02:10Z","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a1","content":[{"type":"Text","text":"done"}]}}}),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let x_items = codex(&codex_record);
    assert_eq!(x_items[0]["at"], "2026-12-01T09:00:00Z");
    assert_eq!(x_items[1]["at"], "2026-12-01T09:02:10Z");
}

#[test]
fn antigravity_transcript_step_reads_incrementally_and_handles_torn_lines() {
    let line1 = "{\"type\":\"USER_INPUT\",\"status\":\"DONE\"}\n";
    let partial_a = "{\"type\":\"PLANNER_RESPONSE\",";
    let partial_b = "\"status\":\"DONE\"}\n";

    let chunk1 = format!("{line1}{partial_a}");
    let (consumed1, lines1, state1) = antigravity_transcript_step(chunk1.as_bytes(), 0, 0);
    assert_eq!(
        consumed1,
        line1.len(),
        "must stop before incomplete trailing line"
    );
    assert_eq!(lines1, 1);
    assert_eq!(state1, Some("running"));

    // Resume from committed byte offset once writer flushes remainder of line 2.
    let chunk2 = format!("{partial_a}{partial_b}");
    let (consumed2, lines2, state2) = antigravity_transcript_step(chunk2.as_bytes(), lines1, 0);
    assert_eq!(consumed2, chunk2.len());
    assert_eq!(lines2, 2);
    assert_eq!(state2, Some("completed"));

    // When woke_at_lines == 2, no new state is emitted until a 3rd line arrives.
    let (_, lines_same, state_none) = antigravity_transcript_step(b"", 2, 2);
    assert_eq!(lines_same, 2);
    assert_eq!(state_none, None);
}

#[test]
fn antigravity_cursor_handles_swarm_wait_checkpoint_model_and_errors() {
    let mut cursor = AntigravityTranscriptCursor::default();
    let chunk1 = format!(
        "{}\n{}\n",
        json!({"step_index":0,"type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=root content=Review PR\n</SYSTEM_MESSAGE>"}),
        json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "model": "gemini-3-flash",
            "tool_calls": [
                {"name": "post_message", "args": {"text": "\"Posted review\""}},
                {"name": "swarm_wait", "args": {"for": "\"mentions\""}}
            ]
        })
    );
    let (_, lines1, state1) =
        antigravity_transcript_step_with_cursor(chunk1.as_bytes(), 0, 0, &mut cursor);
    assert_eq!(lines1, 2);
    assert_eq!(state1, Some("running"));
    assert_eq!(cursor.last_model.as_deref(), Some("gemini-3-flash"));

    // `post_message` finishes -> still running because `swarm_wait` result has not landed yet.
    let chunk2 = format!(
        "{}\n",
        json!({"step_index":2,"type":"GENERIC","status":"DONE","content":"ok"})
    );
    let (_, lines2, state2) =
        antigravity_transcript_step_with_cursor(chunk2.as_bytes(), lines1, 0, &mut cursor);
    assert_eq!(state2, Some("running"));

    // `swarm_wait` finishes DONE -> parked/idle ("completed").
    let chunk3 = format!(
        "{}\n",
        json!({"step_index":3,"type":"GENERIC","status":"DONE","content":"parked"})
    );
    let (_, lines3, state3) =
        antigravity_transcript_step_with_cursor(chunk3.as_bytes(), lines2, 0, &mut cursor);
    assert_eq!(state3, Some("completed"));

    // Trailing CHECKPOINT must not flip completed back to running.
    let chunk4 = format!(
        "{}\n",
        json!({"step_index":4,"type":"CHECKPOINT","status":"DONE"})
    );
    let (_, lines4, state4) =
        antigravity_transcript_step_with_cursor(chunk4.as_bytes(), lines3, 0, &mut cursor);
    assert_eq!(state4, None);

    // Waking @mention SYSTEM_MESSAGE flips worker back to running.
    let chunk5 = format!(
        "{}\n",
        json!({"step_index":5,"type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=system content=@reviewer please recheck\n</SYSTEM_MESSAGE>"})
    );
    let (_, _, state5) =
        antigravity_transcript_step_with_cursor(chunk5.as_bytes(), lines4, 0, &mut cursor);
    assert_eq!(state5, Some("running"));

    // Full transcript renders swarm tools, multi-edits, RUNNING generic, and ERROR_MESSAGE.
    let full = [
        json!({
            "step_index": 0,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {"name": "post_message", "args": {"channel": "\"review\"", "text": "\"LGTM\""}},
                {"name": "read_board", "args": {}},
                {"name": "edit_file", "args": {"Path": "\"/w/a.rs\"", "Edits": "[{\"Target\":\"old\",\"Replacement\":\"new\"}]"}},
                {"name": "run_command", "args": {"CommandLine": "\"sleep 30\""}}
            ]
        }),
        json!({"step_index": 1, "type": "CHECKPOINT", "status": "DONE"}),
        json!({"step_index": 2, "type": "GENERIC", "status": "DONE", "content": "posted"}),
        json!({"step_index": 3, "type": "GENERIC", "status": "DONE", "content": "Created At: 2026-12-17T00:00:00Z\n#1 @coord: hi"}),
        json!({"step_index": 4, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 5, "type": "GENERIC", "status": "RUNNING", "content": "Tool is running as a background task"}),
        json!({"step_index": 6, "type": "ERROR_MESSAGE", "error": "Quota exhausted"}),
    ]
    .iter()
    .map(|v| format!("{v}\n"))
    .collect::<String>();
    let items = antigravity(&full);
    assert_eq!(items[0]["name"], "Post to swarm board");
    assert_eq!(items[0]["detail"]["text"], "#review\nLGTM");
    assert_eq!(items[0]["status"], "completed");
    assert_eq!(items[1]["name"], "Read swarm board");
    assert_eq!(items[1]["detail"]["text"], "#1 @coord: hi");
    assert_eq!(items[2]["detail"]["type"], "edit");
    assert_eq!(items[2]["detail"]["addedLines"], 1);
    assert_eq!(items[2]["detail"]["removedLines"], 1);
    let diff = items[2]["detail"]["unifiedDiff"]
        .as_str()
        .unwrap_or_default();
    assert!(diff.contains("-old") && diff.contains("+new"), "{diff}");
    assert_eq!(items[3]["status"], "running"); // backgrounded GENERIC RUNNING step stays running
    assert_eq!(items[4]["type"], "error");
    assert_eq!(items[4]["message"], "Quota exhausted");

    // In-progress GENERIC step before any later turn boundary stays "running".
    let live = format!(
        "{}\n{}\n",
        json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"cargo test\""}}]}),
        json!({"step_index":1,"type":"GENERIC","status":"RUNNING","content":"running..."})
    );
    let live_items = antigravity(&live);
    assert_eq!(live_items[0]["status"], "running");
}

#[test]
fn antigravity_resolves_swarm_roster_and_detached_subagent_launch_ids() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
    let root_id = "11111111-1111-4111-8111-111111111111";
    let sub_cid = "22222222-2222-4222-8222-222222222222";
    let w1_cid = "33333333-3333-4333-8333-333333333333";
    let w2_cid = "44444444-4444-4444-8444-444444444444";

    let brain = dir.path().join("antigravity-acp/brain");
    let root_sys = brain.join(root_id).join(".system_generated");
    fs::create_dir_all(root_sys.join("subagents")).unwrap();
    fs::create_dir_all(root_sys.join("swarm")).unwrap();

    fs::write(
        root_sys.join("subagents").join(format!("{sub_cid}.json")),
        json!({
            "conversationId": sub_cid,
            "state": "SUBAGENT_STATE_ALIVE",
            "subagentDescriptor": {"typeName": "research", "role": "Perf Auditor"}
        })
        .to_string(),
    )
    .unwrap();
    let sub_inbox = brain.join(sub_cid).join(".system_generated/messages");
    fs::create_dir_all(&sub_inbox).unwrap();
    fs::write(
        sub_inbox.join("msg-1.json"),
        json!({
            "id": "msg-1",
            "sender": root_id,
            "content": "Audit perf",
            "sourceMetadata": {
                "tool": {
                    "conversationId": root_id,
                    "toolCall": {"id": "call_sub_1", "name": "invoke_subagent"}
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    fs::write(
        root_sys.join("swarm/members.json"),
        json!({
            "title": "Fix Auth Swarm",
            "members": {
                "coordinator": {"conversation_id": root_id, "role": "coordinator"},
                "fix-1": {"conversation_id": w1_cid, "role": "worker", "model": "gemini-3-flash", "wake_mode": "working"},
                "fix-2": {"conversation_id": w2_cid, "role": "worker", "model": "gemini-3-pro", "wake_mode": "mentions", "killed": false}
            }
        })
        .to_string(),
    )
    .unwrap();

    let roster = antigravity_swarm_roster(&settings, root_id).unwrap();
    assert_eq!(roster.title.as_deref(), Some("Fix Auth Swarm"));
    assert_eq!(roster.members.len(), 2);
    assert_eq!(roster.members[0].name, "fix-1");
    assert!(roster.members[0].working);
    assert_eq!(roster.members[1].name, "fix-2");
    assert!(roster.members[1].parked);

    assert_eq!(
        resolve_antigravity_subagent_conversation_id(
            &settings,
            root_id,
            "call_sub_1",
            Some("Perf Auditor"),
            false
        ),
        Some(sub_cid.to_owned())
    );
    assert_eq!(
        resolve_antigravity_subagent_conversation_id(
            &settings,
            root_id,
            "call_sw:fix-1",
            Some("@fix-1"),
            true
        ),
        Some(w1_cid.to_owned())
    );
    assert_eq!(
        resolve_antigravity_subagent_conversation_id(
            &settings,
            root_id,
            "call_sw_single",
            Some("@fix-2"),
            true
        ),
        Some(w2_cid.to_owned())
    );
    assert_eq!(
        resolve_antigravity_subagent_conversation_id(
            &settings,
            root_id,
            &format!("swarm:{w1_cid}"),
            None,
            true
        ),
        Some(w1_cid.to_owned())
    );

    // Tail state skips orphaned leading GENERIC lines when truncated instead of reporting false "running".
    let orphan_only = format!(
        "{}\n{}\n",
        json!({"step_index":10,"type":"GENERIC","status":"DONE","content":"huge output"}),
        json!({"step_index":11,"type":"GENERIC","status":"DONE","content":"more output"})
    );
    let (st, _, saw_boundary) = antigravity_tail_state_from_slice(orphan_only.as_bytes(), true);
    assert!(!saw_boundary);
    assert_eq!(st, None);

    let orphan_then_done = format!(
        "{orphan_only}{}\n",
        json!({"step_index":12,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","content":"Finished."})
    );
    let (st2, model2, saw_boundary2) =
        antigravity_tail_state_from_slice(orphan_then_done.as_bytes(), true);
    assert!(saw_boundary2);
    assert_eq!(st2, Some("completed"));
    assert_eq!(model2.as_deref(), Some("gemini-4-neon"));

    // Symlinked transcript.jsonl outside brain/ must be rejected everywhere.
    #[cfg(unix)]
    {
        let secret = dir.path().join("outside-secret.jsonl");
        fs::write(
            &secret,
            format!(
                "{}\n",
                json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","content":"secret"})
            ),
        )
        .unwrap();
        let link_cid = "55555555-5555-4555-8555-555555555555";
        let link_logs = brain.join(link_cid).join(".system_generated/logs");
        fs::create_dir_all(&link_logs).unwrap();
        std::os::unix::fs::symlink(&secret, link_logs.join("transcript.jsonl")).unwrap();
        assert!(!antigravity_has_transcript(&settings, link_cid));
        assert!(read_antigravity_transcript_chunk(&settings, link_cid, 0, u64::MAX).is_none());
        assert_eq!(
            antigravity_transcript_tail_state(&settings, link_cid),
            (None, None)
        );
        assert!(antigravity_subagent(&settings, link_cid).is_none());
    }
}

#[test]
fn since_preserves_codex_paragraph_join_and_claude_whitespace_guard() {
    let dir = tempfile::tempdir().unwrap();

    let codex_path = dir.path().join("codex.jsonl");
    let mut prefix = String::new();
    prefix.push_str(
        r#"{"timestamp":"2026-12-01T00:00:00Z","type":"event_msg","payload":{"type":"item_completed","item":{"id":"m1","type":"AgentMessage","content":[{"text":"first paragraph"}]}}}"#,
    );
    prefix.push('\n');
    let noise = format!(
        "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"pad\":\"{}\"}}}}\n",
        "x".repeat(1024)
    );
    for _ in 0..70 {
        prefix.push_str(&noise);
    }
    let from_codex = prefix.len();
    let suffix = r#"{"timestamp":"2026-12-01T00:00:05Z","type":"event_msg","payload":{"type":"item_completed","item":{"id":"m2","type":"AgentMessage","content":[{"text":"second paragraph"}]}}}"#;
    fs::write(&codex_path, format!("{prefix}{suffix}\n")).unwrap();
    let (codex_tail, end_codex) = since("codex", &codex_path, from_codex).unwrap();
    assert_eq!(end_codex, from_codex + suffix.len() + 1);
    assert_eq!(codex_tail.len(), 1);
    assert_eq!(codex_tail[0]["type"], "assistant_message");
    assert_eq!(codex_tail[0]["text"], "\n\nsecond paragraph");

    let claude_path = dir.path().join("claude.jsonl");
    let claude_first = r#"{"type":"assistant","timestamp":"2026-12-01T00:00:00Z","message":{"model":"claude","content":[{"type":"text","text":"first reply"}]}}"#;
    let claude_second = r#"{"type":"assistant","timestamp":"2026-12-01T00:00:02Z","message":{"model":"claude","content":[{"type":"text","text":"   \n\t "},{"type":"text","text":"second reply"}]}}"#;
    let claude_prefix = format!("{claude_first}\n");
    let from_claude = claude_prefix.len();
    fs::write(&claude_path, format!("{claude_prefix}{claude_second}\n")).unwrap();
    assert!(!claude_tail_self_contained(&format!("{claude_second}\n")));
    let (claude_tail, _) = since("claude", &claude_path, from_claude).unwrap();
    assert_eq!(claude_tail.len(), 1);
    assert_eq!(claude_tail[0]["text"], "\n\nsecond reply");

    let thinking_tail = r#"{"type":"assistant","message":{"model":"claude","content":[{"type":"thinking","thinking":"  "},{"type":"thinking","thinking":"deep thought"}]}}"#;
    assert!(!claude_tail_self_contained(&format!("{thinking_tail}\n")));
}

#[test]
fn claude_and_antigravity_history_stamp_subagent_ids_and_orch_brief() {
    let claude_record = [
        json!({
            "type": "assistant",
            "message": {
                "model": "claude-opus-4-6",
                "content": [{
                    "type": "tool_use",
                    "id": "toolu_hist_1",
                    "name": "Task",
                    "input": {"subagent_type": "Explore", "description": "Read files"}
                }]
            }
        }),
        json!({
            "type": "user",
            "message": {
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_hist_1",
                    "content": "Found 2 files",
                    "is_error": false
                }]
            }
        }),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let claude_out = claude(&claude_record);
    assert_eq!(claude_out.len(), 2);
    assert_eq!(
        claude_out[0]["detail"]["subagentIds"],
        json!(["toolu_hist_1"])
    );
    assert_eq!(
        claude_out[1]["detail"]["subagentIds"],
        json!(["toolu_hist_1"])
    );

    let agy_record = [
        json!({
            "step_index": 0,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {
                    "id": "call_explicit_1",
                    "name": "default_api:invoke_subagent",
                    "args": {"TypeName": "\"research\"", "Role": "\"Inspector\""}
                },
                {
                    "name": "invoke_subagent",
                    "args": {"TypeName": "\"explore\"", "Prompt": "\"Check logs\""}
                },
                {
                    "name": "run_command",
                    "args": {"CommandLine": "\"aries subagent list --json\""}
                }
            ]
        }),
        json!({"step_index": 1, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 2, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 3, "type": "GENERIC", "status": "DONE", "content": "{\"subagents\":[]}"}),
    ]
    .map(|entry| entry.to_string())
    .join("\n");
    let agy_out = antigravity(&agy_record);
    assert_eq!(agy_out[0]["callId"], "call_explicit_1");
    assert_eq!(
        agy_out[0]["detail"]["subagentIds"],
        json!(["call_explicit_1"])
    );
    assert_eq!(agy_out[1]["callId"], "step-0-1");
    assert_eq!(agy_out[1]["detail"]["subagentIds"], json!(["step-0-1"]));
    assert_eq!(
        agy_out[2]["detail"]["orch"]["actions"],
        json!(["subagents_list"])
    );
    assert_eq!(agy_out[2]["detail"]["orch"]["docked"], json!(false));
    assert_eq!(agy_out[2]["detail"]["orch"]["isEvidence"], json!(false));
}

#[test]
fn antigravity_edits_multi_replace_and_writes_emit_canonical_unified_diff_and_counts() {
    let huge_lines = (1..=1500)
        .map(|i| format!("line {i} with enough padding to exceed sixty kilobytes overall"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(huge_lines.len() > crate::provider::diff::KEPT);

    let record = [
        json!({
            "step_index": 0,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {
                    "id": "call-edit-single",
                    "name": "edit_file",
                    "args": {
                        "Path": "\"/w/single.rs\"",
                        "Target": "\"let a = 1;\\nlet b = 2;\\n\"",
                        "Replacement": "\"let a = 1;\\nlet b = 3;\\nlet c = 4;\\n\""
                    }
                },
                {
                    "id": "call-edit-multi",
                    "name": "edit_file",
                    "args": {
                        "Path": "\"/w/multi.rs\"",
                        "Edits": "[{\"Target\":\"alpha\\n\",\"Replacement\":\"alpha2\\n\"},{\"Target\":\"beta\\ngamma\\n\",\"Replacement\":\"beta2\\n\"}]"
                    }
                },
                {
                    "id": "call-multi-replace",
                    "name": "multi_replace_file_content",
                    "args": {
                        "TargetFile": "\"/w/chunks.rs\"",
                        "ReplacementChunks": "[{\"TargetContent\":\"old_one\\n\",\"ReplacementContent\":\"new_one\\nextra_one\\n\"},{\"TargetContent\":\"old_two\\n\",\"ReplacementContent\":\"\"}]"
                    }
                },
                {
                    "id": "call-write-small",
                    "name": "write_file",
                    "args": {
                        "Path": "\"/w/new.rs\"",
                        "Content": "\"fn main() {}\\nprintln!(\\\"hi\\\");\\n\""
                    }
                },
                {
                    "id": "call-write-large",
                    "name": "write_to_file",
                    "args": {
                        "TargetFile": "\"/w/large.txt\"",
                        "CodeContent": serde_json::to_string(&huge_lines).unwrap()
                    }
                }
            ]
        }),
        json!({"step_index": 1, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 2, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 3, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 4, "type": "GENERIC", "status": "DONE", "content": "ok"}),
        json!({"step_index": 5, "type": "GENERIC", "status": "DONE", "content": "ok"}),
    ]
    .iter()
    .map(|entry| format!("{entry}\n"))
    .collect::<String>();

    let items = antigravity(&record);
    assert_eq!(items.len(), 5);

    let single = &items[0]["detail"];
    assert_eq!(single["type"], "edit");
    assert_eq!(single["filePath"], "/w/single.rs");
    assert_eq!(single["addedLines"], 2);
    assert_eq!(single["removedLines"], 1);
    assert!(single.get("oldString").is_none());
    assert!(single.get("newString").is_none());
    assert!(
        single["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-let b = 2;\n+let b = 3;\n+let c = 4;\n")
    );

    let multi = &items[1]["detail"];
    assert_eq!(multi["type"], "edit");
    assert_eq!(multi["filePath"], "/w/multi.rs");
    assert_eq!(multi["addedLines"], 2);
    assert_eq!(multi["removedLines"], 3);
    assert!(multi.get("oldString").is_none());
    assert!(multi.get("newString").is_none());
    let multi_diff = multi["unifiedDiff"].as_str().unwrap();
    assert!(multi_diff.contains("-alpha\n+alpha2\n"), "{multi_diff}");
    assert!(
        multi_diff.contains("-beta\n-gamma\n+beta2\n"),
        "{multi_diff}"
    );

    let chunks = &items[2]["detail"];
    assert_eq!(chunks["type"], "edit");
    assert_eq!(chunks["filePath"], "/w/chunks.rs");
    assert_eq!(chunks["addedLines"], 2);
    assert_eq!(chunks["removedLines"], 2);
    assert!(chunks.get("oldString").is_none());
    assert!(chunks.get("newString").is_none());
    let chunks_diff = chunks["unifiedDiff"].as_str().unwrap();
    assert!(
        chunks_diff.contains("-old_one\n+new_one\n+extra_one\n"),
        "{chunks_diff}"
    );
    assert!(chunks_diff.contains("-old_two\n"), "{chunks_diff}");

    let write_small = &items[3]["detail"];
    assert_eq!(write_small["type"], "write");
    assert_eq!(write_small["filePath"], "/w/new.rs");
    assert_eq!(write_small["addedLines"], 2);
    assert_eq!(write_small["removedLines"], 0);
    assert_eq!(write_small["content"], "fn main() {}\nprintln!(\"hi\");\n");

    let write_large = &items[4]["detail"];
    assert_eq!(write_large["type"], "write");
    assert_eq!(write_large["filePath"], "/w/large.txt");
    assert_eq!(write_large["addedLines"], 1500);
    assert_eq!(write_large["removedLines"], 0);
    let kept_content = write_large["content"].as_str().unwrap();
    assert!(kept_content.ends_with('…'));
    assert!(kept_content.len() <= crate::provider::diff::KEPT + '…'.len_utf8());
}

#[test]
fn codex_pictures_matches_id_normalized_text_archived_and_skips_large_noise() {
    let dir = tempfile::tempdir().unwrap();
    let codex_home = dir.path().join("codex");
    let day_dir = codex_home
        .join("sessions")
        .join("2026")
        .join("01")
        .join("02");
    let archived_dir = codex_home.join("archived_sessions");
    fs::create_dir_all(&day_dir).unwrap();
    fs::create_dir_all(&archived_dir).unwrap();

    let session_a = "00000000-0000-4000-8000-0000000000aa";
    let path_a = day_dir.join(format!(
        "rollout-2026-01-02-{}.jsonl",
        session_a.to_uppercase()
    ));
    let huge_noise = json!({
        "type": "event_msg",
        "payload": {"type": "noise", "blob": "x".repeat(512 * 1024)}
    });
    let line_by_id = json!({
        "payload": {
            "role": "user",
            "id": "msg-by-id",
            "content": [
                {"type": "input_text", "text": "describe this"},
                {"type": "input_image", "image_url": "data:image/png;base64,SUQ="},
                {"type": "input_image", "image_url": "https://example.com/ignored.png"},
                {"type": "input_image", "image_url": "data:text/plain;base64,Tk8="}
            ]
        }
    });
    let line_old_text = json!({
        "payload": {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "<image> inspect   layout </image>"},
                {"type": "input_image", "image_url": "data:image/png;base64,T0xE"}
            ]
        }
    });
    let line_new_text = json!({
        "payload": {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "<image>"},
                {"type": "input_text", "text": "inspect\nlayout"},
                {"type": "input_text", "text": "</image>"},
                {"type": "input_image", "image_url": "data:image/jpeg;base64,TkVX"}
            ]
        }
    });
    fs::write(
        &path_a,
        format!("{huge_noise}\n{line_by_id}\n{line_old_text}\n{line_new_text}\n"),
    )
    .unwrap();

    let session_b = "00000000-0000-4000-8000-0000000000bb";
    let path_b = archived_dir.join(format!("{session_b}.jsonl"));
    fs::write(
        &path_b,
        format!(
            "{}\n",
            json!({
                "payload": {
                    "role": "user",
                    "id": "archived-msg",
                    "content": [
                        {"type": "input_image", "image_url": "data:image/webp;base64,QVJD"}
                    ]
                }
            })
        ),
    )
    .unwrap();

    let settings = json!({"env": {"CODEX_HOME": codex_home}});
    assert_eq!(record("codex", &settings, session_a), Some(path_a));
    assert_eq!(record("codex", &settings, session_b), Some(path_b));
    assert_eq!(record("codex", &settings, "../escape"), None);

    let by_id = codex_pictures(&settings, session_a, "msg-by-id", "");
    assert_eq!(
        by_id,
        vec![json!({"mimeType": "image/png", "data": "SUQ="})]
    );

    let by_text = codex_pictures(&settings, session_a, "", "inspect layout");
    assert_eq!(
        by_text,
        vec![json!({"mimeType": "image/jpeg", "data": "TkVX"})]
    );

    let archived = codex_pictures(&settings, session_b, "archived-msg", "");
    assert_eq!(
        archived,
        vec![json!({"mimeType": "image/webp", "data": "QVJD"})]
    );
}

#[test]
fn record_for_cwd_and_stamps_handle_claude_codex_profiles_and_cache_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let claude_a = dir.path().join("claude-a");
    let claude_b = dir.path().join("claude-b");
    let codex_home = dir.path().join("codex");
    let cwd = "/tmp/my_repo/app";
    let claude_folder = "-tmp-my-repo-app";
    let claude_session = "claude-sess-1";
    let claude_file = claude_b
        .join("projects")
        .join(claude_folder)
        .join(format!("{claude_session}.jsonl"));
    fs::create_dir_all(claude_file.parent().unwrap()).unwrap();
    fs::write(&claude_file, b"{\"type\":\"user\"}\n").unwrap();

    let codex_session = "11111111-2222-4333-8444-555555555555";
    let codex_day = codex_home
        .join("sessions")
        .join("2026")
        .join("01")
        .join("02");
    fs::create_dir_all(&codex_day).unwrap();
    let codex_file = codex_day.join(format!("rollout-2026-{codex_session}.jsonl"));
    fs::write(&codex_file, b"{\"type\":\"session_meta\"}\n").unwrap();

    let claude_dirs = format!("{},{}", claude_a.display(), claude_b.display());
    let config = json!({
        "providers": {
            "claude": {"env": {"CLAUDE_CONFIG_DIR": claude_dirs}},
            "claude-work": {"extends": "claude", "env": {"CLAUDE_CONFIG_DIR": claude_dirs}},
            "codex": {"env": {"CODEX_HOME": codex_home}},
        }
    });

    assert_eq!(
        record_for_cwd(
            "claude",
            &config["providers"]["claude"],
            cwd,
            claude_session
        ),
        Some(claude_file.clone())
    );
    assert_eq!(
        record_for_cwd(
            "claude",
            &config["providers"]["claude"],
            "/other",
            claude_session
        ),
        Some(claude_file.clone())
    );
    assert_eq!(
        record_for_cwd("claude", &config["providers"]["claude"], cwd, "../bad"),
        None
    );

    let missing_session = "claude-later-2";
    let items = vec![
        (
            "claude-work".to_owned(),
            cwd.to_owned(),
            claude_session.to_owned(),
        ),
        ("codex".to_owned(), cwd.to_owned(), codex_session.to_owned()),
        (
            "claude".to_owned(),
            cwd.to_owned(),
            missing_session.to_owned(),
        ),
    ];
    let first = stamps(&config, &items);
    assert_eq!(first[0].map(|(s, _)| s), Some(16));
    assert!(first[0].unwrap().1 > 0);
    assert_eq!(first[1].map(|(s, _)| s), Some(24));
    assert!(first[2].is_none());

    let later_file = claude_b
        .join("projects")
        .join(claude_folder)
        .join(format!("{missing_session}.jsonl"));
    fs::write(&later_file, b"{\"ok\":true}\n").unwrap();

    let still_cached_negative = stamps(&config, &items);
    assert!(still_cached_negative[2].is_none());

    std::thread::sleep(std::time::Duration::from_millis(25));
    let after_ttl =
        super::stamps::stamps_with_ttl(&config, &items, std::time::Duration::from_millis(10));
    assert_eq!(after_ttl[2].map(|(s, _)| s), Some(12));

    let archived_dir = codex_home.join("archived_sessions");
    fs::create_dir_all(&archived_dir).unwrap();
    let moved_codex = archived_dir.join(format!("{codex_session}.jsonl"));
    fs::rename(&codex_file, &moved_codex).unwrap();
    fs::write(
        &moved_codex,
        b"{\"type\":\"session_meta\",\"moved\":true}\n",
    )
    .unwrap();

    let after_move = stamps(&config, &items);
    assert_eq!(after_move[1].map(|(s, _)| s), Some(37));

    fs::remove_file(&moved_codex).unwrap();
    let after_delete = stamps(&config, &items);
    assert!(after_delete[1].is_none());
}

#[test]
fn codex_pictures_does_not_match_image_tag_only_query_to_other_image_only_messages() {
    let dir = tempfile::tempdir().unwrap();
    let session = "33333333-4444-4555-8666-777777777777";
    let sessions = dir
        .path()
        .join("sessions")
        .join("2026")
        .join("01")
        .join("03");
    fs::create_dir_all(&sessions).unwrap();
    fs::write(
        sessions.join(format!("rollout-{session}.jsonl")),
        format!(
            "{}\n",
            json!({
                "payload": {
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "<image>   </image>"},
                        {"type": "input_image", "image_url": "data:image/png;base64,T05MWQ=="}
                    ]
                }
            })
        ),
    )
    .unwrap();
    let settings = json!({"env": {"CODEX_HOME": dir.path()}});
    assert!(codex_pictures(&settings, session, "", "<image></image>").is_empty());
    assert_eq!(
        codex_pictures(&settings, session, "", "<image>   </image>"),
        vec![json!({"mimeType": "image/png", "data": "T05MWQ=="})]
    );
}

#[test]
fn compressed_codex_records_use_uncompressed_offsets_and_preserve_paragraphs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("sessions");
    fs::create_dir_all(&root).unwrap();
    let cfg = json!({"env":{"CODEX_HOME":dir.path()}});
    let path = root.join("rollout-test-cold.jsonl.zst");
    let line = |text: &str| {
        format!(
            "{}\n",
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"text":text}]}}})
        )
    };
    let a = format!(
        "{}\n{}\n{}",
        json!({"type":"session_meta","payload":{"id":"cold","cwd":"/repo"}}),
        json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"msg","content":[{"text":"open compressed"}]}}}),
        line("first")
    );
    let all = format!("{a}{}", line("second"));
    fs::write(&path, zstd::encode_all(all.as_bytes(), 1).unwrap()).unwrap();
    assert_eq!(
        record("codex", &cfg, "cold").as_deref(),
        Some(path.as_path())
    );
    let (items, end) = since("codex", &path, a.len()).unwrap();
    assert_eq!(items[0]["text"], "\n\nsecond");
    assert_eq!(end, all.len());
    let recent_sessions = recent("codex", "codex", &cfg, 10, "compressed");
    assert_eq!(recent_sessions.len(), 1);
    assert_eq!(recent_sessions[0]["providerHandleId"], "cold");
    assert_eq!(codex_preview(&path).unwrap()[0]["text"], "open compressed");
    let plain = path.with_extension("");
    fs::write(&plain, &all).unwrap();
    assert_eq!(record("codex", &cfg, "cold"), Some(plain));
    assert_eq!(recent("codex", "codex", &cfg, 10, "").len(), 1);
}
