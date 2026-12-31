use super::*;

fn timeline(dir: &tempfile::TempDir) -> Timeline {
    Timeline::load(dir.path().join("a.jsonl")).unwrap()
}

fn starts(page: &Value) -> Vec<(u64, u64)> {
    page["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["seqStart"].as_u64().unwrap(),
                entry["seqEnd"].as_u64().unwrap(),
            )
        })
        .collect()
}

#[test]
fn compaction_keeps_its_place_across_reloads_and_interruption() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = timeline(&dir);
    log.push(&json!({"type":"compaction","status":"loading","compactionId":"one"}));
    log.push(&json!({"type":"assistant_message","text":"continued"}));
    log.save().unwrap();
    let mut log = timeline(&dir);
    log.push(&json!({"type":"compaction","status":"completed","compactionId":"one"}));
    log.push(&json!({"type":"compaction","status":"loading","compactionId":"two"}));
    for item in log.unfinished("canceled") {
        log.push(&item);
    }
    log.save().unwrap();
    let log = timeline(&dir);
    let page = log.page("e", &json!({}));
    assert_eq!(starts(&page), [(1, 3), (2, 2), (4, 5)]);
    assert_eq!(page["entries"][0]["item"]["status"], "completed");
    assert_eq!(page["entries"][2]["item"]["status"], "canceled");
}

#[test]
fn a_reply_is_one_row_and_a_call_keeps_its_place() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"user_message","text":"go","messageId":"m1"}));
    rows.push(&json!({"type":"assistant_message","text":"Loo"}));
    rows.push(&json!({"type":"assistant_message","text":"king"}));
    rows.push(&json!({"type":"tool_call","callId":"c1","status":"running"}));
    rows.push(&json!({"type":"assistant_message","text":"Done"}));
    rows.push(&json!({"type":"tool_call","callId":"c1","status":"completed"}));
    let page = rows.page("a", &json!({}));
    assert_eq!(starts(&page), [(1, 1), (2, 3), (4, 6), (5, 5)]);
    assert_eq!(page["entries"][1]["item"]["text"], "Looking");
    assert_eq!(page["entries"][2]["item"]["status"], "completed");
    assert_eq!(page["endCursor"]["seq"], 6);
    assert_eq!(rows.sent("m1"), Some(1));
    assert_eq!(rows.last_reply(), Some("Done"));
}

#[test]
fn merged_text_rows_keep_their_latest_timestamp() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"assistant_message","text":"Hel","at":"2026-12-02T02:00:01Z"}));
    rows.push(&json!({"type":"assistant_message","text":"lo","at":"2026-12-02T02:00:25Z"}));
    let page = rows.page("a", &json!({}));
    assert_eq!(page["entries"][0]["item"]["text"], "Hello");
    assert_eq!(page["entries"][0]["item"]["at"], "2026-12-02T02:00:25Z");
}

#[test]
fn what_was_saved_is_what_loads_and_a_later_line_is_the_row() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"tool_call","callId":"c1","status":"running"}));
    rows.save().unwrap();
    rows.push(&json!({"type":"tool_call","callId":"c1","status":"completed"}));
    rows.push(&json!({"type":"assistant_message","text":"written"}));
    rows.save().unwrap();
    rows.push(&json!({"type":"assistant_message","text":" and lost"}));
    let mut loaded = timeline(&dir);
    let page = loaded.page("a", &json!({}));
    assert_eq!(starts(&page), [(1, 2), (3, 3)]);
    assert_eq!(page["entries"][0]["item"]["status"], "completed");
    assert_eq!(page["entries"][1]["item"]["text"], "written");
    assert_eq!(
        loaded.push(&json!({"type":"user_message","text":"next"})),
        4
    );
}

#[test]
fn pages_go_after_and_before_a_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    for index in 0..6 {
        rows.push(&json!({"type":"user_message","text":index.to_string()}));
    }
    let tail = rows.page("a", &json!({"limit":2}));
    assert_eq!(starts(&tail), [(5, 5), (6, 6)]);
    assert_eq!(
        (tail["hasOlder"].clone(), tail["reset"].clone()),
        (json!(true), json!(true))
    );
    let before = rows.page(
        "a",
        &json!({"limit":2,"direction":"before","cursor":tail["startCursor"]}),
    );
    assert_eq!(starts(&before), [(3, 3), (4, 4)]);
    assert_eq!(before["reset"], false);
    let after = rows.page(
        "a",
        &json!({"direction":"after","cursor":{"epoch":"a","seq":4}}),
    );
    assert_eq!(starts(&after), [(5, 5), (6, 6)]);
    let other = rows.page(
        "a",
        &json!({"direction":"after","cursor":{"epoch":"b","seq":4}}),
    );
    assert_eq!(other["reset"], true);
    let none = rows.page(
        "a",
        &json!({"direction":"after","cursor":{"epoch":"a","seq":6}}),
    );
    assert_eq!(
        (starts(&none), none["endCursor"]["seq"].clone()),
        (vec![], json!(6))
    );
}

