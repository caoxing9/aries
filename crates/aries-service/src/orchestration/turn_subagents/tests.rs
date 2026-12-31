use crate::{
    orchestration::{
        AgentIndex, DockCrownMode, LiveSubagentsProjection, SubagentDockPhase, TurnSubagent,
        TurnSubagentKind, TurnSubagentOrigin, TurnSubagentStatus, TurnSubagentsGroup,
        TurnSubagentsSnapshot, filter_snapshot_for_seq_range, has_turn_subagents_signal,
        project_turn_subagents,
    },
    state::State,
    timeline::{Row, Timeline},
};
use serde_json::{Value, json};

fn row(seq: u64, item: Value) -> Row {
    Row {
        start: seq,
        end: seq,
        item,
    }
}

fn user_msg(seq: u64, id: &str, text: &str, at: Option<&str>) -> Row {
    let mut item = json!({
        "type": "user_message",
        "messageId": id,
        "text": text,
    });
    if let Some(ts) = at {
        item["at"] = json!(ts);
    }
    row(seq, item)
}

fn assistant_msg(seq: u64, text: &str, at: Option<&str>) -> Row {
    let mut item = json!({
        "type": "assistant_message",
        "text": text,
    });
    if let Some(ts) = at {
        item["at"] = json!(ts);
    }
    row(seq, item)
}

fn tool_row(
    seq: u64,
    call_id: &str,
    name: &str,
    detail_type: &str,
    status: &str,
    mut detail: Value,
) -> Row {
    detail["type"] = json!(detail_type);
    row(
        seq,
        json!({
            "type": "tool_call",
            "callId": call_id,
            "name": name,
            "status": status,
            "detail": detail,
        }),
    )
}

fn mk_agent(id: &str, provider: &str, overrides: Value) -> Value {
    let mut base = json!({
        "id": id,
        "provider": provider,
        "title": id,
        "cwd": "/repo",
        "workspaceId": "ws-1",
        "status": "idle",
        "createdAt": "2026-12-28T08:00:00.000Z",
        "updatedAt": "2026-12-28T08:00:00.000Z",
        "pendingPermissions": [],
    });
    if let (Some(dst), Some(src)) = (base.as_object_mut(), overrides.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    base
}

fn mk_sub(id: &str, title: &str, overrides: Value) -> Value {
    let mut base = json!({
        "id": id,
        "parentAgentId": "p1",
        "title": title,
        "subtitle": "",
        "status": "completed",
    });
    if let (Some(dst), Some(src)) = (base.as_object_mut(), overrides.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    base
}

fn project(state: &State, parent_id: &str, rows: &[Row]) -> TurnSubagentsSnapshot {
    let index = AgentIndex::build(state);
    project_turn_subagents(state, parent_id, "e1", 1, rows, &index)
}

#[test]
fn merges_mixed_sync_wait_truncated_cli_async_delivery_and_native_subagent() {
    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    state.agents.insert(
        "w1".into(),
        mk_agent(
            "w1",
            "parker",
            json!({
                "parentAgentId": "p1",
                "model": "google/gemini-4-neon",
                "createdAt": "2026-12-28T08:01:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "gemini-ssot-r1"}
            }),
        ),
    );
    state.agents.insert(
        "w2".into(),
        mk_agent(
            "w2",
            "codex",
            json!({
                "parentAgentId": "p1",
                "model": "codex:gpt-6.3-astra",
                "createdAt": "2026-12-28T08:02:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "codex-ssot-r1"}
            }),
        ),
    );
    state.agents.insert(
        "w3".into(),
        mk_agent(
            "w3",
            "parker",
            json!({
                "parentAgentId": "p1",
                "model": "gemini-4-neon",
                "createdAt": "2026-12-28T08:05:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "gemini-ssot-verify"}
            }),
        ),
    );
    state.agents.insert(
        "w4".into(),
        mk_agent(
            "w4",
            "codex",
            json!({
                "parentAgentId": "p1",
                "model": "gpt-6.3-astra",
                "createdAt": "2026-12-28T08:06:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "codex-ergic-ssot-verify"}
            }),
        ),
    );
    state.subagents.insert(
        "p1".into(),
        vec![mk_sub(
            "call-sub-1",
            "Ergic SSOT Reviewer",
            json!({"subtitle": "research", "status": "completed"}),
        )],
    );

    let rows = vec![
        user_msg(
            1,
            "u1",
            "Run 2 rounds x 3 reviewers",
            Some("2026-12-28T08:00:00.000Z"),
        ),
        tool_row(
            2,
            "c-w1",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "input": {"action": "wait", "workerIds": ["w1", "w2"]},
                "orch": {
                    "actions": ["wait"],
                    "primaryAction": "wait",
                    "docked": true,
                    "isEvidence": true,
                    "isSettle": false,
                    "isError": false,
                    "peer": false,
                    "workersCount": 2
                },
                "orchActions": ["wait"],
                "orchWorkers": [
                    {"workerId": "w1", "label": "gemini-ssot-r1", "provider": "parker", "phase": "completed", "hasOutcome": true, "sourceAction": "wait"},
                    {"workerId": "w2", "label": "codex-ssot-r1", "provider": "codex", "phase": "failed", "error": "rate limit", "hasOutcome": true, "sourceAction": "wait"}
                ]
            }),
        ),
        tool_row(
            3,
            "c-w2",
            "Bash",
            "shell",
            "completed",
            json!({
                "command": "aries worker wait w3",
                "orch": {
                    "actions": ["wait"],
                    "primaryAction": "wait",
                    "docked": true,
                    "isEvidence": true,
                    "isSettle": false,
                    "isError": false,
                    "peer": false,
                    "workerId": "w3",
                    "provider": "parker",
                    "label": "gemini-ssot-verify",
                    "workersCount": 1
                },
                "orchActions": ["wait"],
                "orchWorkers": [
                    {"workerId": "w3", "label": "gemini-ssot-verify", "provider": "parker", "phase": "completed", "hasOutcome": true, "sourceAction": "wait"}
                ],
                "output": "{\"completed\":[{\"workerId\":\"w3\",...\n…\n...truncated",
                "outputCut": 9000
            }),
        ),
        tool_row(
            4,
            "call-sub-1",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"subAgentType": "research", "description": "Ergic SSOT Reviewer"}),
        ),
        row(
            5,
            json!({
                "type": "user_message",
                "messageId": "u-del-4",
                "source": "orchestration",
                "text": "Worker result: codex-ergic-ssot-verify (codex, completed)",
                "orchestration": {
                    "workers": [{
                        "workerId": "w4",
                        "label": "codex-ergic-ssot-verify",
                        "provider": "codex",
                        "role": "reviewer",
                        "status": "completed"
                    }]
                }
            }),
        ),
        assistant_msg(
            6,
            "All 2 rounds x 3 reviewers approved.",
            Some("2026-12-28T08:15:00.000Z"),
        ),
    ];

    let snap = project(&state, "p1", &rows);
    assert_eq!(snap.live.phase, SubagentDockPhase::Settled);
    assert_eq!(snap.live.crown_mode, DockCrownMode::Settled);
    assert!(!snap.live.suppress_last_turn_settled);
    let group = snap.turns.get("u:u1").expect("u:u1 group");
    assert_eq!(group.start_seq, 1);
    assert_eq!(group.end_seq, 6);
    assert!(!group.has_running_tool);
    let keys: Vec<&str> = group.entries.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(keys, vec!["w:w1", "w:w2", "w:w3", "w:w4", "n:call-sub-1"]);
    let seqs: Vec<Option<u32>> = group.entries.iter().map(|e| e.seq).collect();
    assert_eq!(seqs, vec![Some(1), Some(2), Some(3), Some(4), Some(5)]);

    let w1 = &group.entries[0];
    assert_eq!(w1.model.as_deref(), Some("gemini-4-neon"));
    assert_eq!(w1.origin, TurnSubagentOrigin::Review);
    assert_eq!(w1.role.as_deref(), Some("Review"));

    let w2 = &group.entries[1];
    assert_eq!(w2.status, TurnSubagentStatus::Failed);
    assert_eq!(w2.detail.as_deref(), Some("rate limit"));
    assert_eq!(w2.model.as_deref(), Some("gpt-6.3-astra"));

    let n1 = &group.entries[4];
    assert_eq!(n1.kind, TurnSubagentKind::Native);
    assert_eq!(n1.origin, TurnSubagentOrigin::Native);
    assert_eq!(n1.role.as_deref(), Some("Native"));
    assert_eq!(n1.detail.as_deref(), Some("research"));
    assert!(n1.clickable);
}

