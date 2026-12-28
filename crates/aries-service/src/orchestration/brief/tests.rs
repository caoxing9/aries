use super::*;
use crate::provider::diff;

fn mcp(name: &str, status: &str, input: Value, output: Value) -> Value {
    json!({"type":"tool_call","callId":"c1","name":name,"status":status,"detail":{"type":"unknown","input":input,"output":output}})
}

fn sh(status: &str, cmd: &str, output: Value) -> Value {
    json!({"type":"tool_call","callId":"c1","name":"shell","status":status,"detail":{"type":"shell","command":cmd,"output":output}})
}

#[test]
fn enriches_all_sizes_fallbacks_non_evidence_errors_and_peer() {
    let running = enrich_item(&mcp(
        "aries_orch",
        "running",
        json!({"action":"wait","workerIds":["w1","$bad"]}),
        Value::Null,
    ));
    assert_eq!(running["detail"]["orchActions"], json!(["wait"]));
    assert_eq!(
        running["detail"]["orchWorkers"],
        json!([{"workerId":"w1","sourceAction":"wait","hasOutcome":false}])
    );

    let short_del = enrich_item(&mcp(
        "MCP Tool aries_orch",
        "completed",
        json!({"action":"spawn","to":"codex:gpt-5.4","label":"Fix","role":"reviewer","group":"g1"}),
        json!({"workerId":"w-s","isolation":"worktree"}),
    ));
    assert_eq!(short_del["detail"]["orchActions"], json!(["delegate"]));
    assert_eq!(
        short_del["detail"]["orchWorkers"],
        json!([{"workerId":"w-s","label":"Fix","provider":"codex","role":"reviewer","group":"g1","isolation":"worktree","sourceAction":"delegate","hasOutcome":false}])
    );

    for (item, want_actions) in [
        (
            mcp(
                "aries_orch/aries_orch",
                "completed",
                json!({}),
                json!({"workers":[{"workerId":"w"}]}),
            ),
            json!(["status"]),
        ),
        (
            mcp(
                "mcp__aries_orch__aries_orch",
                "completed",
                json!({"action":"board","op":"list"}),
                json!({"boardId":"b1","items":[]}),
            ),
            json!(["board_list"]),
        ),
        (
            mcp(
                "aries_orch.aries_orch",
                "failed",
                json!({"action":"wait","workerId":"w1"}),
                json!({"completed":[{"workerId":"w1","phase":"completed"}]}),
            ),
            json!(["wait"]),
        ),
    ] {
        let got = enrich_item(&item);
        assert_eq!(got["detail"]["orchActions"], want_actions);
        assert!(got["detail"].get("orchWorkers").is_none());
    }

    let err = enrich_item(&mcp(
        "aries_orch.aries_orch",
        "completed",
        json!({"action":"apply"}),
        json!({"isError":true,"content":[{"type":"text","text":"Applied worker w1"}]}),
    ));
    assert_eq!(
        (
            err["detail"]["orchActions"].clone(),
            err["detail"]["outputIsError"].clone()
        ),
        (json!(["apply"]), json!(true))
    );
    assert!(err["detail"].get("orchWorkers").is_none());

    let peer = enrich_item(&mcp(
        "aries_orch.aries_orch",
        "completed",
        json!({"action":"send","workerId":"p1"}),
        json!({"workerId":"p1","peer":true,"delivery":"dispatched"}),
    ));
    assert_eq!(
        (
            peer["detail"]["orchActions"].clone(),
            peer["detail"]["peer"].clone()
        ),
        (json!(["send"]), json!(true))
    );
    assert!(peer["detail"].get("orchWorkers").is_none());

    let cat = sh(
        "completed",
        "cat fixture.json",
        json!(json!({"isError":true,"peer":true}).to_string()),
    );
    assert_eq!(enrich_item(&cat), cat);
}