#[test]
fn a_brief_page_cuts_long_outputs_and_says_what_is_before_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    let long = "长".repeat(5000);
    let call = |id: &str, output: Value| json!({"type":"tool_call","callId":id,"status":"completed","detail":{"type":"shell","output":output}});
    rows.push(&json!({"type":"user_message","text":"go","messageId":"m"}));
    rows.push(&json!({"type":"todo","items":[{"text":"a","completed":false}]}));
    rows.push(&call("long", json!(long)));
    rows.push(&call(
        "object",
        json!({"content":[{"data":"x".repeat(9000)}]}),
    ));
    rows.push(&call("short", json!("ok")));
    rows.push(&call("", json!(long)));
    let page = rows.page("a", &json!({"limit":4,"brief":true}));
    let detail = |at: usize| page["entries"][at]["item"]["detail"].clone();
    assert_eq!(detail(0)["outputCut"], 15000);
    assert_eq!(
        detail(0)["output"].as_str().unwrap().chars().count(),
        2 * OUTPUT_ENDS + 3
    );
    assert!(detail(1)["outputCut"].as_u64().unwrap() > 9000);
    assert_eq!(detail(2), json!({"type":"shell","output":"ok"}));
    assert_eq!(detail(3)["output"], json!(long));
    assert_eq!(page["earlier"]["user"]["messageId"], "m");
    assert_eq!(page["earlier"]["todo"]["items"][0]["text"], "a");
    assert_eq!(rows.call("long").unwrap()["detail"]["output"], json!(long));
    assert!(rows.call("none").is_none());
    // Who does not ask for it has everything.
    let page = rows.page("a", &json!({"limit":4}));
    assert_eq!(page["entries"][0]["item"]["detail"]["output"], json!(long));
    assert!(page["earlier"].is_null());
    // What is in the page is not said to be before it.
    let page = rows.page("a", &json!({"brief":true}));
    assert_eq!(page["earlier"], json!({}));
}

#[test]
fn a_todo_list_updates_in_place_within_its_turn_and_starts_anew_in_the_next() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"user_message","text":"first"}));
    rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"a","completed":false}]}));
    rows.push(&json!({"type":"assistant_message","text":"working"}));
    rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"a","completed":true}]}));
    rows.push(&json!({"type":"user_message","text":"second"}));
    rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"b","completed":false}]}));
    rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"b","completed":true}]}));
    let page = rows.page("a", &json!({}));
    assert_eq!(starts(&page), [(1, 1), (2, 4), (3, 3), (5, 5), (6, 7)]);
    assert_eq!(page["entries"][1]["item"]["items"][0]["completed"], true);
    assert_eq!(page["entries"][4]["item"]["items"][0]["text"], "b");
    assert_eq!(page["entries"][4]["item"]["items"][0]["completed"], true);
}

#[test]
fn consecutive_retry_rows_update_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"user_message","text":"go"}));
    rows.push(
        &json!({"type":"retry","attempt":1,"max":3,"error":"net","delayMs":3000,"source":"aries"}),
    );
    rows.push(&json!({"type":"retry","attempt":1,"max":3,"error":"net","delayMs":4000,"source":"aries","waitingForNetwork":true}));
    rows.push(&json!({"type":"assistant_message","text":"recovered"}));
    let page = rows.page("a", &json!({}));
    assert_eq!(starts(&page), [(1, 1), (2, 3), (4, 4)]);
    assert_eq!(page["entries"][1]["item"]["waitingForNetwork"], true);
}

#[test]
fn cut_persists_seq_floor_and_transient_save_error_preserves_unsaved() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cut.jsonl");
    let mut rows = Timeline::load(path.clone()).unwrap();
    rows.push(&json!({"type":"user_message","text":"first","messageId":"m1"}));
    rows.push(&json!({"type":"assistant_message","text":"reply 1"}));
    rows.push(&json!({"type":"user_message","text":"second","messageId":"m2"}));
    rows.push(&json!({"type":"assistant_message","text":"reply 2"}));
    rows.push(&json!({"type":"tool_call","callId":"c1","status":"completed"}));
    rows.save().unwrap();
    assert_eq!(rows.seq(), 5);

    assert!(rows.cut("m2").unwrap());
    assert_eq!(rows.seq(), 5);
    assert_eq!(rows.rows_len(), 2);

    let mut reloaded = Timeline::load(path.clone()).unwrap();
    assert_eq!(reloaded.seq(), 5);
    assert_eq!(reloaded.rows_len(), 2);
    assert_eq!(
        reloaded.push(&json!({"type":"user_message","text":"third","messageId":"m3"})),
        6
    );

    assert!(reloaded.cut("m1").unwrap());
    let empty_reloaded = Timeline::load(path).unwrap();
    assert!(empty_reloaded.is_empty());
    assert_eq!(empty_reloaded.seq(), 6);

    let blocked = dir.path().join("blocked.jsonl");
    let mut failing = Timeline::load(blocked.clone()).unwrap();
    failing.push(&json!({"type":"user_message","text":"keep me","messageId":"k1"}));
    fs::create_dir(&blocked).unwrap();
    assert!(failing.save().is_err());
    assert!(failing.has_unsaved());
    fs::remove_dir(&blocked).unwrap();
    failing.save().unwrap();
    assert!(!failing.has_unsaved());
    let recovered = Timeline::load(blocked).unwrap();
    assert_eq!(recovered.sent("k1"), Some(1));
}

