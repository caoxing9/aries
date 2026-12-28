use super::*;

fn note(agent: &str, kind: Kind) -> Note {
    Note {
        kind,
        agent: agent.into(),
        title: "t".into(),
        project: "p".into(),
        detail: String::new(),
        permission: None,
        schedule: None,
        worker: false,
        until: None,
    }
}

fn pusher() -> (Pusher, mpsc::UnboundedReceiver<Value>) {
    let mut p = Pusher::new(std::env::temp_dir().join("aries-push-none"));
    p.file = ServiceFile {
        id: "mac1".into(),
        devices: vec![aries_push::Wants {
            token: "t".into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    // No file there: nothing to read again over this.
    p.read_at = None;
    let (tx, rx) = mpsc::unbounded_channel();
    p.tx = Some(tx);
    (p, rx)
}

#[test]
fn an_approval_goes_at_once_and_a_turn_s_end_after_a_moment() {
    let (mut p, mut rx) = pusher();
    p.note(note("a", Kind::Permission));
    assert_eq!(rx.try_recv().unwrap()["category"], "PERMISSION");
    p.note(note("a", Kind::Finished));
    p.tick();
    assert!(rx.try_recv().is_err(), "not yet");
    p.waiting[0].0 = Instant::now();
    p.tick();
    assert_eq!(rx.try_recv().unwrap()["category"], "FINISHED");
}

#[test]
fn a_follow_up_makes_a_turn_s_end_no_news() {
    let (mut p, mut rx) = pusher();
    p.note(note("a", Kind::Finished));
    p.began("a");
    for (at, _) in &mut p.waiting {
        *at = Instant::now();
    }
    p.tick();
    assert!(rx.try_recv().is_err());
}

#[test]
fn turns_done_together_are_one_push() {
    let (mut p, mut rx) = pusher();
    p.note(note("a", Kind::Finished));
    p.note(note("b", Kind::Failed));
    for (at, _) in &mut p.waiting {
        *at = Instant::now();
    }
    p.tick();
    let push = rx.try_recv().unwrap();
    assert_eq!(push["thread"], "finished");
    assert!(rx.try_recv().is_err());
}

#[test]
fn nothing_for_a_device_that_turned_it_off_nor_with_nobody_to_tell() {
    let (mut p, mut rx) = pusher();
    p.file.devices[0].events.finished = false;
    p.note(note("a", Kind::Finished));
    p.waiting[0].0 = Instant::now();
    p.tick();
    assert!(rx.try_recv().is_err());
    p.file.devices.clear();
    p.note(note("a", Kind::Permission));
    assert!(rx.try_recv().is_err());
}

#[test]
fn a_subtask_s_finished_turn_is_pushed_only_to_a_device_that_turned_it_on() {
    let (mut p, mut rx) = pusher();
    let done = || Note {
        worker: true,
        ..note("w", Kind::Finished)
    };
    p.note(done());
    p.waiting[0].0 = Instant::now();
    p.tick();
    assert!(rx.try_recv().is_err(), "off by default");
    // What it fails with is told all the same.
    p.note(Note {
        worker: true,
        ..note("w", Kind::Failed)
    });
    p.waiting[0].0 = Instant::now();
    p.tick();
    assert!(rx.try_recv().is_ok());
    p.file.devices[0].events.workers = true;
    p.note(done());
    p.waiting[0].0 = Instant::now();
    p.tick();
    assert_eq!(rx.try_recv().unwrap()["category"], "FINISHED");
}

#[test]
fn an_automation_s_run_is_news_only_when_it_failed() {
    let scheduled = json!({ "labels": { "aries.schedule-id": "s1" }, "parentAgentId": null });
    assert!(quiet(&scheduled, Kind::Finished));
    assert!(!quiet(&scheduled, Kind::Failed));
    assert!(!quiet(&scheduled, Kind::Permission));
    assert!(!quiet(&scheduled, Kind::Question));
    // Supervised notifying workers stay quiet on completion/individual failure,
    // but ALWAYS notify on permissions/questions so they never silently hang.
    let notifying_worker = json!({
        "parentAgentId": "p",
        "lineage": { "parentAgentId": "p", "visibility": "supervised", "notifyParent": true }
    });
    assert!(quiet(&notifying_worker, Kind::Finished));
    assert!(quiet(&notifying_worker, Kind::Failed));
    assert!(!quiet(&notifying_worker, Kind::Permission));
    assert!(!quiet(&notifying_worker, Kind::Question));
    // Non-notifying workers (Review / "pause for my review") notify once for user inspection.
    let review_worker = json!({
        "parentAgentId": "p",
        "lineage": { "parentAgentId": "p", "visibility": "supervised", "notifyParent": false }
    });
    assert!(!quiet(&review_worker, Kind::Finished));
    assert!(!quiet(&review_worker, Kind::Failed));
    assert!(!quiet(&review_worker, Kind::Permission));
    assert!(!quiet(&json!({ "parentAgentId": null }), Kind::Finished));
}

#[test]
fn note_now_sends_immediately_and_clears_pending_delayed_note() {
    let (mut p, mut rx) = pusher();
    p.note(note("a", Kind::Finished));
    assert!(rx.try_recv().is_err());
    p.note_now(note("a", Kind::Failed));
    assert_eq!(rx.try_recv().unwrap()["category"], "ATTENTION");
    assert!(p.waiting.is_empty());
}

#[test]
fn live_activity_surfaces_waiting_workers_and_keeps_parent_steady_while_cohort_runs() {
    let mut state = crate::state::State::default();
    // Idle parent waiting on an active notifying worker should stay steadily Stage::Running.
    state.agents.insert(
        "parent".into(),
        agent("idle", json!({ "title": "Main task" })),
    );
    state.agents.insert(
        "w-run".into(),
        agent(
            "running",
            json!({
                "parentAgentId": "parent",
                "title": "Running worker",
                "lineage": { "parentAgentId": "parent", "visibility": "supervised", "notifyParent": true }
            }),
        ),
    );
    // Supervised worker asking for approval must surface cleanly on the Live Activity!
    state.agents.insert(
        "w-ask".into(),
        agent(
            "running",
            json!({
                "parentAgentId": "parent",
                "title": "Blocked worker",
                "lineage": { "parentAgentId": "parent", "visibility": "supervised", "notifyParent": true, "label": "Run tests" },
                "pendingPermissions": [{ "id": "p-w1", "kind": "tool", "detail": { "command": "cargo test" } }]
            }),
        ),
    );
    // Non-notifying worker finished unread should surface for user review.
    state.agents.insert(
        "w-rev".into(),
        agent(
            "idle",
            json!({
                "parentAgentId": "parent",
                "title": "Review",
                "requiresAttention": true,
                "attentionReason": "finished",
                "lineage": { "parentAgentId": "parent", "visibility": "supervised", "notifyParent": false, "label": "Code review" }
            }),
        ),
    );
    // Tripped circuit breaker parent surfaces as Stage::Failed, NOT Stage::Running.
    state.agents.insert(
        "broken".into(),
        agent(
            "idle",
            json!({
                "title": "Tripped parent",
                "requiresAttention": true,
                "attentionReason": "error",
                "consecutiveWorkerFailures": 3
            }),
        ),
    );
    state
        .inbox
        .insert("broken".into(), vec![json!({ "workerId": "w-x" })]);

    let s = summary(&state, NOW);
    assert_eq!(
        s.rows
            .iter()
            .map(|r| (r.agent.as_str(), r.stage))
            .collect::<Vec<_>>(),
        [
            ("w-ask", Stage::Permission),
            ("parent", Stage::Running),
            ("broken", Stage::Failed),
            ("w-rev", Stage::Done),
        ]
    );
    assert_eq!(s.rows[0].title, "Run tests");
    assert_eq!(s.rows[0].detail, "cargo test");
    assert_eq!(s.rows[0].permission.as_deref(), Some("p-w1"));
}

#[test]
fn a_notification_names_the_project_as_it_is_now_named() {
    let mut state = crate::state::State::default();
    state.projects.insert(
        "p".into(),
        json!({ "projectId": "p", "projectDisplayName": "aries", "projectRootPath": "/x/aries" }),
    );
    // Made before the rename, and named after an imported conversation.
    state.workspaces.insert("w".into(), json!({ "projectId": "p", "name": "manish erp", "projectDisplayName": "sophon", "workspaceKind": "directory" }));
    state.workspaces.insert("t".into(), json!({ "projectId": "p", "name": "x", "workspaceKind": "worktree", "gitRuntime": { "currentBranch": "feat" } }));
    state
        .agents
        .insert("a".into(), json!({ "title": "t", "workspaceId": "w" }));
    state
        .agents
        .insert("b".into(), json!({ "title": "t", "workspaceId": "t" }));
    assert_eq!(
        note_of(&state, "a", Kind::Finished, String::new(), None)
            .unwrap()
            .project,
        "aries"
    );
    assert_eq!(
        note_of(&state, "b", Kind::Finished, String::new(), None)
            .unwrap()
            .project,
        "aries / feat"
    );
}

#[test]
fn a_muted_conversation_is_told_of_only_when_it_asks_or_failed() {
    let mut state = crate::state::State::default();
    let worker = |visibility: &str| {
        json!({ "parentAgentId": "m", "requiresAttention": true, "attentionReason": "finished",
            "lineage": { "parentAgentId": "m", "visibility": visibility, "notifyParent": false } })
    };
    for (id, record) in [
        (
            "m",
            agent("running", json!({ "labels": { "aries.muted": "1" } })),
        ),
        (
            "back",
            agent("running", json!({ "labels": { "aries.muted": "0" } })),
        ),
        ("w", agent("running", worker("supervised"))),
        ("promoted", agent("running", worker("promoted"))),
    ] {
        state.agents.insert(id.into(), record);
    }
    let told = |id: &str, kind| note_of(&state, id, kind, String::new(), None).is_some();
    for kind in [Kind::Finished, Kind::Limited] {
        assert!(!told("m", kind));
        assert!(!told("w", kind), "its worker is muted with it");
        assert!(told("back", kind));
        assert!(told("promoted", kind), "a conversation of its own");
    }
    for kind in [Kind::Permission, Kind::Question, Kind::Failed] {
        assert!(told("m", kind) && told("w", kind));
    }
    let shown = |state: &crate::state::State| {
        let mut ids: Vec<_> = summary(state, NOW)
            .rows
            .into_iter()
            .map(|r| r.agent)
            .collect();
        ids.sort();
        ids
    };
    assert_eq!(shown(&state), ["back", "promoted"]);
    let m = state.agents.get_mut("m").unwrap();
    m["status"] = json!("error");
    m["requiresAttention"] = json!(true);
    m["attentionReason"] = json!("error");
    m["updatedAt"] = json!("2026-12-03T07:39:00Z");
    assert_eq!(shown(&state), ["back", "m", "promoted"]);
    // Stopped by the usage limit, it goes on by itself.
    state.agents.get_mut("m").unwrap()["continueAt"] = json!("2026-12-03T09:00:00Z");
    assert_eq!(shown(&state), ["back", "promoted"]);
    state.agents.get_mut("m").unwrap()["pendingPermissions"] =
        json!([{ "id": "p", "kind": "tool", "name": "Bash" }]);
    assert_eq!(shown(&state), ["back", "m", "promoted"]);
}

#[test]
fn one_the_usage_limit_stopped_is_told_when_it_goes_on() {
    let mut state = crate::state::State::default();
    state.agents.insert(
        "a".into(),
        json!({ "title": "t", "continueAt": "2026-12-17T07:00:00Z" }),
    );
    assert!(
        note_of(&state, "a", Kind::Limited, String::new(), None)
            .unwrap()
            .until
            .is_some()
    );
    // A failure says no time.
    assert_eq!(
        note_of(&state, "a", Kind::Failed, String::new(), None)
            .unwrap()
            .until,
        None
    );
    let east8 = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
    let now = chrono::DateTime::parse_from_rfc3339("2026-12-17T03:00:00Z")
        .unwrap()
        .to_utc();
    assert_eq!(
        clock("2026-12-17T07:00:00Z", now, &east8).as_deref(),
        Some("15:00")
    );
    assert_eq!(
        clock("2026-12-17T17:30:00Z", now, &east8).as_deref(),
        Some("12/18 01:30")
    );
    assert_eq!(
        clock("2026-12-17T07:00:00Z", now, &chrono::Utc).as_deref(),
        Some("07:00")
    );
    assert_eq!(clock("soon", now, &east8), None);
}

fn agent(status: &str, extra: Value) -> Value {
    let mut a = json!({ "status": status, "title": "修登录页", "provider": "claude", "archivedAt": null, "parentAgentId": null,
        "pendingPermissions": [], "requiresAttention": false, "lastUserMessageAt": "2026-12-03T07:00:00Z", "updatedAt": "2026-12-03T07:05:00Z", "labels": {} });
    for (k, v) in extra.as_object().unwrap() {
        a[k] = v.clone();
    }
    a
}

const NOW: i64 = 1_796_283_600; // 2026-12-03T07:40:00Z

#[test]
fn the_live_activity_shows_what_runs_waits_or_just_ended() {
    let mut state = crate::state::State::default();
    state
        .agents
        .insert("run".into(), agent("running", json!({})));
    state.agents.insert("ask".into(), agent("running", json!({ "pendingPermissions": [{ "id": "p1", "kind": "tool", "detail": { "command": "npm test" } }] })));
    state.agents.insert(
        "done".into(),
        agent(
            "idle",
            json!({ "requiresAttention": true, "attentionReason": "finished" }),
        ),
    );
    state.agents.insert("read".into(), agent("idle", json!({})));
    state.agents.insert("old".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "error", "updatedAt": "2026-12-03T05:00:00Z" })));
    state.agents.insert(
        "gone".into(),
        agent("running", json!({ "archivedAt": "2026-12-03T07:00:00Z" })),
    );
    state.agents.insert(
        "sub".into(),
        agent("running", json!({ "parentAgentId": "run" })),
    );
    state.agents.insert(
        "cron".into(),
        agent("running", json!({ "labels": { "aries.schedule-id": "s" } })),
    );
    let s = summary(&state, NOW);
    assert_eq!(
        s.rows
            .iter()
            .map(|r| (r.agent.as_str(), r.stage))
            .collect::<Vec<_>>(),
        [
            ("ask", Stage::Permission),
            ("run", Stage::Running),
            ("done", Stage::Done)
        ]
    );
    assert_eq!(
        (s.rows[0].detail.as_str(), s.rows[0].permission.as_deref()),
        ("npm test", Some("p1"))
    );
    // What runs is dated by its turn's start, what ended by its end.
    assert_eq!((s.rows[1].at, s.rows[2].at), (NOW - 40 * 60, NOW - 35 * 60));
    assert!(s.active());
}