#[test]
fn projects_crown_mode_and_phase_across_all_lifecycle_states_and_detached_native() {
    let mut state = State::default();
    state.agents.insert(
        "p1".into(),
        mk_agent(
            "p1",
            "antigravity",
            json!({"status": "idle", "lastUserMessageAt": "2026-12-28T08:00:00.000Z"}),
        ),
    );
    let hidden = project(&state, "p1", &[]);
    assert_eq!(hidden.live.phase, SubagentDockPhase::Hidden);
    assert_eq!(hidden.live.crown_mode, DockCrownMode::Hidden);
    assert_eq!(hidden.live.wave_key, "p1:empty:idle");

    state.agents.insert(
        "w-single".into(),
        mk_agent(
            "w-single",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "running",
                "updatedAt": "2026-12-28T08:01:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "Codex Review"}
            }),
        ),
    );
    let single = project(&state, "p1", &[]);
    assert_eq!(single.live.crown_mode, DockCrownMode::Single);
    assert_eq!(single.live.phase, SubagentDockPhase::Active);

    state.agents.get_mut("p1").unwrap()["waitingOnWorkers"] = json!(2);
    state.agents.insert(
        "w-wait".into(),
        mk_agent(
            "w-wait",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "running",
                "pendingPermissions": [{"id": "perm-1", "title": "Run shell", "kind": "shell"}],
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "Audit"}
            }),
        ),
    );
    let wait_plan = project(&state, "p1", &[]);
    assert_eq!(wait_plan.live.crown_mode, DockCrownMode::Group);
    assert_eq!(wait_plan.live.waiting_count, 1);
    assert_eq!(
        wait_plan.live.waiting_child_key.as_deref(),
        Some("w:w-wait")
    );

    let mut fanout_state = State::default();
    fanout_state.agents.insert(
        "p1".into(),
        mk_agent(
            "p1",
            "antigravity",
            json!({"status": "idle", "lastUserMessageAt": "2026-12-28T08:00:00.000Z"}),
        ),
    );
    for n in 1..=6 {
        let id = format!("f{n}");
        fanout_state.agents.insert(
            id.clone(),
            mk_agent(
                &id,
                "codex",
                json!({
                    "parentAgentId": "p1",
                    "status": if n <= 2 { "idle" } else { "running" },
                    "createdAt": format!("2026-12-28T08:01:0{n}.000Z"),
                    "updatedAt": format!("2026-12-28T08:01:0{n}.000Z"),
                    "lineage": {
                        "parentAgentId": "p1",
                        "role": "worker",
                        "visibility": "supervised",
                        "wakeGroupId": "scan",
                        "label": format!("Scan {n}")
                    }
                }),
            ),
        );
    }
    fanout_state.agents.insert(
        "old-1".into(),
        mk_agent(
            "old-1",
            "claude",
            json!({
                "parentAgentId": "p1",
                "status": "idle",
                "createdAt": "2026-12-28T07:00:00.000Z",
                "updatedAt": "2026-12-28T07:00:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Old"}
            }),
        ),
    );
    let fanout = project(&fanout_state, "p1", &[]);
    assert_eq!(fanout.live.crown_mode, DockCrownMode::Fanout);
    assert_eq!(fanout.live.total_active_count, 6);
    assert_eq!(fanout.live.completed_count, 1);
    assert_eq!(fanout.live.completed_keys, vec!["w:old-1"]);

    let mut detached_state = State::default();
    detached_state.agents.insert(
        "p1".into(),
        mk_agent("p1", "antigravity", json!({"status": "idle"})),
    );
    detached_state.subagents.insert(
        "p1".into(),
        vec![
            mk_sub(
                "call-s1",
                "Scan A",
                json!({"subtitle": "research", "status": "completed"}),
            ),
            mk_sub(
                "call-s2",
                "Scan B",
                json!({"subtitle": "research", "status": "running"}),
            ),
        ],
    );
    let detached_rows = vec![
        user_msg(1, "u1", "scan both", Some("2026-12-28T08:00:00.000Z")),
        tool_row(
            2,
            "call-s1",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"subAgentType": "research", "description": "Scan A"}),
        ),
        tool_row(
            3,
            "call-s2",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"subAgentType": "research", "description": "Scan B"}),
        ),
        assistant_msg(4, "Launched both.", Some("2026-12-28T08:00:05.000Z")),
    ];
    let live_plan = project(&detached_state, "p1", &detached_rows);
    assert_eq!(live_plan.live.phase, SubagentDockPhase::Active);
    assert!(live_plan.live.suppress_last_turn_settled);
    let active_ids: Vec<Option<&str>> = live_plan
        .live
        .active
        .iter()
        .map(|c| c.child_id.as_deref())
        .collect();
    assert_eq!(active_ids, vec![Some("call-s2"), Some("call-s1")]);

    detached_state.subagents.get_mut("p1").unwrap()[1]["status"] = json!("completed");
    detached_state.agents.get_mut("p1").unwrap()["status"] = json!("running");
    let synth = project(&detached_state, "p1", &detached_rows);
    assert_eq!(synth.live.phase, SubagentDockPhase::Synthesizing);
    assert!(synth.live.suppress_last_turn_settled);
    assert_eq!(synth.live.done_in_active_count, 2);

    detached_state.agents.get_mut("p1").unwrap()["status"] = json!("idle");
    let settled = project(&detached_state, "p1", &detached_rows);
    assert_eq!(settled.live.phase, SubagentDockPhase::Settled);
    assert!(!settled.live.suppress_last_turn_settled);
    let entries = &settled.turns["u:u1"].entries;
    assert_eq!(
        entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
        vec!["n:call-s1", "n:call-s2"]
    );
}