#[test]
fn normalizes_wait_buckets_read_json_and_ignores_inbox() {
    let wait_text = format!(
        "{}\n\n[Aries Inbox · 1 completed result(s) waiting for you]\n- w-inbox",
        serde_json::to_string_pretty(&json!({
            "completed": [
                {"workerId":"w-ok","label":"Review","provider":"codex","model":"gpt-5.4","role":"reviewer","status":"idle","phase":"idle","isolation":"worktree","lastReply":"x".repeat(3000),"diffStat":{"additions":9,"deletions":2,"files":["a.rs"]}},
                {"workerId":"w-fail","provider":"claude","status":"error","phase":"failed","lastFailure":{"detail":"cargo test failed"}},
                {"workerId":"w-int","provider":"codex","status":"idle","phase":"interrupted","lastFailure":{"reason":"timeout"}}
            ],
            "waitingOnHuman": [{"workerId":"w-wait","label":"Deploy","status":"error","phase":"failed","tools":["shell"]}],
            "stillRunning": [{"workerId":"w-run","label":"Docs","status":"idle","activity":{"toolCallCount":3}}],
            "pendingInbox": [{"workerId":"w-inbox"}]
        })).unwrap()
    );
    let waited = enrich_item(&mcp(
        "aries_orch.aries_orch",
        "completed",
        json!({"action":"wait"}),
        json!({"content":[{"type":"text","text":wait_text}]}),
    ));
    assert_eq!(
        waited["detail"]["orchWorkers"],
        json!([
            {"workerId":"w-ok","label":"Review","provider":"codex","model":"gpt-5.4","role":"reviewer","status":"idle","phase":"completed","isolation":"worktree","diffStat":{"additions":9,"deletions":2,"files":["a.rs"]},"sourceAction":"wait","hasOutcome":true},
            {"workerId":"w-fail","provider":"claude","status":"error","phase":"failed","error":"cargo test failed","sourceAction":"wait","hasOutcome":true},
            {"workerId":"w-int","provider":"codex","status":"idle","phase":"interrupted","error":"timeout","sourceAction":"wait","hasOutcome":true},
            {"workerId":"w-wait","label":"Deploy","status":"waiting","phase":"waiting_human","sourceAction":"wait","hasOutcome":false},
            {"workerId":"w-run","label":"Docs","status":"running","phase":"running","sourceAction":"wait","hasOutcome":false}
        ])
    );

    let read = enrich_item(&mcp(
        "mcp__aries_orch__aries_orch",
        "completed",
        json!({"action":"read","workerId":"w-r"}),
        json!({"workerId":"w-r","provider":"claude","model":"claude-opus-4-6","status":"idle","phase":"completed","lineage":{"label":"Sec","role":"reviewer","wakeGroupId":"g1","isolation":"worktree"},"lastReply":"big","messages":[],"patch":"big"}),
    ));
    assert_eq!(
        read["detail"]["orchWorkers"],
        json!([{"workerId":"w-r","label":"Sec","provider":"claude","model":"claude-opus-4-6","role":"reviewer","status":"idle","phase":"completed","group":"g1","isolation":"worktree","sourceAction":"read","hasOutcome":true}])
    );
}