#[test]
fn the_live_activity_shows_what_waits_for_the_usage_limit_until_it_goes_on() {
    let mut state = crate::state::State::default();
    let stopped = |extra: Value| {
        let mut a = agent(
            "error",
            json!({ "attentionReason": "error", "updatedAt": "2026-12-03T03:00:00Z" }),
        );
        for (k, v) in extra.as_object().unwrap() {
            a[k] = v.clone();
        }
        a
    };
    // Stopped hours ago and read: still shown, with when it goes on; not as failed.
    state.agents.insert(
        "wait".into(),
        stopped(json!({ "continueAt": "2026-12-03T08:00:15Z" })),
    );
    state.agents.insert(
        "boom".into(),
        stopped(json!({ "requiresAttention": true, "updatedAt": "2026-12-03T07:30:00Z" })),
    );
    state.agents.insert(
        "done".into(),
        agent(
            "idle",
            json!({ "requiresAttention": true, "attentionReason": "finished" }),
        ),
    );
    let s = summary(&state, NOW);
    assert_eq!(
        s.rows
            .iter()
            .map(|r| (r.agent.as_str(), r.stage))
            .collect::<Vec<_>>(),
        [
            ("boom", Stage::Failed),
            ("wait", Stage::Limited),
            ("done", Stage::Done)
        ]
    );
    assert_eq!(
        (s.rows[1].at, s.rows[1].until),
        (NOW - 4 * 3600 - 40 * 60, Some(NOW + 20 * 60 + 15))
    );
    assert_eq!(s.rows[0].until, None);
    // Alone, it gives no reason to start or keep a Live Activity.
    assert!(!s.active());
}