#[test]
fn excludes_overlapping_turn_active_and_fallback_wave_children_from_earlier_turns() {
    let mut state = State::default();
    state.agents.insert(
        "p1".into(),
        mk_agent(
            "p1",
            "antigravity",
            json!({"status": "running", "lastUserMessageAt": "2026-12-28T08:10:00.000Z"}),
        ),
    );
    state.agents.insert(
        "w-run".into(),
        mk_agent(
            "w-run",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "running",
                "updatedAt": "2026-12-28T08:10:05.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Long Build", "wakeGroupId": "g1"}
            }),
        ),
    );
    state.agents.insert(
        "w-done".into(),
        mk_agent(
            "w-done",
            "claude",
            json!({
                "parentAgentId": "p1",
                "status": "idle",
                "updatedAt": "2026-12-28T08:10:02.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Fast Lint", "wakeGroupId": "g1", "outcome": "completed"}
            }),
        ),
    );
    state.agents.insert(
        "w-old".into(),
        mk_agent(
            "w-old",
            "claude",
            json!({
                "parentAgentId": "p1",
                "status": "idle",
                "updatedAt": "2026-12-28T08:02:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Old Lint", "wakeGroupId": "g1", "outcome": "completed"}
            }),
        ),
    );
    state.subagents.insert(
        "p1".into(),
        vec![
            mk_sub("sub-run", "Background Scan", json!({"status": "running"})),
            mk_sub("sub-done", "Done Scan", json!({"status": "completed"})),
        ],
    );

    let rows = vec![
        user_msg(1, "uA", "Turn A", Some("2026-12-28T08:00:00.000Z")),
        tool_row(
            2,
            "c-d1",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["delegate"], "primaryAction": "delegate", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "w-run", "provider": "codex", "label": "Long Build", "workersCount": 1},
                "orchActions": ["delegate"],
                "orchWorkers": [{"workerId": "w-run", "provider": "codex", "label": "Long Build", "sourceAction": "delegate", "hasOutcome": false}]
            }),
        ),
        tool_row(
            3,
            "c-d2",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["delegate"], "primaryAction": "delegate", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "w-done", "provider": "claude", "label": "Fast Lint", "workersCount": 1},
                "orchActions": ["delegate"],
                "orchWorkers": [{"workerId": "w-done", "provider": "claude", "label": "Fast Lint", "sourceAction": "delegate", "hasOutcome": false}]
            }),
        ),
        tool_row(
            4,
            "sub-run",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"description": "Background Scan"}),
        ),
        tool_row(
            5,
            "sub-done",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"description": "Done Scan"}),
        ),
        assistant_msg(6, "Launched", Some("2026-12-28T08:00:05.000Z")),
        user_msg(7, "uB", "Turn B check", Some("2026-12-28T08:10:00.000Z")),
        tool_row(
            8,
            "c-sB",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["send"], "primaryAction": "send", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "w-run", "workersCount": 1},
                "orchActions": ["send"],
                "orchWorkers": [{"workerId": "w-run", "sourceAction": "send", "hasOutcome": false}]
            }),
        ),
        tool_row(
            9,
            "sub-run-b",
            "agent",
            "sub_agent",
            "completed",
            json!({"description": "Background Scan", "subagentIds": ["sub-run"]}),
        ),
    ];

    let snap = project(&state, "p1", &rows);
    let turn_a_keys: Vec<&str> = snap.turns["u:uA"]
        .entries
        .iter()
        .map(|e| e.key.as_str())
        .collect();
    assert!(!turn_a_keys.contains(&"w:w-run"));
    assert!(!turn_a_keys.contains(&"n:sub-run"));
    assert!(turn_a_keys.contains(&"n:sub-done"));

    let snap_fallback = project(&state, "p1", &rows[..7]);
    let live_keys: Vec<&str> = snap_fallback
        .live
        .active
        .iter()
        .map(|e| e.key.as_str())
        .collect();
    assert!(live_keys.contains(&"w:w-done"));
    assert!(!live_keys.contains(&"w:w-old"));
    let turn_a_fallback: Vec<&str> = snap_fallback.turns["u:uA"]
        .entries
        .iter()
        .map(|e| e.key.as_str())
        .collect();
    assert_eq!(turn_a_fallback, vec!["n:sub-done"]);
}