#[test]
fn last_turn_reply_never_falls_back_to_prior_turn_when_latest_turn_is_empty() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"user_message","text":"turn 1","messageId":"m1"}));
    rows.push(&json!({"type":"assistant_message","text":"TURN_1_ANSWER"}));
    assert_eq!(rows.last_turn_reply().as_deref(), Some("TURN_1_ANSWER"));

    rows.push(&json!({"type":"user_message","text":"turn 2","messageId":"m2"}));
    rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"failed","detail":{"type":"shell","command":"false","exitCode":1,"output":"boom"}}));
    assert_eq!(rows.last_turn_reply(), None);
    assert_eq!(rows.turn_reply_for("m1").as_deref(), Some("TURN_1_ANSWER"));
    assert_eq!(rows.turn_reply_for("m2"), None);
}

#[test]
fn turn_reply_for_and_tool_summary_scope_strictly_to_target_message() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"user_message","text":"turn 1","messageId":"m1"}));
    rows.push(&json!({"type":"tool_call","callId":"c1","name":"Edit","status":"completed","detail":{"type":"edit","filePath":"src/old.rs"}}));
    rows.push(&json!({"type":"assistant_message","text":"old reply"}));
    rows.push(&json!({"type":"user_message","text":"turn 2","messageId":"m2"}));
    rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"completed","detail":{"type":"shell","command":"cargo test","exitCode":0}}));
    rows.push(&json!({"type":"tool_call","callId":"c3","name":"Edit","status":"completed","detail":{"type":"edit","filePath":"src/new.rs"}}));
    rows.push(&json!({"type":"tool_call","callId":"c4","name":"shell","status":"failed","detail":{"type":"shell","command":"cargo clippy","exitCode":101,"output":"warning denied"}}));
    rows.push(&json!({"type":"assistant_message","text":"new reply"}));

    assert_eq!(rows.turn_reply_for("m1").as_deref(), Some("old reply"));
    assert_eq!(rows.turn_reply_for("m2").as_deref(), Some("new reply"));

    let s1 = rows.turn_tool_summary(Some("m1"));
    assert_eq!(s1["totalCalls"], 1);
    assert_eq!(s1["failedCalls"], 0);
    assert_eq!(s1["editedFiles"], json!(["src/old.rs"]));

    let s2 = rows.turn_tool_summary(Some("m2"));
    assert_eq!(s2["totalCalls"], 3);
    assert_eq!(s2["failedCalls"], 1);
    assert_eq!(s2["editedFiles"], json!(["src/new.rs"]));
    assert_eq!(s2["commands"].as_array().unwrap().len(), 2);
    assert!(s2["lastError"].as_str().unwrap().contains("warning denied"));
}

#[test]
fn current_turn_activity_reports_running_tool_and_progress() {
    let dir = tempfile::tempdir().unwrap();
    let mut rows = timeline(&dir);
    rows.push(&json!({"type":"user_message","text":"work","messageId":"m1"}));
    rows.push(&json!({"type":"tool_call","callId":"c1","name":"shell","status":"completed","detail":{"type":"shell","command":"git status"}}));
    rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"running","detail":{"type":"shell","command":"cargo test --workspace"}}));

    let active = rows.current_turn_activity();
    assert_eq!(active["toolCallCount"], 2);
    assert_eq!(active["hasAssistantText"], false);
    assert_eq!(active["runningTool"]["name"], "shell");
    assert!(
        active["runningTool"]["target"]
            .as_str()
            .unwrap()
            .contains("cargo test")
    );

    rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"completed","detail":{"type":"shell","command":"cargo test --workspace","exitCode":0}}));
    rows.push(&json!({"type":"assistant_message","text":"all passed"}));
    let done = rows.current_turn_activity();
    assert!(done["runningTool"].is_null());
    assert_eq!(done["lastTool"]["name"], "shell");
    assert_eq!(done["hasAssistantText"], true);
}