#[test]
fn the_service_stopping_ends_the_live_activity_at_once() {
    let (mut p, mut rx, home) = live_pusher();
    // None showing: nothing to end.
    assert!(!p.end_lives());
    assert!(rx.try_recv().is_err());

    let mut state = crate::state::State::default();
    state.agents.insert("a".into(), agent("running", json!({})));
    p.live(&state);
    rx.try_recv().unwrap();
    p.reported("pair", None, "ab12".into());
    assert!(p.end_lives());
    let end = rx.try_recv().unwrap();
    assert_eq!(
        (end["token"].as_str(), end["activity"]["event"].as_str()),
        (Some("ab12"), Some("end"))
    );
    assert!(end["activity"]["dismissal"].as_i64().unwrap() <= chrono::Utc::now().timestamp());
    // Ended once; and forgotten for the next start, which starts anew.
    assert!(!p.end_lives());
    assert!(
        !std::fs::read_to_string(home.join(LIVES))
            .unwrap_or_default()
            .contains("ab12")
    );
    let _ = std::fs::remove_dir_all(home);
}

fn live_pusher() -> (Pusher, mpsc::UnboundedReceiver<Value>, PathBuf) {
    let home = std::env::temp_dir().join(format!(
        "aries-live-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let mut p = Pusher::new(home.clone());
    let mut w = aries_push::Wants {
        token: "t".into(),
        pairing: "pair".into(),
        lang: "zh".into(),
        ..Default::default()
    };
    w.activity.start = "5a".into();
    p.file = ServiceFile {
        id: "mac1".into(),
        devices: vec![w],
        ..Default::default()
    };
    let (tx, rx) = mpsc::unbounded_channel();
    p.tx = Some(tx);
    (p, rx, home)
}

#[test]
fn a_live_activity_starts_with_work_follows_it_and_ends_with_it() {
    let (mut p, mut rx, home) = live_pusher();
    let mut state = crate::state::State::default();
    // Nothing runs: nothing.
    p.live(&state);
    assert!(rx.try_recv().is_err());

    state.agents.insert("a".into(), agent("running", json!({})));
    p.live(&state);
    let start = rx.try_recv().unwrap();
    assert_eq!(
        (start["token"].as_str(), start["activity"]["event"].as_str()),
        (Some("5a"), Some("start"))
    );
    // Not started twice while its token is not heard of.
    p.live(&state);
    assert!(rx.try_recv().is_err());

    // The phone says which it is (woken by the start).
    p.reported("pair", None, "ab12".into());
    assert!(
        std::fs::read_to_string(home.join(LIVES))
            .unwrap()
            .contains("ab12")
    );
    p.live(&state);
    let update = rx.try_recv().unwrap();
    assert_eq!(
        (
            update["token"].as_str(),
            update["activity"]["event"].as_str()
        ),
        (Some("ab12"), Some("update"))
    );
    // Nothing new: nothing sent.
    p.live(&state);
    assert!(rx.try_recv().is_err());

    // An approval asked: said aloud at once.
    state.agents.insert("b".into(), agent("running", json!({ "title": "写周报", "pendingPermissions": [{ "id": "p9", "kind": "tool", "title": "rm -rf build" }] })));
    p.live(&state);
    let asked = rx.try_recv().unwrap();
    assert_eq!(
        asked["activity"]["alert"],
        json!({ "title": "写周报", "body": "需要授权：rm -rf build" })
    );
    assert_eq!(asked["activity"]["state"]["waiting"], 1);

    // All done: it ends, and is not started again.
    state.agents.insert("a".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "finished", "updatedAt": chrono::Utc::now().to_rfc3339() })));
    state.agents.remove("b");
    p.live(&state);
    let end = rx.try_recv().unwrap();
    assert_eq!(
        (end["token"].as_str(), end["activity"]["event"].as_str()),
        (Some("ab12"), Some("end"))
    );
    assert_eq!(end["activity"]["state"]["done"], 1);
    p.live(&state);
    assert!(rx.try_recv().is_err());
    assert!(
        !std::fs::read_to_string(home.join(LIVES))
            .unwrap_or_default()
            .contains("ab12")
    );
    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn a_live_activity_the_phone_registered_is_followed_and_one_it_ended_is_let_go() {
    let (mut p, mut rx, home) = live_pusher();
    let mut state = crate::state::State::default();
    state.agents.insert("a".into(), agent("running", json!({})));
    p.file.devices[0].activity.live = "cd34".into();
    p.live(&state);
    assert_eq!(rx.try_recv().unwrap()["token"], "cd34");
    // It ended on the phone: a new one starts.
    p.file.devices[0].activity.live = String::new();
    p.live(&state);
    assert_eq!(rx.try_recv().unwrap()["activity"]["event"], "start");
    // A device that wants none is let go.
    p.file.devices[0].activity.start = String::new();
    p.live(&state);
    assert!(p.lives.is_empty() && rx.try_recv().is_err());
    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn a_question_says_what_it_asks() {
    let q = json!({ "kind": "question", "title": "Question", "input": { "questions": [{ "question": "Which branch?" }] } });
    assert_eq!(
        asked_words(&q),
        (Kind::Question, "Which branch?".to_owned())
    );
    assert_eq!(
        asked_words(&json!({ "kind": "tool", "title": "npm test" })),
        (Kind::Permission, "npm test".to_owned())
    );
    // A tool's asking says what it runs, from its detail.
    let bash = json!({ "kind": "tool", "title": null, "name": "Bash", "detail": { "type": "shell", "command": "npm test" } });
    assert_eq!(
        asked_words(&bash),
        (Kind::Permission, "npm test".to_owned())
    );
    assert_eq!(
        asked_words(
            &json!({ "kind": "tool", "name": "Edit", "detail": { "filePath": "/a/b.rs" } })
        )
        .1,
        "/a/b.rs"
    );
}