#[test]
fn isolates_multi_turn_worker_reuse_and_ignores_peer_sends() {
    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    state.agents.insert(
        "w1".into(),
        mk_agent(
            "w1",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "error",
                "lastFailure": {"reason": "tool_failed", "detail": "Turn B crash", "retryable": false},
                "lineage": {
                    "parentAgentId": "p1",
                    "role": "worker",
                    "visibility": "supervised",
                    "label": "Fixer",
                    "outcome": "failed",
                    "diffStat": {"additions": 99, "deletions": 44, "files": ["turn-b.ts"]}
                }
            }),
        ),
    );
    let rows = vec![
        user_msg(1, "uA", "Turn A", Some("2026-12-28T08:00:00.000Z")),
        tool_row(
            2,
            "c-peer",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "input": {"action": "send", "workerId": "peer-99", "prompt": "hi"},
                "orch": {"actions": ["send"], "primaryAction": "send", "docked": false, "isEvidence": false, "isSettle": false, "isError": false, "peer": true},
                "orchActions": ["send"],
                "peer": true
            }),
        ),
        tool_row(
            3,
            "c-A",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["wait"], "primaryAction": "wait", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "w1", "provider": "codex", "label": "Fixer", "workersCount": 1},
                "orchActions": ["wait"],
                "orchWorkers": [{"workerId": "w1", "label": "Fixer", "provider": "codex", "phase": "completed", "hasOutcome": true, "sourceAction": "wait"}]
            }),
        ),
        assistant_msg(4, "A done", Some("2026-12-28T08:01:00.000Z")),
        user_msg(5, "uB", "Turn B", Some("2026-12-28T08:05:00.000Z")),
        tool_row(
            6,
            "c-B",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["send"], "primaryAction": "send", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "w1", "workersCount": 1},
                "orchActions": ["send"],
                "orchWorkers": [{"workerId": "w1", "sourceAction": "send", "hasOutcome": false}]
            }),
        ),
        assistant_msg(7, "B done", Some("2026-12-28T08:06:00.000Z")),
        user_msg(8, "uC", "Turn C", Some("2026-12-28T08:10:00.000Z")),
        assistant_msg(9, "C done", Some("2026-12-28T08:11:00.000Z")),
    ];

    let snap = project(&state, "p1", &rows);
    let turn_a = &snap.turns["u:uA"].entries;
    assert_eq!(turn_a.len(), 1);
    assert_eq!(turn_a[0].key, "w:w1");
    assert_eq!(turn_a[0].status, TurnSubagentStatus::Completed);
    assert_eq!(turn_a[0].additions, None);
    assert_eq!(turn_a[0].deletions, None);
    assert_eq!(turn_a[0].detail, None);

    let turn_b = &snap.turns["u:uB"].entries;
    assert_eq!(turn_b.len(), 1);
    assert_eq!(turn_b[0].status, TurnSubagentStatus::Failed);
    assert_eq!(turn_b[0].additions, Some(99));
    assert_eq!(turn_b[0].deletions, Some(44));
    assert_eq!(turn_b[0].detail.as_deref(), Some("Turn B crash"));
    assert!(!snap.turns.contains_key("u:uC"));
}

#[test]
fn resolves_swarm_codex_explicit_ids_and_bijective_legacy_empty_id_deliveries() {
    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "codex", json!({})));
    state.subagents.insert(
        "p1".into(),
        vec![
            mk_sub(
                "call-sw:fix-1",
                "@fix-1",
                json!({"subtitle": "swarm · Fix parser", "swarm": true}),
            ),
            mk_sub(
                "swarm:cid-2",
                "@fix-2",
                json!({"subtitle": "swarm · Fix router", "swarm": true}),
            ),
            mk_sub(
                "swarm:cid-3",
                "@verifier",
                json!({"subtitle": "swarm · Verify", "swarm": true}),
            ),
            mk_sub("thread-1", "Audit auth", json!({"status": "completed"})),
            mk_sub("thread-other", "Audit auth", json!({"status": "completed"})),
        ],
    );
    let rows = vec![
        user_msg(1, "u1", "run", None),
        tool_row(
            2,
            "call-sw",
            "Swarm",
            "sub_agent",
            "completed",
            json!({"subAgentType": "swarm", "description": "@fix-1, @fix-2 — Repair tests"}),
        ),
        tool_row(
            3,
            "call-sw-in",
            "Swarm",
            "sub_agent",
            "completed",
            json!({"subAgentType": "swarm", "description": "Add swarm worker", "input": {"action": "add", "name": "verifier"}}),
        ),
        tool_row(
            4,
            "c-spawn",
            "agent",
            "sub_agent",
            "completed",
            json!({"description": "Audit auth", "subagentIds": ["thread-1"]}),
        ),
        tool_row(
            5,
            "c-wait",
            "agent",
            "sub_agent",
            "completed",
            json!({"description": "Wait auth", "subagentIds": ["thread-1"]}),
        ),
        tool_row(
            6,
            "c-part",
            "agent",
            "sub_agent",
            "completed",
            json!({"description": "Batch", "subagentIds": ["thread-1", "thread-missing"]}),
        ),
        tool_row(
            7,
            "c-part-2",
            "agent",
            "sub_agent",
            "completed",
            json!({"description": "Batch", "subagentIds": ["thread-missing"]}),
        ),
    ];
    let snap = project(&state, "p1", &rows);
    let entries = &snap.turns["u:u1"].entries;
    assert_eq!(
        entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
        vec![
            "n:call-sw:fix-1",
            "n:swarm:cid-2",
            "n:swarm:cid-3",
            "n:thread-1",
            "u:n:0:thread-missing"
        ]
    );
    assert_eq!(entries[0].origin, TurnSubagentOrigin::Swarm);
    assert_eq!(entries[0].role.as_deref(), Some("Swarm"));
    assert_eq!(entries[0].detail.as_deref(), Some("Fix parser"));
    assert!(!entries[4].clickable);
    assert_eq!(entries[4].child_id, None);

    let mut legacy_state = State::default();
    legacy_state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    legacy_state.agents.insert(
        "w-surviving".into(),
        mk_agent(
            "w-surviving",
            "codex",
            json!({
                "parentAgentId": "p1",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "Review"}
            }),
        ),
    );
    let coalesced_rows = vec![
        user_msg(1, "u1", "run", None),
        row(
            2,
            json!({
                "type": "user_message",
                "messageId": "u-coal",
                "source": "orchestration",
                "text": "Coalesced results from 2 workers\n- Review (codex) · failed\n- Review (codex) · completed",
                "orchestration": {
                    "workers": [
                        {"workerId": "", "label": "Review", "provider": "codex", "status": "failed"},
                        {"workerId": "", "label": "Review", "provider": "codex", "status": "completed"}
                    ]
                }
            }),
        ),
    ];
    let coal = project(&legacy_state, "p1", &coalesced_rows);
    let coal_entries = &coal.turns["u:u1"].entries;
    assert_eq!(
        coal_entries.iter().map(|e| e.status).collect::<Vec<_>>(),
        vec![TurnSubagentStatus::Failed, TurnSubagentStatus::Completed]
    );
    assert_eq!(
        coal_entries
            .iter()
            .map(|e| e.key.as_str())
            .collect::<Vec<_>>(),
        vec!["u:w:0:0", "u:w:0:1"]
    );

    let unique_rows = vec![
        user_msg(1, "u1", "run", None),
        row(
            2,
            json!({
                "type": "user_message",
                "source": "orchestration",
                "text": "Worker result: Review (codex, completed)"
            }),
        ),
    ];
    let unique = project(&legacy_state, "p1", &unique_rows);
    assert_eq!(unique.turns["u:u1"].entries.len(), 1);
    assert_eq!(unique.turns["u:u1"].entries[0].key, "w:w-surviving");
    assert!(unique.turns["u:u1"].entries[0].clickable);
}