#[test]
fn parses_shell_wrappers_flags_chained_mixed_streams_and_60kb_preclip() {
    let w_out = "[completed] Done (codex) · w1\n";
    let d_out = "Delegated worker w2 (claude / claude-opus-4-6, isolation=worktree)\n";
    for (cmd, out, acts, wid) in [
        (
            r#"/bin/zsh -lc "aries worker wait w1""#,
            w_out,
            json!(["wait"]),
            Some("w1"),
        ),
        (
            "cat <<'EOF' | aries delegate --to codex --label L\nhi\nEOF",
            d_out,
            json!(["delegate"]),
            Some("w2"),
        ),
        (
            "aries worker \\\n wait w1",
            w_out,
            json!(["wait"]),
            Some("w1"),
        ),
        ("aries delegate --list", d_out, json!(["targets"]), None),
        ("aries delegate --help", d_out, json!(["help"]), None),
        (
            "aries worker status && aries worker wait w1",
            w_out,
            json!(["status", "wait"]),
            Some("w1"),
        ),
        (
            r#"aries delegate --exclude codex --to claude "hi""#,
            d_out,
            json!(["delegate"]),
            Some("w2"),
        ),
        (
            "aries worker wait w1 1> /dev/null",
            w_out,
            json!(["wait"]),
            Some("w1"),
        ),
        (
            "aries worker wait \"$wid\"",
            w_out,
            json!(["wait"]),
            Some("w1"),
        ),
    ] {
        let got = enrich_item(&sh("completed", cmd, json!(out)));
        assert_eq!(got["detail"]["orchActions"], acts, "{cmd}");
        assert_eq!(
            got["detail"]["orchWorkers"][0]["workerId"].as_str(),
            wid,
            "{cmd}"
        );
    }

    let dyn_run = enrich_item(&sh("running", "aries worker wait \"$wid\"", Value::Null));
    assert_eq!(dyn_run["detail"]["orchActions"], json!(["wait"]));
    assert!(dyn_run["detail"].get("orchWorkers").is_none());

    let chained_reads = enrich_item(&sh(
        "completed",
        "aries worker read w1 && aries worker read w2",
        json!(
            "Worker w1 (codex / gpt-5.4) [idle]\n[failed] Fake (codex) · w3\nWorker w9 (codex / gpt-5.4) [error]\nWorker w1 (codex / gpt-5.4) [bogus]\nWorker w2 (claude / default) [error]\n"
        ),
    ));
    assert_eq!(
        chained_reads["detail"]["orchWorkers"],
        json!([
            {"workerId":"w1","provider":"codex","model":"gpt-5.4","status":"idle","sourceAction":"read","hasOutcome":false},
            {"workerId":"w2","provider":"claude","status":"error","sourceAction":"read","hasOutcome":true}
        ])
    );

    let mixed = enrich_item(&sh(
        "completed",
        "aries worker send w1 \"Go\" && aries worker wait w1 w2 --json",
        json!(format!(
            "Sent to worker w1 (dispatched)\nNext: wait\n{}\n",
            json!({"completed":[{"workerId":"w1","label":"Build","provider":"codex","phase":"failed","lastFailure":{"detail":"exit 1"}},{"workerId":"w2","label":"Test","provider":"claude","phase":"completed"}],"waitingOnHuman":[],"stillRunning":[]})
        )),
    ));
    assert_eq!(mixed["detail"]["orchActions"], json!(["send", "wait"]));
    assert_eq!(
        mixed["detail"]["orchWorkers"],
        json!([
            {"workerId":"w1","label":"Build","provider":"codex","phase":"failed","error":"exit 1","sourceAction":"wait","hasOutcome":true},
            {"workerId":"w2","label":"Test","provider":"claude","phase":"completed","sourceAction":"wait","hasOutcome":true}
        ])
    );

    let status_wait = enrich_item(&sh(
        "completed",
        "aries worker status --json && aries worker wait w1",
        json!(
            "{\"workers\":[{\"workerId\":\"w-other\"}]}\n[idle] Settled (codex) · w1\n[completed] Bad (codex extra) · w1\n[failed] Fake (codex) · w2\n"
        ),
    ));
    assert_eq!(
        status_wait["detail"]["orchWorkers"],
        json!([{"workerId":"w1","label":"Settled","provider":"codex","phase":"completed","sourceAction":"wait","hasOutcome":true}])
    );

    let multi_del = enrich_item(&sh(
        "completed",
        "aries delegate --to codex --json \"A\" && aries delegate --to claude --json \"B\"",
        json!(format!(
            "{}\n{}\n",
            json!({"workerId":"w-a","isolation":"worktree"}),
            json!({"workerId":"w-b","isolation":"worktree"})
        )),
    ));
    assert_eq!(
        multi_del["detail"]["orchWorkers"],
        json!([{"workerId":"w-a","isolation":"worktree","sourceAction":"delegate","hasOutcome":false},{"workerId":"w-b","isolation":"worktree","sourceAction":"delegate","hasOutcome":false}])
    );

    let read_send_wait = enrich_item(&sh(
        "completed",
        "aries worker read w1 --json && aries worker send w1 \"hi\" && aries worker wait w1",
        json!(format!(
            "{}\nSent to worker w1 (dispatched)\n[completed] Build (codex) · w1\n",
            json!({"workerId":"w1","provider":"codex","model":"gpt-5.4","status":"error","phase":"failed","lastFailure":{"detail":"old boom"},"messages":[]})
        )),
    ));
    assert_eq!(
        read_send_wait["detail"]["orchActions"],
        json!(["read", "send", "wait"])
    );
    assert_eq!(
        read_send_wait["detail"]["orchWorkers"],
        json!([{"workerId":"w1","label":"Build","provider":"codex","model":"gpt-5.4","phase":"completed","sourceAction":"wait","hasOutcome":true}])
    );

    let chained_running = enrich_item(&sh(
        "running",
        "aries delegate --to codex --label NewTask \"hi\" && aries worker wait w-prev",
        Value::Null,
    ));
    assert_eq!(
        chained_running["detail"]["orchWorkers"],
        json!([{"workerId":"w-prev","sourceAction":"wait","hasOutcome":false}])
    );

    let peer_wait_60k = crate::provider::tool(
        "c-60k-pw",
        "shell",
        "completed",
        json!({"type":"shell","command":"aries worker send peer-1 --json \"hi\" && aries worker wait w1","output":format!("{}\n[completed] Build (codex) · w1\n{}\n", json!({"workerId":"peer-1","peer":true,"delivery":"dispatched"}), "x".repeat(diff::KEPT + 5000))}),
        None,
    );
    assert_eq!(
        peer_wait_60k["detail"]["orchActions"],
        json!(["send", "wait"])
    );
    assert!(peer_wait_60k["detail"].get("peer").is_none());
    assert_eq!(
        peer_wait_60k["detail"]["orchWorkers"],
        json!([{"workerId":"w1","label":"Build","provider":"codex","phase":"completed","sourceAction":"wait","hasOutcome":true}])
    );

    let single_peer_60k = crate::provider::tool(
        "c-60k-peer",
        "shell",
        "completed",
        json!({"type":"shell","command":"aries worker send peer-1 --json \"hi\"","output":format!("{}\n", json!({"workerId":"peer-1","peer":true,"pendingInbox":[{"s":"p".repeat(diff::KEPT + 5000)}]}))}),
        None,
    );
    assert_eq!(
        (
            single_peer_60k["detail"]["orchActions"].clone(),
            single_peer_60k["detail"]["peer"].clone()
        ),
        (json!(["send"]), json!(true))
    );
    assert!(single_peer_60k["detail"].get("orchWorkers").is_none());
}