#[test]
fn brief_attaches_compact_orch_workers_while_cutting_long_output() {
    let payload = serde_json::to_string(&json!({
        "completed": [{
            "workerId": "w-brief-1",
            "label": "Audit",
            "provider": "codex",
            "status": "idle",
            "phase": "completed",
            "lastReply": "x".repeat(3000)
        }]
    }))
    .unwrap();
    assert!(payload.len() > OUTPUT);

    let item = json!({
        "type": "tool_call",
        "callId": "call-brief-1",
        "name": "aries_orch.aries_orch",
        "status": "completed",
        "detail": {
            "type": "unknown",
            "input": {"action": "wait"},
            "output": {"content": [{"type": "text", "text": payload}]}
        }
    });
    let briefed = brief(&item);
    assert!(briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert!(
        briefed["detail"]["output"]
            .as_str()
            .unwrap()
            .contains("\n…\n")
    );
    assert_eq!(
        briefed["detail"]["orchWorkers"],
        json!([{
            "workerId": "w-brief-1",
            "label": "Audit",
            "provider": "codex",
            "status": "idle",
            "phase": "completed",
            "sourceAction": "wait",
            "hasOutcome": true
        }])
    );

    let err_item = json!({
        "type": "tool_call",
        "callId": "call-brief-err",
        "name": "aries_orch.aries_orch",
        "status": "completed",
        "detail": {
            "type": "unknown",
            "input": {"action": "wait"},
            "output": {
                "isError": true,
                "content": [{"type": "text", "text": "boom ".repeat(600)}]
            }
        }
    });
    let err_briefed = brief(&err_item);
    assert!(err_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert_eq!(err_briefed["detail"]["outputIsError"], json!(true));
    assert!(err_briefed["detail"].get("orchWorkers").is_none());

    let failed_item = json!({
        "type": "tool_call",
        "callId": "call-brief-failed",
        "name": "aries_orch.aries_orch",
        "status": "failed",
        "detail": {
            "type": "unknown",
            "input": {"action": "wait"},
            "output": {"content": [{"type": "text", "text": payload}]}
        }
    });
    let failed_briefed = brief(&failed_item);
    assert!(failed_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert!(failed_briefed["detail"].get("orchWorkers").is_none());

    let huge_item = crate::provider::tool(
        "call-brief-60k",
        "aries_orch.aries_orch",
        "completed",
        json!({
            "type": "unknown",
            "input": {"action": "wait"},
            "output": {
                "content": [{
                    "type": "text",
                    "text": serde_json::to_string(&json!({
                        "completed": [
                            {
                                "workerId": "w-60k-1",
                                "label": "Huge worker",
                                "provider": "codex",
                                "status": "idle",
                                "phase": "completed",
                                "lastReply": "z".repeat(crate::provider::diff::KEPT + 10_000)
                            },
                            {
                                "workerId": "w-60k-2",
                                "label": "Trailing worker",
                                "provider": "claude",
                                "status": "idle",
                                "phase": "completed",
                                "lastReply": "ok"
                            }
                        ]
                    })).unwrap()
                }]
            }
        }),
        None,
    );
    let huge_briefed = brief(&huge_item);
    assert!(huge_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert_eq!(
        huge_briefed["detail"]["orchWorkers"],
        json!([
            {
                "workerId": "w-60k-1",
                "label": "Huge worker",
                "provider": "codex",
                "status": "idle",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            },
            {
                "workerId": "w-60k-2",
                "label": "Trailing worker",
                "provider": "claude",
                "status": "idle",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            }
        ])
    );

    let plain = json!({
        "type": "tool_call",
        "callId": "call-brief-2",
        "name": "shell",
        "status": "completed",
        "detail": {
            "type": "shell",
            "command": "echo hi",
            "output": "y".repeat(3000)
        }
    });
    let plain_briefed = brief(&plain);
    assert!(plain_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert!(plain_briefed["detail"].get("orchWorkers").is_none());

    let peer_output = serde_json::to_string(&json!({
        "workerId": "conv-peer-1",
        "peer": true,
        "delivery": "dispatched",
        "pendingInbox": [{"workerId": "w-sibling", "summary": "p".repeat(2500)}]
    }))
    .unwrap();
    assert!(peer_output.len() > OUTPUT);
    let peer_item = json!({
        "type": "tool_call",
        "callId": "call-brief-peer",
        "name": "aries_orch.aries_orch",
        "status": "completed",
        "detail": {
            "type": "unknown",
            "input": {"action": "send", "workerId": "conv-peer-1"},
            "output": {"content": [{"type": "text", "text": peer_output}]}
        }
    });
    let peer_briefed = brief(&peer_item);
    assert!(peer_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert_eq!(peer_briefed["detail"]["peer"], json!(true));
    assert!(peer_briefed["detail"].get("orchWorkers").is_none());

    let cat_fixture = json!({
        "type": "tool_call",
        "callId": "call-cat-fixture",
        "name": "shell",
        "status": "completed",
        "detail": {
            "type": "shell",
            "command": "cat fixture.json",
            "output": serde_json::to_string(&json!({
                "isError": true,
                "peer": true,
                "body": "x".repeat(2500)
            })).unwrap()
        }
    });
    let cat_briefed = brief(&cat_fixture);
    assert!(cat_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert!(cat_briefed["detail"].get("outputIsError").is_none());
    assert!(cat_briefed["detail"].get("peer").is_none());
    assert!(cat_briefed["detail"].get("orchWorkers").is_none());

    let peer_json = serde_json::to_string_pretty(&json!({
        "workerId": "peer-1",
        "peer": true,
        "delivery": "dispatched"
    }))
    .unwrap();
    let peer_then_wait_2k = format!(
        "{peer_json}\n[completed] Build (codex) · w1\n{}\n",
        "build log line ".repeat(200)
    );
    assert!(peer_then_wait_2k.len() > OUTPUT);
    let peer_wait_item_2k = json!({
        "type": "tool_call",
        "callId": "call-peer-wait-2k",
        "name": "shell",
        "status": "completed",
        "detail": {
            "type": "shell",
            "command": "aries worker send peer-1 --json \"hi\" && aries worker wait w1",
            "output": peer_then_wait_2k
        }
    });
    let briefed_2k = brief(&peer_wait_item_2k);
    assert!(briefed_2k["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert_ne!(briefed_2k["detail"].get("peer"), Some(&json!(true)));
    assert_eq!(
        briefed_2k["detail"]["orchWorkers"],
        json!([{
            "workerId": "w1",
            "label": "Build",
            "provider": "codex",
            "phase": "completed",
            "sourceAction": "wait",
            "hasOutcome": true
        }])
    );

    let peer_then_wait_60k = format!(
        "{peer_json}\n[completed] Build (codex) · w1\n{}\n",
        "b".repeat(crate::provider::diff::KEPT + 10_000)
    );
    let peer_wait_tool_60k = crate::provider::tool(
        "call-peer-wait-60k",
        "shell",
        "completed",
        json!({
            "type": "shell",
            "command": "aries worker send peer-1 --json \"hi\" && aries worker wait w1",
            "output": peer_then_wait_60k
        }),
        None,
    );
    assert_ne!(peer_wait_tool_60k["detail"].get("peer"), Some(&json!(true)));
    let briefed_60k = brief(&peer_wait_tool_60k);
    assert!(briefed_60k["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert_ne!(briefed_60k["detail"].get("peer"), Some(&json!(true)));
    assert_eq!(
        briefed_60k["detail"]["orchWorkers"],
        json!([{
            "workerId": "w1",
            "label": "Build",
            "provider": "codex",
            "phase": "completed",
            "sourceAction": "wait",
            "hasOutcome": true
        }])
    );

    let single_peer_shell_output = serde_json::to_string_pretty(&json!({
        "workerId": "peer-1",
        "peer": true,
        "delivery": "dispatched",
        "pendingInbox": [{"summary": "p".repeat(2500)}]
    }))
    .unwrap();
    let single_peer_shell = json!({
        "type": "tool_call",
        "callId": "call-single-peer-shell",
        "name": "shell",
        "status": "completed",
        "detail": {
            "type": "shell",
            "command": "aries worker send peer-1 --json \"hi\"",
            "output": format!("{single_peer_shell_output}\n")
        }
    });
    let single_peer_briefed = brief(&single_peer_shell);
    assert_eq!(single_peer_briefed["detail"]["peer"], json!(true));
    assert!(single_peer_briefed["detail"].get("orchWorkers").is_none());

    let dir = tempfile::tempdir().unwrap();
    let mut log = timeline(&dir);
    log.push(&json!({
        "type": "tool_call",
        "callId": "legacy-short",
        "name": "aries_orch",
        "status": "completed",
        "detail": {
            "type": "unknown",
            "input": {"action": "delegate", "to": "codex"},
            "output": "{\"workerId\":\"w-leg-1\",\"isolation\":\"worktree\"}"
        }
    }));
    log.push(&json!({
        "type": "tool_call",
        "callId": "legacy-long",
        "name": "shell",
        "status": "completed",
        "detail": {
            "type": "shell",
            "command": "aries worker wait w-leg-2",
            "output": format!("[completed] Task (codex) · w-leg-2\n{}\n", "d".repeat(2500))
        }
    }));
    for req in [json!({"brief": true}), json!({"brief": false})] {
        let page = log.page("e", &req);
        let e0 = &page["entries"][0]["item"]["detail"];
        let e1 = &page["entries"][1]["item"]["detail"];
        assert_eq!(e0["orchActions"], json!(["delegate"]));
        assert_eq!(e0["orchWorkers"][0]["workerId"], json!("w-leg-1"));
        assert_eq!(e1["orchActions"], json!(["wait"]));
        assert_eq!(e1["orchWorkers"][0]["workerId"], json!("w-leg-2"));
        if req["brief"] == true {
            assert!(e1["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        } else {
            assert!(e1.get("outputCut").is_none());
        }
    }

    let running_wait = crate::provider::tool(
        "c-cancel-wait",
        "shell",
        "running",
        json!({"type": "shell", "command": "aries worker wait w-cancel"}),
        None,
    );
    assert_eq!(
        running_wait["detail"]["orchWorkers"][0]["workerId"],
        json!("w-cancel")
    );
    log.push(&running_wait);
    let canceled = log.unfinished("canceled");
    let canceled_wait = canceled
        .iter()
        .find(|i| i["callId"] == "c-cancel-wait")
        .unwrap();
    assert_eq!(canceled_wait["status"], "canceled");
    assert_eq!(canceled_wait["detail"]["orchActions"], json!(["wait"]));
    assert!(canceled_wait["detail"].get("orchWorkers").is_none());
    assert_eq!(canceled_wait["detail"]["orch"]["actions"], json!(["wait"]));
    assert_eq!(canceled_wait["detail"]["orch"]["docked"], json!(true));
    assert!(
        canceled_wait["detail"]["orch"]
            .get("workersCount")
            .is_none()
    );
}

#[test]
fn normalizes_legacy_jsonl_orch_brief_and_deliveries_on_load_and_brief() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy.jsonl");
    let long_status = serde_json::to_string(&json!({
        "workers": [
            {"workerId": "w1", "status": "running", "note": "x".repeat(3000)},
            {"workerId": "w2", "status": "idle"}
        ]
    }))
    .unwrap();
    let raw_lines = [
        json!({
            "s": 1,
            "e": 1,
            "i": {
                "type": "tool_call",
                "callId": "c-legacy-status",
                "name": "aries_orch",
                "status": "completed",
                "detail": {
                    "type": "unknown",
                    "input": {"action": "status"},
                    "orchActions": ["status"],
                    "output": long_status
                }
            }
        }),
        json!({
            "s": 2,
            "e": 2,
            "i": {
                "type": "user_message",
                "source": "orchestration",
                "text": "Worker result: Audit (codex, completed)"
            }
        }),
        json!({
            "s": 3,
            "e": 3,
            "i": {
                "type": "user_message",
                "source": "orchestration",
                "text": "Coalesced results from 2 workers\n- One (claude/claude-opus-4-6) · completed\n- Two (codex) · failed"
            }
        }),
        json!({
            "s": 4,
            "e": 4,
            "i": {
                "type": "user_message",
                "source": "orchestration",
                "text": "Policy denied.",
                "orchestration": {"kind": "execution_recovery", "reason": "policy_denied", "attempt": 1}
            }
        }),
    ]
    .iter()
    .map(|row| format!("{row}\n"))
    .collect::<String>();
    fs::write(&path, &raw_lines).unwrap();

    let loaded = Timeline::load(path.clone()).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), raw_lines);

    let page = loaded.page("e", &json!({"brief": true}));
    let status_detail = &page["entries"][0]["item"]["detail"];
    assert!(status_detail["outputCut"].as_u64().unwrap() > OUTPUT as u64);
    assert_eq!(status_detail["orch"]["actions"], json!(["status"]));
    assert_eq!(status_detail["orch"]["docked"], json!(false));
    assert_eq!(status_detail["orch"]["workersCount"], json!(2));
    assert_eq!(status_detail["orch"]["hasRunningWorker"], json!(true));

    assert_eq!(
        page["entries"][1]["item"]["orchestration"],
        json!({"workers": [{"workerId": "", "label": "Audit", "provider": "codex", "status": "completed"}]})
    );
    assert_eq!(
        page["entries"][2]["item"]["orchestration"],
        json!({
            "workers": [
                {"workerId": "", "label": "One", "provider": "claude", "model": "claude-opus-4-6", "status": "completed"},
                {"workerId": "", "label": "Two", "provider": "codex", "status": "failed"}
            ]
        })
    );
    assert_eq!(
        page["entries"][3]["item"]["orchestration"],
        json!({"kind": "execution_recovery", "reason": "policy_denied", "attempt": 1})
    );

    let read_back = Timeline::read_items(&path).unwrap();
    assert_eq!(read_back[0]["detail"]["orch"]["workersCount"], json!(2));
    assert_eq!(
        read_back[1]["orchestration"]["workers"][0]["label"],
        json!("Audit")
    );
}

#[test]
fn turn_key_helpers_and_subagent_row_detection_handle_orphans_injected_and_mid_turn_pages() {
    fn leading_key(log: &Timeline, seq: u64) -> Option<String> {
        log.leading_turn("ep1", seq).map(|turn| turn.key)
    }

    let dir = tempfile::tempdir().unwrap();
    let mut log = timeline(&dir);
    assert!(log.rows().is_empty());
    assert!(!log.has_subagent_rows());
    assert_eq!(log.current_turn_key("ep1"), None);
    assert_eq!(leading_key(&log, 1), None);

    let s1 = log.push(&json!({"type": "assistant_message", "text": "orphan intro"}));
    assert_eq!(log.rows().len(), 1);
    assert!(!log.has_subagent_rows());
    assert_eq!(log.current_turn_key("ep1").as_deref(), Some("head"));
    assert_eq!(leading_key(&log, s1).as_deref(), Some("head"));

    let s2 = log.push(&json!({"type": "user_message", "messageId": "m1", "text": "first"}));
    let s3 = log.push(&json!({
        "type": "tool_call",
        "callId": "c1",
        "name": "Subagent",
        "status": "completed",
        "detail": {"type": "sub_agent", "description": "Scan"}
    }));
    let s4 = log.push(&json!({
        "type": "user_message",
        "messageId": "del1",
        "source": "orchestration",
        "text": "Worker result: Audit (codex, completed)"
    }));
    let s5 = log.push(&json!({
        "type": "user_message",
        "messageId": "peer1",
        "source": "peer",
        "text": "peer note"
    }));
    let s6 = log.push(&json!({
        "type": "user_message",
        "messageId": "lim1",
        "source": "limit",
        "text": "limit resumed"
    }));
    let s7 = log.push(&json!({"type": "assistant_message", "text": "turn 1 done"}));
    assert!(log.has_subagent_rows());
    assert_eq!(log.current_turn_key("ep1").as_deref(), Some("u:m1"));
    assert_eq!(leading_key(&log, s2), None);
    assert_eq!(leading_key(&log, s3).as_deref(), Some("u:m1"));
    assert_eq!(leading_key(&log, s4).as_deref(), Some("u:m1"));
    assert_eq!(leading_key(&log, s5).as_deref(), Some("u:m1"));
    assert_eq!(leading_key(&log, s6).as_deref(), Some("u:m1"));
    assert_eq!(leading_key(&log, s7).as_deref(), Some("u:m1"));

    let s8 = log.push(&json!({"type": "user_message", "text": "no message id"}));
    let s9 = log.push(&json!({"type": "assistant_message", "text": "turn 2 done"}));
    let expected_t2 = format!("s:ep1:{s8}");
    assert_eq!(
        log.current_turn_key("ep1").as_deref(),
        Some(expected_t2.as_str())
    );
    assert_eq!(leading_key(&log, s8), None);
    assert_eq!(leading_key(&log, s9).as_deref(), Some(expected_t2.as_str()));
    assert_eq!(leading_key(&log, 999), None);
}

#[test]
fn leading_turn_counts_only_the_missing_part_back_to_the_human_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = timeline(&dir);
    let orphan = log.push(&json!({"type":"assistant_message","text":"orphan"}));
    assert!(log.leading_turn("ep", orphan).unwrap().prefix().is_none());
    log.push(&json!({"type":"error","message":"previous turn"}));
    let prompt =
        log.push(&json!({"type":"user_message","at":"2026-12-01T10:00:00Z","text":"review"}));
    let tool = log.push(&json!({"type":"tool_call","callId":"a","status":"completed","detail":{"type":"sub_agent"}}));
    for source in ["orchestration", "peer", "limit"] {
        log.push(&json!({"type":"user_message","source":source,"text":"update","at":"2026-12-01T10:00:15Z"}));
    }
    log.push(
        &json!({"type":"tool_call","callId":"b","status":"completed","detail":{"type":"shell","command":"ls"},"at":"2026-12-01T10:00:10Z"}),
    );
    let reply =
        log.push(&json!({"type":"assistant_message","text":"done","at":"2026-12-01T10:00:37Z"}));
    log.save().unwrap();
    let log = timeline(&dir);
    let turn = log.leading_turn("ep", reply).unwrap();
    assert_eq!(turn.key, format!("s:ep:{prompt}"));
    assert_eq!(
        turn.prefix().unwrap(),
        json!({
            "startedAt":"2026-12-01T10:00:00Z",
            "latestMs":chrono::DateTime::parse_from_rfc3339("2026-12-01T10:00:15Z").unwrap().timestamp_millis(),
            "steps":2,"dockedSteps":1,"blocked":false,"runningCallIds":[],"lastToolFailed":false
        })
    );
    assert_eq!(
        log.leading_turn("ep", tool).unwrap().prefix().unwrap()["steps"],
        0
    );
}

#[test]
fn leading_turn_distinguishes_interruptions_from_recoverable_failures() {
    let dir = tempfile::tempdir().unwrap();
    for (event, blocked) in [
        (json!({"type":"error","message":"stopped"}), true),
        (json!({"type":"tool_call","status":"canceled"}), true),
        (
            json!({"type":"tool_call","callId":"parallel","status":"running"}),
            true,
        ),
        (json!({"type":"tool_call","status":"failed"}), false),
        (
            json!({"type":"tool_call","status":"completed","error":"bad"}),
            false,
        ),
        (
            json!({"type":"tool_call","status":"completed","detail":{"outputIsError":true}}),
            false,
        ),
        (
            json!({"type":"tool_call","status":"completed","detail":{"orch":{"isError":true}}}),
            false,
        ),
    ] {
        let mut log = timeline(&dir);
        log.push(&json!({"type":"user_message","messageId":"p","text":"go"}));
        log.push(&event);
        let retry = log.push(&json!({"type":"tool_call","callId":"retry","status":"completed"}));
        let reply = log.push(&json!({"type":"assistant_message","text":"done"}));
        let before = log.leading_turn("ep", retry).unwrap().prefix().unwrap();
        assert_eq!(before["blocked"], blocked, "{event}");
        assert_eq!(
            before["runningCallIds"],
            if event["status"] == "running" {
                json!(["parallel"])
            } else {
                json!([])
            },
            "{event}"
        );
        assert_eq!(before["lastToolFailed"], !blocked, "{event}");
        let after = log.leading_turn("ep", reply).unwrap().prefix().unwrap();
        assert_eq!(after["blocked"], blocked, "{event}");
        assert_eq!(after["lastToolFailed"], false, "{event}");
    }
}

#[test]
fn normalizes_legacy_jsonl_edit_and_write_diffs_on_read_without_rewriting_disk() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy-diffs.jsonl");
    let raw_lines = [
        json!({
            "s": 1,
            "e": 1,
            "i": {
                "type": "tool_call",
                "callId": "legacy-edit-raw",
                "name": "Edit",
                "status": "completed",
                "detail": {
                    "type": "edit",
                    "filePath": "/w/a.rs",
                    "oldString": "one\ntwo\n",
                    "newString": "one\nTWO\nthree\n"
                }
            }
        }),
        json!({
            "s": 2,
            "e": 2,
            "i": {
                "type": "tool_call",
                "callId": "legacy-edit-uncounted",
                "name": "Edit",
                "status": "completed",
                "detail": {
                    "type": "edit",
                    "filePath": "/w/b.rs",
                    "unifiedDiff": "@@ -1,2 +1,2 @@\n keep\n-old\n+new\n"
                }
            }
        }),
        json!({
            "s": 3,
            "e": 3,
            "i": {
                "type": "tool_call",
                "callId": "legacy-write-raw",
                "name": "Write",
                "status": "completed",
                "detail": {
                    "type": "write",
                    "filePath": "/w/c.rs",
                    "content": "alpha\nbeta\ngamma\n"
                }
            }
        }),
        json!({
            "s": 4,
            "e": 4,
            "i": {
                "type": "tool_call",
                "callId": "legacy-write-diff",
                "name": "Write",
                "status": "completed",
                "detail": {
                    "type": "write",
                    "filePath": "/w/d.rs",
                    "unifiedDiff": "@@ -1,1 +1,2 @@\n-old\n+new1\n+new2\n"
                }
            }
        }),
    ]
    .iter()
    .map(|row| format!("{row}\n"))
    .collect::<String>();
    fs::write(&path, &raw_lines).unwrap();

    let loaded = Timeline::load(path.clone()).unwrap();
    assert!(!loaded.has_unsaved());
    assert_eq!(fs::read_to_string(&path).unwrap(), raw_lines);

    for is_brief in [true, false] {
        let page = loaded.page("ep", &json!({"brief": is_brief}));
        let entries = page["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 4);

        let e0 = &entries[0]["item"]["detail"];
        assert_eq!(e0["addedLines"], 2);
        assert_eq!(e0["removedLines"], 1);
        assert!(e0.get("oldString").is_none());
        assert!(e0.get("newString").is_none());
        assert!(
            e0["unifiedDiff"]
                .as_str()
                .unwrap()
                .contains("-two\n+TWO\n+three\n")
        );

        let e1 = &entries[1]["item"]["detail"];
        assert_eq!(e1["addedLines"], 1);
        assert_eq!(e1["removedLines"], 1);

        let e2 = &entries[2]["item"]["detail"];
        assert_eq!(e2["addedLines"], 3);
        assert_eq!(e2["removedLines"], 0);

        let e3 = &entries[3]["item"]["detail"];
        assert_eq!(e3["addedLines"], 2);
        assert_eq!(e3["removedLines"], 1);
    }

    let called = loaded.call("legacy-edit-raw").unwrap();
    assert_eq!(called["detail"]["addedLines"], 2);
    assert_eq!(called["detail"]["removedLines"], 1);
    assert!(called["detail"].get("oldString").is_none());

    let read_back = Timeline::read_items(&path).unwrap();
    assert_eq!(read_back.len(), 4);
    assert_eq!(read_back[0]["detail"]["addedLines"], 2);
    assert_eq!(read_back[0]["detail"]["removedLines"], 1);
    assert!(read_back[0]["detail"].get("oldString").is_none());
    assert_eq!(read_back[1]["detail"]["addedLines"], 1);
    assert_eq!(read_back[1]["detail"]["removedLines"], 1);
    assert_eq!(read_back[2]["detail"]["addedLines"], 3);
    assert_eq!(read_back[2]["detail"]["removedLines"], 0);
    assert_eq!(read_back[3]["detail"]["addedLines"], 2);
    assert_eq!(read_back[3]["detail"]["removedLines"], 1);
    assert_eq!(fs::read_to_string(&path).unwrap(), raw_lines);

    let briefed_edit = brief(&json!({
        "type": "tool_call",
        "callId": "raw-brief",
        "name": "Edit",
        "status": "completed",
        "detail": {
            "type": "edit",
            "filePath": "/w/z.rs",
            "oldString": "a\n",
            "newString": "b\nc\n"
        }
    }));
    assert_eq!(briefed_edit["detail"]["addedLines"], 2);
    assert_eq!(briefed_edit["detail"]["removedLines"], 1);
    assert!(briefed_edit["detail"].get("oldString").is_none());
    assert!(
        briefed_edit["detail"]["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-a\n+b\n+c\n")
    );
}