#[test]
fn handles_errors_quiet_tools_send_read_buckets_sorting_wave_key_and_waiting_on_subworkers() {
    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    let rows = vec![
        user_msg(1, "u1", "go", None),
        row(
            2,
            json!({
                "type": "user_message",
                "source": "orchestration",
                "text": "Policy denied command.",
                "orchestration": {"kind": "execution_recovery", "reason": "policy_denied", "attempt": 1}
            }),
        ),
        tool_row(
            3,
            "c-err",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["wait"], "primaryAction": "wait", "docked": false, "isEvidence": false, "isSettle": false, "isError": true, "peer": false},
                "outputIsError": true
            }),
        ),
        tool_row(
            4,
            "c-sub-list",
            "Bash",
            "shell",
            "completed",
            json!({
                "command": "aries subagent list",
                "orch": {"actions": ["subagents_list"], "primaryAction": "subagents_list", "docked": false, "isEvidence": false, "isSettle": false, "isError": false, "peer": false}
            }),
        ),
        tool_row(
            5,
            "c-sr",
            "Bash",
            "shell",
            "completed",
            json!({
                "command": "aries worker send peer-1 \"hi\" && aries worker read w-arch",
                "orch": {"actions": ["send", "read"], "primaryAction": "send", "docked": false, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workersCount": 2},
                "orchActions": ["send", "read"],
                "orchWorkers": [
                    {"workerId": "peer-1", "sourceAction": "send", "hasOutcome": false},
                    {"workerId": "w-arch", "provider": "codex", "status": "completed", "sourceAction": "read", "hasOutcome": true}
                ]
            }),
        ),
    ];
    let snap = project(&state, "p1", &rows);
    let entries = &snap.turns["u:u1"].entries;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].key, "w:w-arch");
    assert_eq!(entries[0].status, TurnSubagentStatus::Completed);
    assert!(!entries[0].clickable);
    assert_eq!(entries[0].child_id, None);

    let mut sort_state = State::default();
    sort_state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    sort_state.agents.insert(
        "wA".into(),
        mk_agent(
            "wA",
            "codex",
            json!({
                "parentAgentId": "p1",
                "createdAt": "2026-12-28T08:01:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "A"}
            }),
        ),
    );
    sort_state.agents.insert(
        "wC".into(),
        mk_agent(
            "wC",
            "codex",
            json!({
                "parentAgentId": "p1",
                "createdAt": "2026-12-28T08:02:00.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "C"}
            }),
        ),
    );
    let mixed = vec![
        user_msg(1, "u-mix", "mix", None),
        tool_row(
            2,
            "c-1",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["wait"], "primaryAction": "wait", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "wC", "workersCount": 1},
                "orchWorkers": [{"workerId": "wC", "label": "C", "provider": "codex", "phase": "completed", "hasOutcome": true}]
            }),
        ),
        tool_row(
            3,
            "c-2",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"description": "Unresolved B"}),
        ),
        tool_row(
            4,
            "c-3",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["wait"], "primaryAction": "wait", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "wA", "workersCount": 1},
                "orchWorkers": [{"workerId": "wA", "label": "A", "provider": "codex", "phase": "completed", "hasOutcome": true}]
            }),
        ),
    ];
    let sorted = project(&sort_state, "p1", &mixed);
    assert_eq!(
        sorted.turns["u:u-mix"]
            .entries
            .iter()
            .map(|e| e.key.as_str())
            .collect::<Vec<_>>(),
        vec!["w:wA", "w:wC", "u:n:0:c-2"]
    );

    let mut run_state = State::default();
    run_state.agents.insert(
        "p1".into(),
        mk_agent("p1", "antigravity", json!({"status": "running"})),
    );
    let tail_turn = vec![
        user_msg(10, "u-tail", "tail", None),
        tool_row(
            11,
            "c-t",
            "Subagent",
            "sub_agent",
            "running",
            json!({"description": "Scan"}),
        ),
        assistant_msg(12, "Part 1", None),
    ];
    let mut prepended = vec![
        user_msg(1, "u-old", "old", None),
        assistant_msg(2, "old", None),
    ];
    prepended.extend(tail_turn.iter().map(|r| row(r.start, r.item.clone())));
    assert_eq!(
        project(&run_state, "p1", &tail_turn).live.wave_key,
        project(&run_state, "p1", &prepended).live.wave_key
    );

    let orphan_snap = project(
        &state,
        "p1",
        &[tool_row(
            1,
            "c-0",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"description": "Orphan"}),
        )],
    );
    assert!(orphan_snap.turns.contains_key("head"));
    assert_eq!(orphan_snap.turns["head"].entries[0].key, "u:n:0:c-0");

    let mut subworker_wait_state = State::default();
    subworker_wait_state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    subworker_wait_state.agents.insert(
        "w-mid".into(),
        mk_agent(
            "w-mid",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "idle",
                "pendingPermissions": [],
                "execution": {"phase": "waiting"},
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Coordinator"}
            }),
        ),
    );
    let mid_snap = project(&subworker_wait_state, "p1", &[]);
    assert_eq!(mid_snap.live.running_count, 1);
    assert_eq!(mid_snap.live.waiting_count, 0);
    assert_eq!(mid_snap.live.waiting_child_key, None);
    assert_eq!(mid_snap.live.phase, SubagentDockPhase::Active);
}