#[test]
fn handles_utf8_names_backfill_truncated_json_error_merge_and_meta() {
    let utf8_shell = json!({
        "type": "tool_call",
        "callId": "c-zh",
        "name": "echo 中文",
        "status": "completed",
        "detail": {"type": "shell", "command": "echo 中文", "output": "中文"}
    });
    assert_eq!(enrich_item(&utf8_shell), utf8_shell);

    let legacy_pre_actions = json!({
        "type": "tool_call",
        "callId": "c-5783",
        "name": "shell",
        "status": "completed",
        "detail": {
            "type": "shell",
            "command": "/bin/zsh -lc 'aries worker wait w1'",
            "output": "clipped...",
            "orchWorkers": [{"workerId": "w1", "phase": "completed", "hasOutcome": true}]
        }
    });
    let backfilled = enrich_item(&legacy_pre_actions);
    assert_eq!(backfilled["detail"]["orchActions"], json!(["wait"]));
    assert_eq!(
        backfilled["detail"]["orchWorkers"],
        json!([{"workerId": "w1", "phase": "completed", "hasOutcome": true}])
    );

    let truncated_legacy = enrich_item(&mcp(
        "aries_orch",
        "completed",
        json!({"action": "wait"}),
        json!(
            "{\"completed\":[{\"workerId\":\"w-old\",\"phase\":\"failed\",\"lastReply\":\"x\",\"pendingInbox\":[{\"workerId\":\"w-inbox\"}]"
        ),
    ));
    assert_eq!(
        truncated_legacy["detail"]["orchWorkers"],
        json!([{"workerId": "w-old", "sourceAction": "wait", "hasOutcome": false}])
    );

    let keep_err = enrich_item(&sh(
        "completed",
        "aries worker read w1 --json && aries worker wait w1",
        json!(format!(
            "{}\n[failed] Build (codex) · w1\n",
            json!({"workerId":"w1","provider":"codex","status":"error","phase":"failed","lastFailure":{"detail":"cargo test failed"},"messages":[]})
        )),
    ));
    assert_eq!(
        keep_err["detail"]["orchWorkers"],
        json!([{"workerId":"w1","label":"Build","provider":"codex","phase":"failed","error":"cargo test failed","sourceAction":"wait","hasOutcome":true}])
    );

    let diff_meta = enrich_item(&sh(
        "completed",
        "/bin/zsh -lc 'aries worker diff --home /tmp w-55'",
        json!(""),
    ));
    assert_eq!(diff_meta["detail"]["orchActions"], json!(["diff"]));
    assert_eq!(diff_meta["detail"]["orchMeta"], json!({"workerId": "w-55"}));

    let board_meta = enrich_item(&sh(
        "completed",
        "aries board publish --title \"Design\"",
        json!(""),
    ));
    assert_eq!(
        board_meta["detail"]["orchMeta"],
        json!({"op": "publish", "title": "Design"})
    );

    let unclosed_many = format!(
        "{}{{\"workerId\":\"w-tail\",\"phase\":\"completed\"}}",
        "{\n".repeat(4000)
    );
    let linear = enrich_item(&mcp(
        "aries_orch",
        "completed",
        json!({"action": "read"}),
        json!(unclosed_many),
    ));
    assert_eq!(
        linear["detail"]["orchWorkers"][0]["workerId"],
        json!("w-tail")
    );

    let balanced_invalid = format!("{}{}", "{\n".repeat(4000), "}\n".repeat(4000));
    let linear_invalid = enrich_item(&mcp(
        "aries_orch",
        "completed",
        json!({"action": "read"}),
        json!(balanced_invalid),
    ));
    assert!(linear_invalid["detail"].get("orchWorkers").is_none());

    for prefix in ["", "  "] {
        let multiline_truncated = enrich_item(&mcp(
            "aries_orch",
            "completed",
            json!({"action": "wait"}),
            json!(format!(
                "{prefix}{{\n{prefix}  \"completed\": [\n{prefix}    {{\"workerId\":\"w1\",\"phase\":\"failed\",\"isolation\":\"worktree\"}}\n{prefix}  ],\n{prefix}  \"pendingInbox\": [\n{prefix}    {{\"workerId\":\"w-inbox\",\"status\":\"error\"}}\n{prefix}  ],\n{prefix}  \"stillRunning\": [\n{prefix}    {{\"workerId\":\"w2\",\"label\":\"…"
            )),
        ));
        assert_eq!(
            multiline_truncated["detail"]["orchWorkers"],
            json!([
                {"workerId": "w1", "sourceAction": "wait", "hasOutcome": false},
                {"workerId": "w2", "sourceAction": "wait", "hasOutcome": false}
            ])
        );
    }

    let unclosed_reply_then_w2 = enrich_item(&sh(
        "completed",
        "aries worker wait w1 w2",
        json!(
            "[completed] Build (codex) · w1\n{\"example\":\"unfinished\n[failed] Test (claude) · w2\n"
        ),
    ));
    assert_eq!(
        unclosed_reply_then_w2["detail"]["orchWorkers"],
        json!([
            {"workerId": "w1", "label": "Build", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true},
            {"workerId": "w2", "label": "Test", "provider": "claude", "phase": "failed", "sourceAction": "wait", "hasOutcome": true}
        ])
    );

    let canceled_wait = enrich_item(&sh("canceled", "aries worker wait w1", Value::Null));
    assert_eq!(canceled_wait["detail"]["orchActions"], json!(["wait"]));
    assert!(canceled_wait["detail"].get("orchWorkers").is_none());

    let peer_empty_wait = enrich_item(&sh(
        "completed",
        "aries worker send peer-1 --json \"hi\" && aries worker wait --json",
        json!(format!(
            "{}\n{}\n",
            json!({"workerId":"peer-1","peer":true,"delivery":"dispatched"}),
            json!({"completed":[],"waitingOnHuman":[],"stillRunning":[],"timedOut":true})
        )),
    ));
    assert_eq!(
        peer_empty_wait["detail"]["orchActions"],
        json!(["send", "wait"])
    );
    assert!(peer_empty_wait["detail"].get("orchWorkers").is_none());
}