#[test]
fn pr_622_deleted_subagents_preserve_non_clickable_historical_audit_rows() {
    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    state.subagents.insert(
        "p1".into(),
        vec![
            mk_sub(
                "call-sub-1",
                "Audit auth",
                json!({"subtitle": "research", "status": "completed"}),
            ),
            mk_sub(
                "call-sw:fix-1",
                "@fix-1",
                json!({"subtitle": "swarm · Fix 1", "swarm": true}),
            ),
            mk_sub(
                "call-sw:fix-2",
                "@fix-2",
                json!({"subtitle": "swarm · Fix 2", "swarm": true}),
            ),
        ],
    );
    let rows = vec![
        user_msg(1, "u1", "audit and fix", None),
        tool_row(
            2,
            "call-sub-1",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"subAgentType": "research", "description": "Audit auth", "subagentIds": ["call-sub-1"]}),
        ),
        tool_row(
            3,
            "call-sw",
            "Swarm",
            "sub_agent",
            "completed",
            json!({"subAgentType": "swarm", "description": "@fix-1, @fix-2 — Fix bugs", "subagentIds": ["call-sw:fix-1", "call-sw:fix-2"]}),
        ),
    ];

    let before = project(&state, "p1", &rows);
    assert_eq!(before.live.completed_count, 3);
    assert!(before.turns["u:u1"].entries.iter().all(|e| e.clickable));

    state
        .subagents
        .get_mut("p1")
        .unwrap()
        .retain(|s| s["id"] == "call-sw:fix-2");
    state.dismissed_subagents.insert(
        "p1".into(),
        vec!["call-sub-1".into(), "call-sw:fix-1".into()],
    );

    let after = project(&state, "p1", &rows);
    assert_eq!(after.live.phase, SubagentDockPhase::Settled);
    assert_eq!(after.live.completed_keys, vec!["n:call-sw:fix-2"]);
    let entries = &after.turns["u:u1"].entries;
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].key, "n:call-sw:fix-2");
    assert_eq!(entries[0].seq, Some(1));
    assert!(entries[0].clickable);

    assert_eq!(entries[1].key, "u:n:0:call-sub-1");
    assert_eq!(entries[1].child_id, None);
    assert_eq!(entries[1].seq, None);
    assert!(!entries[1].clickable);
    assert_eq!(entries[1].origin, TurnSubagentOrigin::Native);
    assert_eq!(entries[1].role.as_deref(), Some("Native"));
    assert_eq!(entries[1].title, "Audit auth");
    assert_eq!(entries[1].status, TurnSubagentStatus::Completed);
    assert_eq!(entries[1].provider, "antigravity");

    assert_eq!(entries[2].key, "u:n:0:call-sw:fix-1");
    assert_eq!(entries[2].child_id, None);
    assert!(!entries[2].clickable);
    assert_eq!(entries[2].origin, TurnSubagentOrigin::Swarm);
    assert_eq!(entries[2].role.as_deref(), Some("Swarm"));
    assert!(entries[1].first_seen_order < entries[2].first_seen_order);

    state.subagents.remove("p1");
    state
        .dismissed_subagents
        .get_mut("p1")
        .unwrap()
        .push("call-sw:fix-2".into());
    assert!(has_turn_subagents_signal(&state, "p1", &rows));
    let all_deleted = project(&state, "p1", &rows);
    assert_eq!(all_deleted.live.phase, SubagentDockPhase::Hidden);
    assert_eq!(all_deleted.turns["u:u1"].entries.len(), 3);
    assert!(
        all_deleted.turns["u:u1"]
            .entries
            .iter()
            .all(|e| !e.clickable && e.child_id.is_none())
    );
}

#[test]
fn origin_turn_key_matches_live_wave_and_isolates_prior_turns() {
    let mut state = State::default();
    state.agents.insert(
        "p1".into(),
        mk_agent(
            "p1",
            "antigravity",
            json!({"status": "running", "lastUserMessageAt": "2026-12-28T08:10:00.000Z"}),
        ),
    );
    state.agents.insert(
        "w-t1".into(),
        mk_agent(
            "w-t1",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "idle",
                "updatedAt": "2026-12-28T08:10:01.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Old", "originTurnKey": "u:t1"}
            }),
        ),
    );
    state.agents.insert(
        "w-t2".into(),
        mk_agent(
            "w-t2",
            "codex",
            json!({
                "parentAgentId": "p1",
                "status": "idle",
                "agentRoleName": "前端开发",
                "updatedAt": "2026-12-28T08:10:02.000Z",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "label": "Fresh", "originTurnKey": "u:t2"}
            }),
        ),
    );
    state.subagents.insert(
        "p1".into(),
        vec![mk_sub(
            "sub-t2",
            "Native T2",
            json!({"status": "completed", "originTurnKey": "u:t2"}),
        )],
    );
    let rows = vec![
        user_msg(1, "t1", "Turn 1", Some("2026-12-28T08:00:00.000Z")),
        assistant_msg(2, "Done 1", None),
        user_msg(3, "t2", "Turn 2", Some("2026-12-28T08:10:00.000Z")),
    ];

    let snap = project(&state, "p1", &rows);
    assert_eq!(snap.live.phase, SubagentDockPhase::Synthesizing);
    assert!(snap.live.suppress_last_turn_settled);
    assert_eq!(snap.live.done_in_active_count, 2);
    let active_keys: Vec<&str> = snap.live.active.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(active_keys, vec!["w:w-t2", "n:sub-t2"]);
    assert_eq!(
        snap.live.active[0].agent_role_name.as_deref(),
        Some("前端开发")
    );
    assert!(snap.live.active[1].agent_role_name.is_none());
    assert_eq!(snap.live.completed_keys, vec!["w:w-t1"]);
}

#[test]
fn mid_turn_paginated_tail_preserves_full_turn_group_via_leading_turn_key_and_filter() {
    let dir = tempfile::tempdir().unwrap();
    let mut tl = Timeline::load(dir.path().join("p1.jsonl")).unwrap();
    tl.push(&json!({"type": "user_message", "messageId": "t1", "text": "Turn 1"}));
    tl.push(&json!({
        "type": "tool_call",
        "callId": "sub-1",
        "name": "Subagent",
        "status": "completed",
        "detail": {"type": "sub_agent", "description": "Early scan", "subagentIds": ["sub-1"]}
    }));
    tl.push(&json!({"type": "assistant_message", "text": "Turn 1 reply"}));
    tl.push(&json!({"type": "user_message", "messageId": "t2", "text": "Turn 2"}));
    tl.push(&json!({
        "type": "tool_call",
        "callId": "sub-2",
        "name": "Subagent",
        "status": "completed",
        "detail": {"type": "sub_agent", "description": "Mid-turn scan", "subagentIds": ["sub-2"]}
    }));
    for n in 0..4 {
        tl.push(&json!({
            "type": "tool_call",
            "callId": format!("read-{n}"),
            "name": "Read",
            "status": "completed",
            "detail": {"type": "read", "filePath": format!("f{n}.rs")}
        }));
    }
    tl.push(&json!({"type": "assistant_message", "text": "Turn 2 reply"}));
    tl.push(&json!({"type": "user_message", "messageId": "t3", "text": "Turn 3"}));
    tl.push(&json!({
        "type": "tool_call",
        "callId": "sub-3",
        "name": "Subagent",
        "status": "completed",
        "detail": {"type": "sub_agent", "description": "Latest scan", "subagentIds": ["sub-3"]}
    }));
    tl.push(&json!({"type": "assistant_message", "text": "Turn 3 reply"}));

    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "antigravity", json!({})));
    state.subagents.insert(
        "p1".into(),
        vec![
            mk_sub("sub-1", "Early scan", json!({})),
            mk_sub("sub-2", "Mid-turn scan", json!({})),
            mk_sub("sub-3", "Latest scan", json!({})),
        ],
    );

    let full = project(&state, "p1", tl.rows());
    assert_eq!(full.turns.len(), 3);
    let page_start = tl.rows()[7].start;
    let page_end = tl.rows().last().unwrap().end;
    assert_eq!(
        tl.leading_turn("e1", page_start)
            .map(|turn| turn.key)
            .as_deref(),
        Some("u:t2")
    );

    let filtered = filter_snapshot_for_seq_range(&full, page_start, page_end);
    assert_eq!(filtered.live, full.live);
    assert!(!filtered.turns.contains_key("u:t1"));
    assert_eq!(filtered.turns["u:t2"].entries[0].key, "n:sub-2");
    assert_eq!(filtered.turns["u:t3"].entries[0].key, "n:sub-3");
}

#[test]
fn verifies_wire_json_contract_origins_roles_detail_orch_worker_id_and_fast_signal() {
    let mut state = State::default();
    state
        .agents
        .insert("p1".into(), mk_agent("p1", "codex", json!({})));
    let plain_rows = vec![
        user_msg(1, "u1", "hello", None),
        assistant_msg(2, "hi", None),
    ];
    assert!(!has_turn_subagents_signal(&state, "p1", &plain_rows));

    for (id, prov, role) in [
        ("w-side", "claude", "side"),
        ("w-cmp", "claude", "compare"),
        ("w-same", "codex", "worker"),
        ("w-other", "claude", "worker"),
    ] {
        state.agents.insert(
            id.into(),
            mk_agent(
                id,
                prov,
                json!({
                    "parentAgentId": "p1",
                    "lineage": {"parentAgentId": "p1", "role": role, "visibility": "supervised", "label": id}
                }),
            ),
        );
    }
    state.agents.get_mut("w-same").unwrap()["agentRoleName"] = json!("前端开发");
    assert!(has_turn_subagents_signal(&state, "p1", &plain_rows));

    let rows = vec![
        user_msg(1, "u1", "go", None),
        tool_row(
            2,
            "c-brief-only",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {
                    "actions": ["delegate"],
                    "primaryAction": "delegate",
                    "docked": true,
                    "isEvidence": true,
                    "isSettle": false,
                    "isError": false,
                    "peer": false,
                    "workerId": "w-side",
                    "provider": "claude",
                    "label": "w-side",
                    "role": "side"
                }
            }),
        ),
        tool_row(
            3,
            "c-canceled",
            "Bash",
            "shell",
            "canceled",
            json!({
                "orch": {
                    "actions": ["wait"],
                    "primaryAction": "wait",
                    "docked": true,
                    "isEvidence": true,
                    "isSettle": false,
                    "isError": false,
                    "peer": false,
                    "workerId": "w-other"
                }
            }),
        ),
        tool_row(
            4,
            "c-rest",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["wait"], "primaryAction": "wait", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workersCount": 3},
                "orchWorkers": [
                    {"workerId": "w-cmp", "phase": "completed", "hasOutcome": true},
                    {"workerId": "w-same", "phase": "completed", "hasOutcome": true},
                    {"workerId": "w-other", "phase": "interrupted", "error": "policy denied", "hasOutcome": true}
                ]
            }),
        ),
    ];

    let snap = project(&state, "p1", &rows);
    let live: &LiveSubagentsProjection = &snap.live;
    assert_eq!(live.phase, SubagentDockPhase::Settled);
    let group: &TurnSubagentsGroup = &snap.turns["u:u1"];
    let entries: &[TurnSubagent] = &group.entries;
    assert_eq!(entries.len(), 4);
    let by_key = |k: &str| entries.iter().find(|e| e.key == k).unwrap();
    assert_eq!(by_key("w:w-side").origin, TurnSubagentOrigin::Side);
    assert_eq!(by_key("w:w-side").role.as_deref(), Some("Side chat"));
    assert_eq!(by_key("w:w-cmp").origin, TurnSubagentOrigin::Compare);
    assert_eq!(by_key("w:w-cmp").role.as_deref(), Some("Compare"));
    assert_eq!(by_key("w:w-same").origin, TurnSubagentOrigin::Standalone);
    assert_eq!(by_key("w:w-same").role.as_deref(), Some("Task"));
    assert_eq!(
        serde_json::to_value(by_key("w:w-same")).unwrap()["agentRoleName"],
        "前端开发"
    );
    assert!(
        serde_json::to_value(by_key("w:w-other"))
            .unwrap()
            .get("agentRoleName")
            .is_none()
    );
    assert_eq!(by_key("w:w-other").origin, TurnSubagentOrigin::Worker);
    assert_eq!(by_key("w:w-other").status, TurnSubagentStatus::Interrupted);
    assert_eq!(by_key("w:w-other").detail.as_deref(), Some("policy denied"));

    let wire = serde_json::to_value(&snap).unwrap();
    assert_eq!(wire["parentAgentId"], "p1");
    assert_eq!(wire["epoch"], "e1");
    assert_eq!(wire["revision"], 1);
    assert_eq!(wire["live"]["phase"], "settled");
    assert_eq!(wire["live"]["crownMode"], "settled");
    assert!(wire["live"].get("waitingChildKey").is_none());
    let group_wire = &wire["turns"]["u:u1"];
    assert_eq!(group_wire["turnKey"], "u:u1");
    assert_eq!(group_wire["startSeq"], 1);
    assert_eq!(group_wire["endSeq"], 4);
    assert_eq!(group_wire["hasRunningTool"], false);
    assert!(group_wire["entries"][0].get("additions").is_none());
    assert!(group_wire["entries"][0].get("deletions").is_none());
}

#[test]
fn handles_archived_workers_codex_tier4_tier5_and_notifying_worker_index_waiting() {
    let mut state = State::default();
    state.agents.insert(
        "p1".into(),
        mk_agent("p1", "codex", json!({"status": "idle"})),
    );
    state.agents.insert(
        "w-archived".into(),
        mk_agent(
            "w-archived",
            "claude",
            json!({
                "parentAgentId": "p1",
                "archivedAt": "2026-12-28T09:00:00.000Z",
                "agentRoleName": "历史审查员",
                "lineage": {"parentAgentId": "p1", "role": "reviewer", "visibility": "supervised", "label": "Old Review"}
            }),
        ),
    );
    state.agents.insert(
        "w-notify".into(),
        mk_agent(
            "w-notify",
            "claude",
            json!({
                "parentAgentId": "p1",
                "status": "running",
                "lineage": {"parentAgentId": "p1", "role": "worker", "visibility": "supervised", "notifyParent": true, "label": "Live Notify"}
            }),
        ),
    );
    let long_line = "x".repeat(80);
    let full_prompt = format!("{long_line}EXTRA_CHARS\nsecond line");
    state.subagents.insert(
        "p1".into(),
        vec![
            mk_sub("codex-t4", &long_line, json!({"status": "completed"})),
            mk_sub(
                "exact-t5",
                "Exact Title Match",
                json!({"status": "completed"}),
            ),
            mk_sub(
                "dismissed-by-cid",
                "Dismissed By Cid",
                json!({"status": "completed", "conversationId": "cid-gone"}),
            ),
        ],
    );
    state
        .dismissed_subagents
        .insert("p1".into(), vec!["cid-gone".into()]);

    let rows = vec![
        user_msg(1, "u1", "old turn", None),
        tool_row(
            2,
            "c-arch-tool",
            "aries_orch",
            "unknown",
            "completed",
            json!({
                "orch": {"actions": ["delegate"], "primaryAction": "delegate", "docked": true, "isEvidence": true, "isSettle": false, "isError": false, "peer": false, "workerId": "w-archived", "provider": "claude", "label": "Old Review", "workersCount": 1},
                "orchWorkers": [{"workerId": "w-archived", "label": "Old Review", "provider": "claude", "sourceAction": "delegate", "hasOutcome": false}]
            }),
        ),
        row(
            3,
            json!({
                "type": "user_message",
                "source": "orchestration",
                "text": "Worker result: Old Review (claude, completed)"
            }),
        ),
        tool_row(
            4,
            "c-codex-t4",
            "agent",
            "sub_agent",
            "completed",
            json!({"description": full_prompt}),
        ),
        tool_row(
            5,
            "c-exact-t5",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"description": "Exact Title Match"}),
        ),
        tool_row(
            6,
            "c-gone-cid",
            "Subagent",
            "sub_agent",
            "completed",
            json!({"description": "Dismissed By Cid", "subagentIds": ["dismissed-by-cid"]}),
        ),
        user_msg(7, "u2", "follow-up turn", None),
    ];

    let snap = project(&state, "p1", &rows);
    assert!(snap.live.waiting_on_workers);
    assert_eq!(snap.live.phase, SubagentDockPhase::Active);
    assert_eq!(snap.live.crown_mode, DockCrownMode::Group);
    assert_eq!(
        snap.live
            .active
            .iter()
            .map(|e| e.key.as_str())
            .collect::<Vec<_>>(),
        vec!["w:w-notify"]
    );
    assert_eq!(snap.live.completed_keys, vec!["n:exact-t5", "n:codex-t4"]);

    let entries = &snap.turns["u:u1"].entries;
    assert_eq!(
        entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
        vec![
            "n:codex-t4",
            "n:exact-t5",
            "w:w-archived",
            "u:n:0:dismissed-by-cid"
        ]
    );
    assert!(entries[0].clickable);
    assert!(entries[1].clickable);
    assert!(!entries[2].clickable);
    assert_eq!(entries[2].child_id, None);
    assert_eq!(entries[2].status, TurnSubagentStatus::Completed);
    assert_eq!(entries[2].role.as_deref(), Some("Review"));
    assert_eq!(entries[2].agent_role_name.as_deref(), Some("历史审查员"));
    assert!(!entries[3].clickable);
    assert_eq!(entries[3].child_id, None);

    let archived = state.agents.get_mut("w-archived").unwrap();
    archived["parentAgentId"] = json!("another-parent");
    archived["lineage"]["parentAgentId"] = json!("another-parent");
    let unrelated = project(&state, "p1", &rows);
    assert!(unrelated.turns["u:u1"].entries[2].agent_role_name.is_none());
}
