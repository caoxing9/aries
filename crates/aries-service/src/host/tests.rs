use super::*;

#[test]
fn a_workspace_whose_conversation_waits_for_the_usage_limit_stands_waiting_not_failed() {
    let failed = json!({"status": "error", "requiresAttention": true});
    let waits =
        json!({"status": "error", "requiresAttention": true, "continueAt": "2026-12-17T07:00:00Z"});
    let unread = json!({"status": "idle", "requiresAttention": true});
    assert_eq!(standing([&waits].into_iter()), "waiting");
    assert_eq!(standing([&waits, &unread].into_iter()), "waiting");
    assert_eq!(standing([&waits, &failed].into_iter()), "failed");
    assert_eq!(standing([&failed].into_iter()), "failed");
}

#[test]
fn sidebar_groups_are_kept_and_a_gone_groups_conversations_are_in_none() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
    for (id, group) in [("a", "g1"), ("b", "g2"), ("c", "")] {
        host.state.agents.insert(
            id.into(),
            json!({"id": id, "provider": "claude", "cwd": "/", "labels": {"aries.group": group}}),
        );
    }
    let mut events = host.events.subscribe();
    let kept = host
        .set_sidebar_groups(&json!([
            {"id": "g1", "name": " Acme "},
            {"id": "", "name": "no id"},
            {"id": "g3", "name": ""}
        ]))
        .unwrap();
    assert_eq!(kept, vec![json!({"id": "g1", "name": "Acme"})]);
    assert_eq!(host.state.agents["a"]["labels"]["aries.group"], "g1");
    assert_eq!(host.state.agents["b"]["labels"]["aries.group"], "");
    assert_eq!(host.state.agents["c"]["labels"]["aries.group"], "");
    let first = events.try_recv().unwrap().text.as_str().to_owned();
    assert!(first.contains("sidebar_groups_update"), "{first}");
    let saved = State::load(dir.path()).unwrap();
    assert_eq!(saved.sidebar_groups, kept);
}

#[test]
fn host_port_of_url_parses_schemes_proxies_and_ipv6() {
    assert_eq!(
        host_port_of_url("https://api.anthropic.com/v1").as_deref(),
        Some("api.anthropic.com:443")
    );
    assert_eq!(
        host_port_of_url("http://127.0.0.1:7890").as_deref(),
        Some("127.0.0.1:7890")
    );
    assert_eq!(
        host_port_of_url("http://user:pass@proxy.corp.local:8080/").as_deref(),
        Some("proxy.corp.local:8080")
    );
    assert_eq!(
        host_port_of_url("socks5://127.0.0.1:1080").as_deref(),
        Some("127.0.0.1:1080")
    );
    assert_eq!(
        host_port_of_url("http://[::1]:8443/api").as_deref(),
        Some("[::1]:8443")
    );
    assert_eq!(
        host_port_of_url("https://example.org").as_deref(),
        Some("example.org:443")
    );
    assert_eq!(host_port_of_url(""), None);
}

#[tokio::test]
async fn drop_session_aborts_inflight_task_and_ignores_stale_generation_events() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
            let agent_id = "agent-gen-test".to_owned();
            host.state.agents.insert(
                agent_id.clone(),
                json!({
                    "id": agent_id,
                    "provider": "codex",
                    "cwd": dir.path().display().to_string(),
                    "status": "running",
                    "pendingPermissions": [],
                }),
            );
            let shared: Shared = Rc::new(RefCell::new(host));

            // Simulate a provider task parked in slow startup before emitting any event.
            struct DropFlag(Arc<AtomicBool>);
            impl Drop for DropFlag {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::SeqCst);
                }
            }
            let aborted = Arc::new(AtomicBool::new(false));
            let flag = DropFlag(aborted.clone());
            let task1 = tokio::task::spawn_local(async move {
                let _guard = flag;
                std::future::pending::<()>().await;
            });
            let (tx1, _rx1) = tokio::sync::mpsc::unbounded_channel();
            shared.borrow_mut().sessions.live.insert(
                agent_id.clone(),
                LiveSession {
                    experiments: Default::default(),
                    commands: tx1,
                    session_commands: None,
                    task: task1,
                    generation: 1,
                },
            );

            // Dropping the session must immediately abort the in-flight startup task.
            shared.borrow_mut().drop_session(&agent_id);
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            assert!(
                aborted.load(Ordering::SeqCst),
                "drop_session must abort an in-flight provider startup task"
            );
            assert!(!shared.borrow().sessions.live.contains_key(&agent_id));

            // Simulate timeout marking the worker `error`, then replay late events from gen 1.
            shared.borrow_mut().state.agents.get_mut(&agent_id).unwrap()["status"] = json!("error");
            handle_event(&shared, &agent_id, 1, Event::Busy);
            handle_event(&shared, &agent_id, 1, Event::Idle(Outcome::Completed));
            assert_eq!(
                shared.borrow().state.agents[&agent_id]["status"],
                "error",
                "stale events after drop_session must not resurrect a timed-out agent"
            );

            // Even after a newer session (generation 2) is installed, gen 1 events stay ignored.
            shared.borrow_mut().state.agents.get_mut(&agent_id).unwrap()["status"] = json!("idle");
            let task2 = tokio::task::spawn_local(std::future::pending::<()>());
            let (tx2, _rx2) = tokio::sync::mpsc::unbounded_channel();
            shared.borrow_mut().sessions.live.insert(
                agent_id.clone(),
                LiveSession {
                    experiments: Default::default(),
                    commands: tx2,
                    session_commands: None,
                    task: task2,
                    generation: 2,
                },
            );
            handle_event(&shared, &agent_id, 1, Event::Busy);
            assert_eq!(
                shared.borrow().state.agents[&agent_id]["status"],
                "idle",
                "stale generation 1 event must be ignored once generation 2 is active"
            );

            // Matching generation 2 event is accepted normally.
            handle_event(&shared, &agent_id, 2, Event::Busy);
            assert_eq!(
                shared.borrow().state.agents[&agent_id]["status"],
                "running",
                "active generation 2 event must be processed"
            );
        })
        .await;
}

#[tokio::test]
async fn peer_message_limit_tracks_the_sender_and_reloads_between_sends() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::new(dir.path().to_owned(), State::default()).unwrap();
    let (commands, _receiver) = tokio::sync::mpsc::unbounded_channel();
    for id in ["sender", "a", "b"] {
        host.state.agents.insert(
            id.into(),
            json!({"id":id, "provider":"codex", "status":"idle", "agentToken":id, "cwd":dir.path()}),
        );
        host.sessions.live.insert(
            id.into(),
            LiveSession {
                experiments: Default::default(),
                commands: commands.clone(),
                session_commands: None,
                task: tokio::spawn(std::future::pending()),
                generation: 1,
            },
        );
    }
    host.append(
        "sender",
        json!({"type":"user_message","text":"Aries conversation id: a\nAries conversation id: b"}),
    )
    .unwrap();
    let shared = Rc::new(RefCell::new(host));
    let send = async |target: &str| {
        shared.borrow_mut().state.agents.get_mut(target).unwrap()["status"] = json!("idle");
        let request = json!({
            "type":"agent.worker.send.request", "token":"sender", "workerId":target, "text":"Review"
        });
        crate::orchestration::handle_async(&shared, &request)
            .await
            .unwrap()
    };
    let set_limit = |limit: u64| {
        crate::config::update(
            dir.path(),
            &json!({"orchestration":{"peerMessageLimit":limit}}),
        )
        .unwrap();
    };
    set_limit(1);
    send("a").await.unwrap();
    assert!(send("b").await.unwrap_err().starts_with("PEER_LIMIT:"));
    assert_eq!(shared.borrow().state.agents["sender"]["peerRounds"], 1);
    set_limit(0);
    for _ in 0..4 {
        send("b").await.unwrap();
    }
    assert_eq!(shared.borrow().state.agents["sender"]["peerRounds"], 5);
    set_limit(2);
    assert!(send("a").await.unwrap_err().contains("limit 2"));
    turns::turn(
        &shared,
        &mut shared.borrow_mut(),
        "sender",
        "Continue",
        &Value::Null,
        &json!({}),
    )
    .unwrap();
    send("a").await.unwrap();
    assert_eq!(shared.borrow().state.agents["sender"]["peerRounds"], 1);
}

#[tokio::test]
async fn predictions_wait_for_the_turn_that_finishes_the_workers_results() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
    host.state.agents.insert(
        "parent".into(),
        json!({"id":"parent","provider":"codex","status":"running","cwd":dir.path()}),
    );
    let experiments = Rc::new(crate::experiments::SessionExperiments::default());
    experiments.settings.set(crate::experiments::Experiments {
        suggestions: true,
        ..Default::default()
    });
    host.sessions.live.insert(
        "parent".into(),
        LiveSession {
            experiments: experiments.clone(),
            commands: tokio::sync::mpsc::unbounded_channel().0,
            session_commands: None,
            task: tokio::spawn(std::future::pending()),
            generation: 1,
        },
    );
    host.state
        .inbox
        .insert("parent".into(), vec![json!({"workerId":"child"})]);
    host.heard("parent", Event::Idle(Outcome::Completed));
    assert!(!experiments.should_predict());

    host.state.inbox.remove("parent");
    host.heard("parent", Event::Busy);
    host.heard("parent", Event::Idle(Outcome::Completed));
    assert!(experiments.should_predict());
    host.heard("parent", Event::Busy);
    assert!(!experiments.should_predict());
}

#[test]
fn compaction_rewind_persists_context_reset_and_preserves_accounting() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
    host.state.agents.insert("agent".into(), json!({
        "id":"agent","provider":"codex","cwd":dir.path(),"status":"idle",
        "persistence":{"sessionId":"thread"},"promptSuggestion":"Continue the old conversation",
        "lastUsage":{"contextWindowUsedTokens":172000,"contextWindowMaxTokens":200000,"totalCostUsd":1.25}
    }));
    host.append(
        "agent",
        json!({"type":"user_message","messageId":"first","text":"start"}),
    )
    .unwrap();
    host.persist().unwrap();
    host.sessions
        .rewinds
        .insert("agent".into(), (json!("request"), "first".into(), true));
    host.heard("agent", Event::Rewound(Ok(())));
    let saved = State::load(dir.path()).unwrap();
    assert_eq!(
        saved.agents["agent"]["lastUsage"],
        json!({"totalCostUsd":1.25})
    );
    assert!(saved.agents["agent"]["promptSuggestion"].is_null());
    assert_eq!(saved.agents["agent"]["cuts"], 1);
}

#[test]
fn touch_timeout_base_tracks_exact_monotonic_activity_and_respects_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
    let agent_id = "w-activity".to_owned();
    host.state.agents.insert(
        agent_id.clone(),
        json!({
            "id": agent_id,
            "status": "running",
            "timeoutBaseAt": now(),
        }),
    );
    let initial = Instant::now() - Duration::from_millis(50);
    host.sessions.active_turns.insert(
        agent_id.clone(),
        ActiveTurn {
            message_id: "m1".into(),
            provider_prompt: "run".into(),
            images: Vec::new(),
            progressed: false,
            recovery_attempts: 0,
            recovery_started: None,
            recovery_gen: 1,
            recovering: false,
            wake: None,
            last_activity: initial,
            // Pretend RFC3339 formatting just happened so the 250ms throttle is active.
            last_timeout_bump: Some(Instant::now()),
        },
    );

    // Non-progress items (notifications / blank text) must NOT refresh `last_activity`.
    host.heard(
        &agent_id,
        Event::Item(json!({"type": "notification", "message": "still waiting"})),
    );
    host.heard(
        &agent_id,
        Event::Item(json!({"type": "assistant_message", "text": "   "})),
    );
    assert_eq!(host.last_activity(&agent_id), Some(initial));

    // Even inside the 250ms string-format throttle window, qualifying events MUST advance
    // the exact monotonic `last_activity` timestamp without drift.
    host.heard(&agent_id, Event::Activity);
    let after_activity = host.last_activity(&agent_id).unwrap();
    assert!(
        after_activity > initial,
        "Event::Activity must advance monotonic last_activity immediately"
    );

    // Nested subagent `todo` items (e.g. Claude TodoWrite) also count as live activity.
    std::thread::sleep(Duration::from_millis(5));
    host.heard(
        &agent_id,
        Event::Sub {
            id: "sub-1".into(),
            item: json!({"type": "todo", "items": []}),
        },
    );
    let after_sub_todo = host.last_activity(&agent_id).unwrap();
    assert!(
        after_sub_todo > after_activity,
        "Event::Sub todo must advance monotonic last_activity"
    );

    // A provider emitting `Event::Busy` after `send_turn` already marked the agent
    // `running` (e.g. after a slow startup handshake) refreshes `last_activity` without
    // emitting a duplicate `turn_started`.
    std::thread::sleep(Duration::from_millis(5));
    host.heard(&agent_id, Event::Busy);
    let after_busy = host.last_activity(&agent_id).unwrap();
    assert!(
        after_busy > after_sub_todo,
        "Event::Busy on an already-running turn must refresh last_activity"
    );

    // While offline recovery is underway, `touch_timeout_base` must NOT extend the timer.
    host.sessions
        .active_turns
        .get_mut(&agent_id)
        .unwrap()
        .recovering = true;
    std::thread::sleep(Duration::from_millis(5));
    host.heard(&agent_id, Event::Activity);
    assert_eq!(
        host.last_activity(&agent_id),
        Some(after_busy),
        "recovering turn must not refresh inactivity deadline"
    );
}

#[test]
fn artifacts_reads_cold_timelines_without_caching_in_host_and_deduplicates() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let work = home.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let img = work.join("preview.png");
    std::fs::write(&img, b"\x89PNG\r\n\x1a\n").unwrap();

    let mut state = State::default();
    let now_str = now();
    for (id, updated) in [
        ("agent_cold_1", "2026-12-16T10:00:00Z"),
        ("agent_cold_2", "2026-12-16T10:01:00Z"),
    ] {
        state.agents.insert(
            id.into(),
            json!({
                "id": id,
                "cwd": work.display().to_string(),
                "createdAt": now_str,
                "updatedAt": updated,
                "archivedAt": Value::Null,
            }),
        );
        let mut tl = Timeline::load(home.join("timelines").join(format!("{id}.jsonl"))).unwrap();
        tl.push(&json!({
            "type": "tool_call",
            "detail": {"type": "write", "filePath": img.display().to_string()}
        }));
        tl.save().unwrap();
    }

    let mut host = Host::new(home.to_owned(), state).unwrap();
    assert!(host.storage.timelines.is_empty());

    let found = host.artifacts_all();
    assert_eq!(
        found.len(),
        1,
        "duplicate paths across agents must be deduplicated"
    );
    assert!(
        host.storage.timelines.is_empty(),
        "artifacts_all must not retain cold historical timelines in Host.timelines"
    );
    assert!(host.is_artifact("agent_cold_1", &img));
    assert!(
        host.storage.timelines.is_empty(),
        "is_artifact must not retain cold historical timelines in Host.timelines"
    );
}

#[test]
fn event_usage_reuses_cached_meta_and_update_agents_batches_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "parent_1".into(),
        json!({
            "id": "parent_1",
            "provider": "claude",
            "status": "running",
            "cwd": home.display().to_string(),
            "archivedAt": Value::Null,
        }),
    );
    state.agents.insert(
        "worker_1".into(),
        json!({
            "id": "worker_1",
            "provider": "claude",
            "status": "running",
            "parentAgentId": "parent_1",
            "lineage": {"parentAgentId": "parent_1", "visibility": "supervised", "notifyParent": true},
            "cwd": home.display().to_string(),
            "archivedAt": Value::Null,
        }),
    );
    let mut host = Host::new(home.to_owned(), state).unwrap();
    // `Host::new` resets stale `running` statuses from a previous process;
    // mark both agents running as they are during a live turn.
    host.state.agents.get_mut("parent_1").unwrap()["status"] = json!("running");
    host.state.agents.get_mut("worker_1").unwrap()["status"] = json!("running");
    let mut rx = host.events.subscribe();

    host.update_agents(&["parent_1".into(), "worker_1".into()]);
    let mut seen = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        let parsed: Value = serde_json::from_str(ev.text.as_str()).unwrap();
        if parsed.pointer("/message/type").and_then(Value::as_str) == Some("agent_update") {
            seen.push(
                parsed
                    .pointer("/message/payload/agent/id")
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
        }
    }
    assert_eq!(seen, vec!["parent_1", "worker_1"]);
    assert!(host.projection.usage_meta.contains_key("parent_1"));

    host.heard("parent_1", Event::Usage(json!({"inputTokens": 120})));
    let ev1: Value =
        serde_json::from_str(rx.try_recv().expect("usage update published").text.as_str()).unwrap();
    assert_eq!(
        ev1.pointer("/message/payload/agent/lastUsage/inputTokens"),
        Some(&json!(120))
    );
    assert_eq!(
        ev1.pointer("/message/payload/agent/waitingOnWorkers"),
        Some(&json!(1))
    );
    assert!(ev1.pointer("/message/payload/agent/orchStats").is_some());

    // Duplicate usage tick emits nothing.
    host.heard("parent_1", Event::Usage(json!({"inputTokens": 120})));
    assert!(
        rx.try_recv().is_err(),
        "unchanged usage should not broadcast"
    );
}

#[test]
fn timelines_lru_evicts_idle_flushes_unsaved_and_pins_running_or_watched() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    let total = MAX_WARM_TIMELINES + 10;
    for i in 0..total {
        let id = format!("ag_{i:03}");
        state.agents.insert(
            id.clone(),
            json!({
                "id": id,
                "provider": "claude",
                "status": "idle",
                "cwd": home.display().to_string(),
                "archivedAt": Value::Null,
            }),
        );
    }
    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.state.agents.get_mut("ag_000").unwrap()["status"] = json!("running");
    host.watch_agents(&["ag_001".to_owned()]);

    for i in 0..total {
        let id = format!("ag_{i:03}");
        let tl = host.timeline(&id).unwrap();
        tl.push(&json!({"type": "assistant_message", "text": format!("reply-{i}")}));
    }

    assert!(host.storage.timelines.len() <= MAX_WARM_TIMELINES);
    assert!(host.storage.timelines.contains_key("ag_000"));
    assert!(host.storage.timelines.contains_key("ag_001"));
    assert!(!host.storage.timelines.contains_key("ag_002"));

    let reloaded = host.timeline("ag_002").unwrap();
    assert_eq!(reloaded.last_reply(), Some("reply-2"));

    host.unwatch_agents(&["ag_001".to_owned()]);
    assert!(!host.storage.watched_agents.contains_key("ag_001"));
}

#[test]
fn is_artifact_uses_cache_and_invalidates_on_timeline_change() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let work = dir.path().join("work");
    std::fs::create_dir_all(home.join("timelines")).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let img_a = work.join("a.png");
    let img_b = work.join("b.png");
    std::fs::write(&img_a, b"\x89PNG\r\n\x1a\n").unwrap();
    std::fs::write(&img_b, b"\x89PNG\r\n\x1a\n").unwrap();

    let now_str = chrono::Utc::now().to_rfc3339();
    let mut state = State::default();
    state.agents.insert(
        "ag_art".into(),
        json!({
            "id": "ag_art",
            "cwd": work.display().to_string(),
            "createdAt": now_str,
            "updatedAt": now_str,
            "archivedAt": Value::Null,
        }),
    );
    let mut tl = Timeline::load(home.join("timelines/ag_art.jsonl")).unwrap();
    tl.push(&json!({
        "type": "tool_call",
        "detail": {"type": "write", "filePath": img_a.display().to_string()}
    }));
    tl.save().unwrap();

    let mut host = Host::new(home, state).unwrap();
    assert!(host.is_artifact("ag_art", &img_a));
    assert!(!host.is_artifact("ag_art", &img_b));
    assert!(host.storage.timelines.is_empty());
    assert!(host.artifacts.entries.contains_key("ag_art"));

    host.append(
        "ag_art",
        json!({
            "type": "tool_call",
            "detail": {"type": "write", "filePath": img_b.display().to_string()}
        }),
    )
    .unwrap();
    assert!(host.is_artifact("ag_art", &img_b));
}

#[test]
fn automation_run_output_is_truncated_to_limit() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "sched_ag".into(),
        json!({
            "id": "sched_ag",
            "provider": "claude",
            "status": "idle",
            "cwd": home.display().to_string(),
            "labels": {"aries.schedule-id": "s1", "aries.run-id": "r1"},
            "archivedAt": Value::Null,
        }),
    );
    state.runs.insert(
        "s1".into(),
        vec![json!({"id": "r1", "agentId": "sched_ag", "status": "running"})],
    );
    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.state.agents.get_mut("sched_ag").unwrap()["status"] = json!("running");
    host.state.runs.get_mut("s1").unwrap()[0]["status"] = json!("running");
    let huge = "a".repeat(AUTOMATION_OUTPUT_LIMIT + 5000);
    host.append(
        "sched_ag",
        json!({"type": "assistant_message", "text": huge}),
    )
    .unwrap();
    host.finished("sched_ag", &Outcome::Completed);
    let out = host.state.runs["s1"][0]["output"].as_str().unwrap();
    assert!(out.ends_with('…'));
    assert_eq!(out.chars().count(), AUTOMATION_OUTPUT_LIMIT + 1);
}

#[test]
fn persist_monotonic_gen_prevents_stale_flush_rollback_and_timeline_resurrection() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "ag_gen".into(),
        json!({
            "id": "ag_gen",
            "provider": "claude",
            "status": "idle",
            "cwd": home.display().to_string(),
            "title": "v1",
            "archivedAt": Value::Null,
        }),
    );
    let mut host = Host::new(home.to_owned(), state).unwrap();
    let stale_gen = host.storage.persist_dirty_gen.get();
    let stale_bytes = serde_json::to_vec(&host.state).unwrap();

    host.state.agents.get_mut("ag_gen").unwrap()["title"] = json!("v2");
    host.persist().unwrap();

    let (_, state_outcome) = flush_disk_batch(
        &host.home,
        &host.storage.io_lock,
        Vec::new(),
        Some(stale_bytes),
        false,
        stale_gen,
    );
    assert!(matches!(state_outcome, StateFlushOutcome::Synced(_)));
    let on_disk = State::load(home).unwrap();
    assert_eq!(on_disk.agents["ag_gen"]["title"], "v2");

    let stale_batch = {
        let tl = host.timeline("ag_gen").unwrap();
        tl.push(&json!({"type": "user_message", "text": "m1", "messageId": "m1"}));
        tl.push(&json!({"type": "tool_call", "callId": "c1", "status": "running"}));
        tl.snapshot_unsaved_log().unwrap()
    };
    let stale_tl_gen = host.storage.timeline_io_gen.get().wrapping_add(1);
    host.storage.timeline_io_gen.set(stale_tl_gen);

    {
        let tl = host.storage.timelines.get_mut("ag_gen").unwrap();
        tl.push(&json!({"type": "tool_call", "callId": "c1", "status": "completed"}));
        save_timeline_with(&host.storage.io_lock, &host.storage.timeline_io_gen, tl).unwrap();
    }

    let (outcomes, _) = flush_disk_batch(
        &host.home,
        &host.storage.io_lock,
        vec![("ag_gen".into(), stale_tl_gen, stale_batch)],
        None,
        false,
        0,
    );
    assert!(matches!(outcomes[0].2, TimelineFlushOutcome::Superseded));
    let reloaded = Timeline::load(home.join("timelines/ag_gen.jsonl")).unwrap();
    assert_eq!(reloaded.call("c1").unwrap()["status"], "completed");

    let pre_cut_batch = {
        let tl2 = host.timeline("ag_gen").unwrap();
        tl2.push(&json!({"type": "user_message", "text": "m2", "messageId": "m2"}));
        tl2.snapshot_unsaved_log().unwrap()
    };
    let pre_cut_gen = host.storage.timeline_io_gen.get().wrapping_add(1);
    host.storage.timeline_io_gen.set(pre_cut_gen);
    {
        let tl2 = host.storage.timelines.get_mut("ag_gen").unwrap();
        assert!(
            cut_timeline_with(
                &host.storage.io_lock,
                &host.storage.timeline_io_gen,
                tl2,
                "m2"
            )
            .unwrap()
        );
    }
    let (cut_outcomes, _) = flush_disk_batch(
        &host.home,
        &host.storage.io_lock,
        vec![("ag_gen".into(), pre_cut_gen, pre_cut_batch)],
        None,
        false,
        0,
    );
    assert!(matches!(
        cut_outcomes[0].2,
        TimelineFlushOutcome::Superseded
    ));
    let after_cut = Timeline::load(home.join("timelines/ag_gen.jsonl")).unwrap();
    assert!(after_cut.sent("m2").is_none());

    let tl3 = host.timeline("ag_gen").unwrap();
    tl3.push(&json!({"type": "user_message", "text": "m3", "messageId": "m3"}));
    let pre_del_batch = tl3.snapshot_unsaved_log().unwrap();
    let pre_del_gen = host.storage.timeline_io_gen.get().wrapping_add(1);
    host.storage.timeline_io_gen.set(pre_del_gen);
    host.forget(&["ag_gen".into()]).unwrap();
    let (del_outcomes, _) = flush_disk_batch(
        &host.home,
        &host.storage.io_lock,
        vec![("ag_gen".into(), pre_del_gen, pre_del_batch)],
        None,
        false,
        0,
    );
    assert!(matches!(
        del_outcomes[0].2,
        TimelineFlushOutcome::Superseded
    ));
    assert!(!home.join("timelines/ag_gen.jsonl").exists());
}

#[tokio::test]
async fn shutdown_joins_flusher_and_flushes_coalesced_state_and_timelines() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            let mut state = State::default();
            state.agents.insert(
                "ag_sd".into(),
                json!({
                    "id": "ag_sd",
                    "provider": "claude",
                    "status": "idle",
                    "cwd": home.display().to_string(),
                    "title": "before",
                    "archivedAt": Value::Null,
                }),
            );
            let host = Rc::new(RefCell::new(Host::new(home.to_owned(), state).unwrap()));
            start_background_flusher(&host);
            {
                let mut h = host.borrow_mut();
                h.state.agents.get_mut("ag_sd").unwrap()["title"] = json!("after");
                h.persist_coalesced().unwrap();
                h.append(
                    "ag_sd",
                    json!({"type": "tool_call", "callId": "c1", "status": "running"}),
                )
                .unwrap();
            }
            flush_all_on_shutdown(&host).await;
            assert!(host.borrow().storage.io_flusher_task.is_none());
            assert!(!host.borrow().storage.io_background_active.get());
            let on_disk = State::load(home).unwrap();
            assert_eq!(on_disk.agents["ag_sd"]["title"], "after");
            let tl = Timeline::load(home.join("timelines/ag_sd.jsonl")).unwrap();
            assert_eq!(tl.call("c1").unwrap()["status"], "running");
        })
        .await;
}

#[test]
fn timeline_cut_lru_eviction_preserves_seq_floor_and_failed_save_refuses_eviction() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    let total = MAX_WARM_TIMELINES + 6;
    for i in 0..total {
        let id = format!("ag_{i:03}");
        state.agents.insert(
            id.clone(),
            json!({
                "id": id,
                "provider": "claude",
                "status": "idle",
                "cwd": home.display().to_string(),
                "archivedAt": Value::Null,
            }),
        );
    }
    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.timeline("ag_000").unwrap();
    {
        let tl = host.storage.timelines.get_mut("ag_000").unwrap();
        tl.push(&json!({"type": "user_message", "text": "u1", "messageId": "u1"}));
        tl.push(&json!({"type": "assistant_message", "text": "a1"}));
        tl.push(&json!({"type": "user_message", "text": "u2", "messageId": "u2"}));
        for n in 0..5 {
            tl.push(
                &json!({"type": "tool_call", "callId": format!("t{n}"), "status": "completed"}),
            );
        }
        save_timeline_with(&host.storage.io_lock, &host.storage.timeline_io_gen, tl).unwrap();
        assert_eq!(tl.seq(), 8);
        assert!(
            cut_timeline_with(
                &host.storage.io_lock,
                &host.storage.timeline_io_gen,
                tl,
                "u2"
            )
            .unwrap()
        );
        assert_eq!(tl.seq(), 8);
    }

    let blocked_path = home.join("timelines/ag_001.jsonl");
    {
        let tl = host.timeline("ag_001").unwrap();
        tl.push(&json!({"type": "assistant_message", "text": "unsaved"}));
    }
    std::fs::create_dir_all(&blocked_path).unwrap();

    for i in 2..total {
        let id = format!("ag_{i:03}");
        let _ = host.timeline(&id).unwrap();
    }
    assert!(!host.storage.timelines.contains_key("ag_000"));
    assert!(host.storage.timelines.contains_key("ag_001"));
    assert!(host.storage.timelines.get("ag_001").unwrap().has_unsaved());

    let reloaded = host.timeline("ag_000").unwrap();
    assert_eq!(reloaded.seq(), 8);
    assert_eq!(
        reloaded.push(&json!({"type": "user_message", "text": "u3", "messageId": "u3"})),
        9
    );
}

#[test]
fn is_artifact_invalidates_after_rewind_deleted_file_and_symlink_repoint() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let work = dir.path().join("work");
    std::fs::create_dir_all(home.join("timelines")).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let img_a = work.join("a.png");
    let img_b = work.join("b.png");
    std::fs::write(&img_a, b"\x89PNG\r\n\x1a\n").unwrap();
    std::fs::write(&img_b, b"\x89PNG\r\n\x1a\n").unwrap();

    let now_str = chrono::Utc::now().to_rfc3339();
    let mut state = State::default();
    state.agents.insert(
        "ag_rw".into(),
        json!({
            "id": "ag_rw",
            "cwd": work.display().to_string(),
            "createdAt": now_str,
            "updatedAt": now_str,
            "archivedAt": Value::Null,
        }),
    );
    let mut host = Host::new(home, state).unwrap();
    host.append(
        "ag_rw",
        json!({"type": "user_message", "text": "turn1", "messageId": "m1"}),
    )
    .unwrap();
    host.append(
        "ag_rw",
        json!({"type": "tool_call", "detail": {"type": "write", "filePath": img_a.display().to_string()}}),
    )
    .unwrap();
    host.append(
        "ag_rw",
        json!({"type": "user_message", "text": "turn2", "messageId": "m2"}),
    )
    .unwrap();
    host.append(
        "ag_rw",
        json!({"type": "tool_call", "detail": {"type": "write", "filePath": img_b.display().to_string()}}),
    )
    .unwrap();

    assert!(host.is_artifact("ag_rw", &img_a));
    assert!(host.is_artifact("ag_rw", &img_b));

    host.sessions
        .rewinds
        .insert("ag_rw".into(), (json!("req-1"), "m2".into(), true));
    host.heard("ag_rw", Event::Rewound(Ok(())));
    assert!(host.is_artifact("ag_rw", &img_a));
    assert!(!host.is_artifact("ag_rw", &img_b));

    std::fs::remove_file(&img_a).unwrap();
    assert!(!host.is_artifact("ag_rw", &img_a));

    #[cfg(unix)]
    {
        let target_1 = work.join("t1.png");
        let target_2 = work.join("t2.png");
        let link = work.join("link.png");
        std::fs::write(&target_1, b"\x89PNG\r\n\x1a\n").unwrap();
        std::fs::write(&target_2, b"\x89PNG\r\n\x1a\n").unwrap();
        std::os::unix::fs::symlink(&target_1, &link).unwrap();
        host.append(
            "ag_rw",
            json!({"type": "tool_call", "detail": {"type": "write", "filePath": link.display().to_string()}}),
        )
        .unwrap();
        assert!(host.is_artifact("ag_rw", &target_1));
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&target_2, &link).unwrap();
        assert!(!host.is_artifact("ag_rw", &target_1));
        assert!(host.is_artifact("ag_rw", &target_2));
    }
}

#[test]
fn append_stamps_at_on_tool_call_and_assistant_message_but_not_reasoning() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "ag_at".into(),
        json!({
            "id": "ag_at",
            "provider": "claude",
            "status": "idle",
            "cwd": home.display().to_string(),
            "archivedAt": Value::Null,
        }),
    );
    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.append(
        "ag_at",
        json!({"type": "tool_call", "callId": "c1", "status": "running"}),
    )
    .unwrap();
    host.append("ag_at", json!({"type": "reasoning", "text": "thinking"}))
        .unwrap();
    host.append(
        "ag_at",
        json!({"type": "assistant_message", "text": "answer"}),
    )
    .unwrap();
    host.append(
        "ag_at",
        json!({
            "type": "tool_call",
            "callId": "c2",
            "status": "completed",
            "at": "2026-01-01T00:00:00Z",
        }),
    )
    .unwrap();

    let items: Vec<Value> = host
        .timeline("ag_at")
        .unwrap()
        .resident_items()
        .cloned()
        .collect();
    assert_eq!(items.len(), 4);

    let tool_at = items[0]["at"].as_str().expect("tool_call must carry at");
    assert!(chrono::DateTime::parse_from_rfc3339(tool_at).is_ok());

    assert!(items[1].get("at").is_none());

    let assistant_at = items[2]["at"]
        .as_str()
        .expect("assistant_message must carry at");
    assert!(chrono::DateTime::parse_from_rfc3339(assistant_at).is_ok());

    assert_eq!(items[3]["at"], "2026-01-01T00:00:00Z");
}

#[test]
fn provider_subagents_delete_handles_single_bulk_tombstone_and_reactivation() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "parent-1".into(),
        json!({
            "id": "parent-1",
            "provider": "antigravity",
            "status": "idle",
            "cwd": home.display().to_string(),
            "archivedAt": Value::Null,
            "agentToken": "tok-parent-1",
        }),
    );
    state.subagents.insert(
        "parent-1".into(),
        vec![
            json!({"id": "sub-done", "parentAgentId": "parent-1", "status": "completed", "title": "Done", "conversationId": "cid-done"}),
            json!({"id": "sub-canceled", "parentAgentId": "parent-1", "status": "canceled", "title": "Canceled"}),
        ],
    );
    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.subagent(
        "parent-1",
        &json!({"id": "sub-running", "status": "running", "title": "Running"}),
    );
    let mut events = host.events.subscribe();

    assert_eq!(
        resolve_subagent_parent(&host.state, &json!({"token": "tok-parent-1"})).unwrap(),
        "parent-1"
    );
    assert!(
        resolve_subagent_parent(
            &host.state,
            &json!({"token": "tok-parent-1", "parentAgentId": "other"})
        )
        .is_err()
    );

    assert!(
        host.delete_provider_subagents("parent-1", &["sub-running".into()], false, false)
            .is_err()
    );
    assert!(
        host.delete_provider_subagents("parent-1", &["missing".into()], false, false)
            .is_err()
    );

    let single = host
        .delete_provider_subagents("parent-1", &["sub-done".into()], false, false)
        .unwrap();
    assert_eq!(single["deletedIds"], json!(["sub-done"]));
    assert_eq!(single["remaining"], 2);
    assert!(host.is_subagent_dismissed("parent-1", "sub-done", Some("cid-done")));

    let ev: Value = serde_json::from_str(events.try_recv().unwrap().text.as_str()).unwrap();
    assert_eq!(ev["message"]["type"], "agent.provider_subagents.update");
    assert_eq!(ev["message"]["payload"]["kind"], "remove");
    assert_eq!(ev["message"]["payload"]["parentAgentId"], "parent-1");
    assert_eq!(ev["message"]["payload"]["subagentIds"], json!(["sub-done"]));

    host.subagent(
        "parent-1",
        &json!({"id": "sub-done", "status": "completed", "title": "Stale", "conversationId": "cid-done"}),
    );
    assert_eq!(host.state.subagents["parent-1"].len(), 2);

    host.subagent(
        "parent-1",
        &json!({"id": "sub-done", "status": "running", "title": "Resumed", "conversationId": "cid-done"}),
    );
    assert!(!host.is_subagent_dismissed("parent-1", "sub-done", Some("cid-done")));
    assert_eq!(host.state.subagents["parent-1"].len(), 3);

    let bulk = host
        .delete_provider_subagents("parent-1", &[], true, false)
        .unwrap();
    assert_eq!(bulk["deletedIds"], json!(["sub-canceled"]));
    assert_eq!(
        bulk["skippedRunningIds"],
        json!(["sub-running", "sub-done"])
    );
    assert_eq!(bulk["remaining"], 2);

    let forced = host
        .delete_provider_subagents("parent-1", &[], true, true)
        .unwrap();
    assert_eq!(forced["deletedIds"], json!(["sub-running", "sub-done"]));
    assert_eq!(forced["remaining"], 0);
    assert!(!host.state.subagents.contains_key("parent-1"));

    let reloaded = State::load(home).unwrap();
    assert!(!reloaded.subagents.contains_key("parent-1"));
    assert!(
        reloaded
            .dismissed_subagents
            .get("parent-1")
            .is_some_and(|ids| ids.contains(&"cid-done".to_owned()))
    );

    host.forget(&["parent-1".into()]).unwrap();
    assert!(!host.state.dismissed_subagents.contains_key("parent-1"));
}

#[test]
fn is_known_cwd_matches_project_and_workspace_roots_exactly() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = State::default();
    state.projects.insert(
        "proj-1".into(),
        json!({"id": "proj-1", "projectRootPath": "/repos/aries"}),
    );
    state.workspaces.insert(
        "ws-1".into(),
        json!({"id": "ws-1", "workspaceDirectory": "/repos/aries-wt"}),
    );
    let host = Host::new(dir.path().to_path_buf(), state).unwrap();
    assert!(host.is_known_cwd("/repos/aries"));
    assert!(host.is_known_cwd("/repos/aries-wt"));
    assert!(!host.is_known_cwd(""));
    assert!(!host.is_known_cwd("/repos/other"));
    assert!(!host.is_known_cwd("/repos/aries/../../etc/passwd"));
}

fn drain_agent_updates(rx: &mut tokio::sync::broadcast::Receiver<Arc<EventFrame>>) -> Vec<Value> {
    let mut updates = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        let parsed: Value = serde_json::from_str(ev.text.as_str()).unwrap();
        if parsed.pointer("/message/type").and_then(Value::as_str) == Some("agent_update")
            && parsed
                .pointer("/message/payload/kind")
                .and_then(Value::as_str)
                == Some("upsert")
            && let Some(agent) = parsed.pointer("/message/payload/agent")
        {
            updates.push(agent.clone());
        }
    }
    updates
}

fn make_worktree_child(id: &str, parent_id: &str, visibility: &str, cwd: &str) -> Value {
    json!({
        "id": id,
        "provider": "codex",
        "status": "idle",
        "cwd": cwd,
        "parentAgentId": parent_id,
        "archivedAt": Value::Null,
        "lineage": {
            "parentAgentId": parent_id,
            "visibility": visibility,
            "role": "worker",
            "isolation": "worktree",
            "managedBy": "agent",
            "notifyParent": true,
            "diffStat": {"files": ["src/lib.rs"], "additions": 3, "deletions": 1}
        },
        "execution": {
            "version": 1,
            "intent": "implement",
            "profile": "isolated_write",
            "phase": "completed",
            "attempt": 1,
            "recoveryAttempts": 0,
            "recoveryLimit": 0,
            "reason": "completed",
            "owner": "agent"
        }
    })
}

#[test]
fn update_agent_refreshes_supervised_and_promoted_children_only_when_deliverable_changes() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "parent".into(),
        json!({
            "id": "parent",
            "provider": "claude",
            "status": "idle",
            "cwd": cwd,
            "archivedAt": Value::Null,
        }),
    );
    state.agents.insert(
        "child_sup".into(),
        make_worktree_child("child_sup", "parent", "supervised", &cwd),
    );
    state.agents.insert(
        "child_prom".into(),
        make_worktree_child("child_prom", "parent", "promoted", &cwd),
    );
    let mut settled_child = make_worktree_child("child_settled", "parent", "supervised", &cwd);
    settled_child["lineage"]["appliedAt"] = json!("2026-12-26T10:00:00Z");
    state.agents.insert("child_settled".into(), settled_child);

    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.state.agents.get_mut("parent").unwrap()["status"] = json!("running");
    let mut rx = host.events.subscribe();

    host.update_agents(&[
        "child_sup".into(),
        "child_prom".into(),
        "child_settled".into(),
    ]);
    let initial = drain_agent_updates(&mut rx);
    assert_eq!(initial.len(), 3);
    for agent in &initial {
        assert_eq!(
            agent.pointer("/workerState/deliverable/actionable"),
            Some(&json!(false))
        );
    }

    host.update_agent("parent");
    let unchanged = drain_agent_updates(&mut rx);
    let unchanged_ids: Vec<&str> = unchanged.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(unchanged_ids, vec!["parent"]);

    host.state.agents.get_mut("parent").unwrap()["status"] = json!("idle");
    host.update_agent("parent");
    let after_idle = drain_agent_updates(&mut rx);
    let after_idle_ids: Vec<&str> = after_idle.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(after_idle_ids, vec!["parent", "child_prom", "child_sup"]);
    for child in &after_idle[1..] {
        assert_eq!(
            child.pointer("/workerState/deliverable/owner"),
            Some(&json!("agent"))
        );
        assert_eq!(
            child.pointer("/workerState/deliverable/actionable"),
            Some(&json!(true))
        );
    }

    host.update_agent("parent");
    let repeat_idle = drain_agent_updates(&mut rx);
    let repeat_idle_ids: Vec<&str> = repeat_idle
        .iter()
        .filter_map(|a| a["id"].as_str())
        .collect();
    assert_eq!(repeat_idle_ids, vec!["parent"]);

    host.state.agents.get_mut("parent").unwrap()["collaborationStopped"] = json!(true);
    host.update_agent("parent");
    let after_stopped = drain_agent_updates(&mut rx);
    let after_stopped_ids: Vec<&str> = after_stopped
        .iter()
        .filter_map(|a| a["id"].as_str())
        .collect();
    assert_eq!(after_stopped_ids, vec!["parent", "child_prom", "child_sup"]);
    for child in &after_stopped[1..] {
        assert_eq!(
            child.pointer("/workerState/deliverable/owner"),
            Some(&json!("user"))
        );
        assert_eq!(
            child.pointer("/workerState/deliverable/actionable"),
            Some(&json!(true))
        );
    }

    host.state.agents.get_mut("parent").unwrap()["collaborationStopped"] = json!(false);
    host.state.agents.get_mut("parent").unwrap()["status"] = json!("error");
    host.state.agents.get_mut("parent").unwrap()["continueAt"] = json!("2026-12-26T12:00:00Z");
    host.update_agent("parent");
    let while_limited = drain_agent_updates(&mut rx);
    assert_eq!(while_limited.len(), 3);
    for child in &while_limited[1..] {
        assert_eq!(
            child.pointer("/workerState/deliverable/owner"),
            Some(&json!("agent"))
        );
        assert_eq!(
            child.pointer("/workerState/deliverable/actionable"),
            Some(&json!(false))
        );
    }

    host.state.agents.get_mut("parent").unwrap()["continueAt"] = Value::Null;
    host.update_agent("parent");
    let after_continue_cleared = drain_agent_updates(&mut rx);
    assert_eq!(after_continue_cleared.len(), 3);
    for child in &after_continue_cleared[1..] {
        assert_eq!(
            child.pointer("/workerState/deliverable/owner"),
            Some(&json!("user"))
        );
        assert_eq!(
            child.pointer("/workerState/deliverable/actionable"),
            Some(&json!(true))
        );
    }

    host.state.agents.get_mut("parent").unwrap()["status"] = json!("running");
    host.state.agents.get_mut("parent").unwrap()["consecutiveWorkerFailures"] = json!(2);
    host.update_agent("parent");
    let below_breaker = drain_agent_updates(&mut rx);
    assert_eq!(below_breaker.len(), 3);
    for child in &below_breaker[1..] {
        assert_eq!(
            child.pointer("/workerState/deliverable/actionable"),
            Some(&json!(false))
        );
    }

    host.state.agents.get_mut("parent").unwrap()["consecutiveWorkerFailures"] = json!(3);
    host.update_agent("parent");
    let tripped_breaker = drain_agent_updates(&mut rx);
    assert_eq!(tripped_breaker.len(), 3);
    for child in &tripped_breaker[1..] {
        assert_eq!(
            child.pointer("/workerState/deliverable/actionable"),
            Some(&json!(true))
        );
    }

    host.update_agent("parent");
    let repeat_breaker = drain_agent_updates(&mut rx);
    assert_eq!(repeat_breaker.len(), 1);
    assert_eq!(repeat_breaker[0]["id"], "parent");
}

#[test]
fn finishing_notifying_sibling_refreshes_waiting_sibling_deliverable() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "parent".into(),
        json!({
            "id": "parent",
            "provider": "claude",
            "status": "idle",
            "cwd": cwd,
            "archivedAt": Value::Null,
        }),
    );
    state.agents.insert(
        "worker_done".into(),
        make_worktree_child("worker_done", "parent", "supervised", &cwd),
    );
    state.agents.insert(
        "worker_busy".into(),
        json!({
            "id": "worker_busy",
            "provider": "codex",
            "status": "idle",
            "cwd": cwd,
            "parentAgentId": "parent",
            "archivedAt": Value::Null,
            "lineage": {
                "parentAgentId": "parent",
                "visibility": "supervised",
                "role": "reviewer",
                "isolation": "shared-readonly",
                "managedBy": "agent",
                "notifyParent": true
            }
        }),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.state.agents.get_mut("worker_busy").unwrap()["status"] = json!("running");
    let mut rx = host.events.subscribe();

    host.update_agent("worker_done");
    let before = drain_agent_updates(&mut rx);
    assert_eq!(before.len(), 1);
    assert_eq!(before[0]["id"], "worker_done");
    assert_eq!(
        before[0].pointer("/workerState/deliverable/actionable"),
        Some(&json!(false))
    );

    host.state.agents.get_mut("worker_busy").unwrap()["status"] = json!("idle");
    host.update_agent("worker_busy");
    let after = drain_agent_updates(&mut rx);
    let ids: Vec<&str> = after.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(ids, vec!["worker_busy", "worker_done"]);
    assert_eq!(
        after[1].pointer("/workerState/deliverable/actionable"),
        Some(&json!(true))
    );

    host.update_agent("worker_busy");
    let repeat = drain_agent_updates(&mut rx);
    let repeat_ids: Vec<&str> = repeat.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(repeat_ids, vec!["worker_busy"]);
}

#[test]
fn isolated_dir_child_refreshes_on_first_parent_update_and_promoted_usage_keeps_worker_state() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "parent".into(),
        json!({
            "id": "parent",
            "provider": "claude",
            "status": "idle",
            "cwd": cwd,
            "archivedAt": Value::Null,
        }),
    );
    state.agents.insert(
        "iso_child".into(),
        json!({
            "id": "iso_child",
            "provider": "codex",
            "status": "idle",
            "cwd": cwd,
            "parentAgentId": "parent",
            "archivedAt": Value::Null,
            "lineage": {
                "parentAgentId": "parent",
                "visibility": "supervised",
                "role": "worker",
                "isolation": "isolated-dir",
                "managedBy": "agent",
                "notifyParent": true,
                "artifacts": [
                    {
                        "relativePath": "out.md",
                        "sizeBytes": 64,
                        "modifiedAt": "2026-12-26T10:00:00Z"
                    }
                ]
            },
            "execution": {
                "version": 1,
                "intent": "implement",
                "profile": "isolated_write",
                "phase": "completed",
                "attempt": 1,
                "recoveryAttempts": 0,
                "recoveryLimit": 0,
                "reason": "completed",
                "owner": "agent"
            }
        }),
    );
    state.agents.insert(
        "promoted_wt".into(),
        json!({
            "id": "promoted_wt",
            "provider": "codex",
            "status": "idle",
            "cwd": cwd,
            "parentAgentId": "parent",
            "archivedAt": Value::Null,
            "lineage": {
                "parentAgentId": "parent",
                "visibility": "promoted",
                "role": "worker",
                "isolation": "worktree",
                "managedBy": "user",
                "notifyParent": false,
                "diffStat": {"files": ["src/main.rs"], "additions": 5, "deletions": 0}
            }
        }),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    let mut rx = host.events.subscribe();

    host.update_agent("parent");
    let first = drain_agent_updates(&mut rx);
    let first_ids: Vec<&str> = first.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(first_ids, vec!["parent", "iso_child", "promoted_wt"]);
    assert_eq!(
        first[1].pointer("/workerState/deliverable/kind"),
        Some(&json!("artifacts"))
    );
    assert_eq!(
        first[1].pointer("/workerState/deliverable/actionable"),
        Some(&json!(true))
    );
    assert_eq!(
        first[2].pointer("/workerState/deliverable/kind"),
        Some(&json!("worktree"))
    );
    assert_eq!(
        first[2].pointer("/workerState/deliverable/owner"),
        Some(&json!("user"))
    );
    assert_eq!(
        first[2].pointer("/workerState/deliverable/actionable"),
        Some(&json!(true))
    );

    host.update_agent("parent");
    let second = drain_agent_updates(&mut rx);
    let second_ids: Vec<&str> = second.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(second_ids, vec!["parent"]);

    host.heard("promoted_wt", Event::Usage(json!({"inputTokens": 42})));
    let usage_updates = drain_agent_updates(&mut rx);
    assert_eq!(usage_updates.len(), 1);
    assert_eq!(usage_updates[0]["id"], "promoted_wt");
    assert_eq!(
        usage_updates[0].pointer("/workerState/deliverable/kind"),
        Some(&json!("worktree"))
    );
    assert_eq!(
        usage_updates[0].pointer("/workerState/deliverable/actionable"),
        Some(&json!(true))
    );
}

#[test]
fn append_publishes_normalized_brief_delivery_and_subagent_ids_on_live_stream() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "a1".into(),
        json!({"id": "a1", "workspaceId": "w1", "provider": "claude", "cwd": "/repo", "status": "running"}),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    let mut rx = host.events.subscribe();

    host.append(
        "a1",
        json!({
            "type": "tool_call",
            "callId": "call-orch",
            "name": "mcp__aries_orch__aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "delegate", "to": "codex", "label": "Auth audit"},
                "output": {"workerId": "w1", "agent": {"id": "w1", "provider": "codex"}}
            }
        }),
    )
    .unwrap();
    host.append(
        "a1",
        json!({
            "type": "user_message",
            "source": "orchestration",
            "text": "Worker result: Auth audit (codex, completed)"
        }),
    )
    .unwrap();
    host.append(
        "a1",
        json!({
            "type": "tool_call",
            "callId": "task-1",
            "name": "Task",
            "status": "completed",
            "detail": {"type": "sub_agent", "summary": "Explore"}
        }),
    )
    .unwrap();

    let mut streamed = Vec::new();
    while let Ok(msg) = rx.try_recv() {
        let ev: Value = serde_json::from_str(msg.text.as_str()).unwrap();
        if ev["message"]["type"] == "agent_stream" {
            streamed.push(ev["message"]["payload"]["event"]["item"].clone());
        }
    }
    assert_eq!(streamed.len(), 3);
    assert_eq!(streamed[0]["detail"]["orch"]["primaryAction"], "delegate");
    assert_eq!(streamed[0]["detail"]["orch"]["workerId"], "w1");
    assert_eq!(streamed[0]["detail"]["orch"]["docked"], true);
    assert_eq!(
        streamed[1]["orchestration"]["workers"][0],
        json!({"workerId": "", "label": "Auth audit", "provider": "codex", "status": "completed"})
    );
    assert_eq!(streamed[2]["detail"]["subagentIds"], json!(["task-1"]));
}

fn drain_turn_subagent_updates(
    rx: &mut tokio::sync::broadcast::Receiver<Arc<EventFrame>>,
) -> Vec<Value> {
    let mut updates = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        let parsed: Value = serde_json::from_str(ev.text.as_str()).unwrap();
        if parsed.pointer("/message/type").and_then(Value::as_str)
            == Some("agent.turn_subagents.update")
        {
            updates.push(parsed["message"]["payload"].clone());
        }
    }
    updates
}

#[test]
fn fetch_timeline_emits_turn_subagents_and_leading_turn_key_across_pagination() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "parent".into(),
        json!({
            "id": "parent",
            "workspaceId": "ws1",
            "provider": "claude",
            "cwd": cwd,
            "status": "idle",
            "archivedAt": Value::Null,
        }),
    );
    state.agents.insert(
        "solo".into(),
        json!({
            "id": "solo",
            "workspaceId": "ws1",
            "provider": "claude",
            "cwd": cwd,
            "status": "idle",
            "archivedAt": Value::Null,
        }),
    );
    for (wid, label, turn) in [("w1", "Audit", "u:m1"), ("w2", "Patch", "u:m2")] {
        state.agents.insert(
            wid.into(),
            json!({
                "id": wid,
                "workspaceId": "ws1",
                "provider": "codex",
                "cwd": cwd,
                "parentAgentId": "parent",
                "status": "idle",
                "archivedAt": Value::Null,
                "lineage": {
                    "parentAgentId": "parent",
                    "role": "worker",
                    "visibility": "supervised",
                    "label": label,
                    "outcome": "completed",
                    "originTurnKey": turn,
                },
            }),
        );
    }

    let mut host = Host::new(home.to_owned(), state).unwrap();
    host.append(
        "parent",
        json!({"type": "user_message", "messageId": "m1", "text": "Run audit"}),
    )
    .unwrap();
    host.append(
        "parent",
        json!({
            "type": "tool_call",
            "callId": "call-w1",
            "name": "mcp__aries_orch__aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "delegate", "to": "codex", "label": "Audit"},
                "output": {"workerId": "w1", "agent": {"id": "w1", "provider": "codex"}}
            }
        }),
    )
    .unwrap();
    host.append(
        "parent",
        json!({"type": "assistant_message", "text": "Audit done"}),
    )
    .unwrap();
    host.append(
        "parent",
        json!({"type": "user_message", "messageId": "m2", "text": "Run patch", "at": "2026-12-01T10:00:00Z"}),
    )
    .unwrap();
    host.append(
        "parent",
        json!({
            "type": "tool_call",
            "callId": "call-w2",
            "name": "mcp__aries_orch__aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "delegate", "to": "codex", "label": "Patch"},
                "output": {"workerId": "w2", "agent": {"id": "w2", "provider": "codex"}}
            }
        }),
    )
    .unwrap();
    host.append(
        "parent",
        json!({"type": "assistant_message", "text": "Patch done"}),
    )
    .unwrap();
    host.append(
        "solo",
        json!({"type": "user_message", "messageId": "s1", "text": "Hello"}),
    )
    .unwrap();
    host.append("solo", json!({"type": "assistant_message", "text": "Hi"}))
        .unwrap();

    let shared: Shared = Rc::new(RefCell::new(host));

    let tail_resp = dispatch(
        &shared,
        &json!({
            "type": "fetch_agent_timeline_request",
            "requestId": "req-tail",
            "agentId": "parent",
            "direction": "tail",
            "limit": 2,
            "brief": true,
        }),
    )
    .unwrap();
    let tail = &tail_resp["message"]["payload"];
    assert_eq!(tail["hasOlder"], true);
    assert_eq!(tail["leadingTurnKey"], "u:m2");
    assert_eq!(
        tail["leadingTurnPrefix"]["startedAt"],
        "2026-12-01T10:00:00Z"
    );
    assert_eq!(tail["leadingTurnPrefix"]["steps"], 0);
    assert_eq!(tail["turnSubagents"]["parentAgentId"], "parent");
    assert_eq!(tail["turnSubagents"]["epoch"], "parent");
    assert!(tail["turnSubagents"]["turns"]["u:m2"].is_object());
    assert!(tail["turnSubagents"]["turns"].get("u:m1").is_none());
    let after = dispatch(
        &shared,
        &json!({
            "type": "fetch_agent_timeline_request",
            "requestId": "req-after-hidden",
            "agentId": "parent",
            "direction": "after",
            "cursor": tail["endCursor"],
            "leadingTurnCursor": tail["startCursor"],
            "brief": true,
        }),
    )
    .unwrap();
    let delta = &after["message"]["payload"];
    assert_eq!(delta["entries"], json!([]));
    assert_eq!(delta["refreshedTurnPrefix"], tail["leadingTurnPrefix"]);

    let tail_rev = tail["turnSubagents"]["revision"].as_u64().unwrap();
    assert!(tail_rev >= 1);

    let older_resp = dispatch(
        &shared,
        &json!({
            "type": "fetch_agent_timeline_request",
            "requestId": "req-older",
            "agentId": "parent",
            "direction": "before",
            "cursor": tail["startCursor"],
            "limit": 2,
            "brief": true,
        }),
    )
    .unwrap();
    let older = &older_resp["message"]["payload"];
    assert_eq!(older["hasOlder"], true);
    assert_eq!(older["leadingTurnKey"], "u:m1");
    assert_eq!(older["leadingTurnPrefix"]["steps"], 1);
    assert_eq!(older["leadingTurnPrefix"]["dockedSteps"], 1);
    assert!(older["turnSubagents"]["turns"]["u:m1"].is_object());
    assert_eq!(older["turnSubagents"]["revision"], tail_rev);

    let head_resp = dispatch(
        &shared,
        &json!({
            "type": "fetch_agent_timeline_request",
            "requestId": "req-head",
            "agentId": "parent",
            "direction": "before",
            "cursor": older["startCursor"],
            "limit": 10,
            "brief": true,
        }),
    )
    .unwrap();
    let head = &head_resp["message"]["payload"];
    assert_eq!(head["hasOlder"], false);
    assert!(head.get("leadingTurnKey").is_none());
    assert!(head.get("leadingTurnPrefix").is_none());
    assert!(head["turnSubagents"]["turns"]["u:m1"].is_object());

    let get1 = dispatch(
        &shared,
        &json!({
            "type": "agent.turn_subagents.get.request",
            "requestId": "req-get-1",
            "agentId": "parent",
        }),
    )
    .unwrap();
    let get2 = dispatch(
        &shared,
        &json!({
            "type": "agent.turn_subagents.get.request",
            "requestId": "req-get-2",
            "agentId": "parent",
        }),
    )
    .unwrap();
    assert_eq!(get1["message"]["type"], "agent.turn_subagents.get.response");
    let snap1 = &get1["message"]["payload"]["turnSubagents"];
    let snap2 = &get2["message"]["payload"]["turnSubagents"];
    assert_eq!(snap1, snap2);
    assert_eq!(snap1["revision"], tail_rev);
    assert!(snap1["turns"]["u:m1"].is_object());
    assert!(snap1["turns"]["u:m2"].is_object());

    let solo_resp = dispatch(
        &shared,
        &json!({
            "type": "fetch_agent_timeline_request",
            "requestId": "req-solo",
            "agentId": "solo",
            "direction": "tail",
            "limit": 10,
            "brief": true,
        }),
    )
    .unwrap();
    assert!(
        solo_resp["message"]["payload"]
            .get("turnSubagents")
            .is_none()
    );
}

#[test]
fn turn_subagents_updates_push_deduped_monotonic_revisions_across_all_choke_points() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "parent".into(),
        json!({
            "id": "parent",
            "workspaceId": "ws1",
            "provider": "claude",
            "cwd": cwd,
            "status": "idle",
            "archivedAt": Value::Null,
        }),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    let mut rx = host.events.subscribe();
    host.heard("parent", Event::Busy);
    assert!(drain_turn_subagent_updates(&mut rx).is_empty());
    let mut last_rev = 0u64;
    let assert_monotonic = |updates: &[Value], last_rev: &mut u64| {
        for update in updates {
            let rev = update["revision"].as_u64().unwrap();
            assert!(
                rev > *last_rev,
                "expected revision > {}, got {}",
                *last_rev,
                rev
            );
            *last_rev = rev;
        }
    };

    host.append(
        "parent",
        json!({"type": "user_message", "messageId": "m1", "text": "Explore repo"}),
    )
    .unwrap();
    assert!(drain_turn_subagent_updates(&mut rx).is_empty());

    host.append(
        "parent",
        json!({
            "type": "tool_call",
            "callId": "sub-1",
            "name": "Task",
            "status": "running",
            "detail": {"type": "sub_agent", "description": "Explore"}
        }),
    )
    .unwrap();
    let u1 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u1.len(), 1);
    assert_monotonic(&u1, &mut last_rev);
    assert_eq!(u1[0]["turns"]["u:m1"]["hasRunningTool"], true);

    host.append(
        "parent",
        json!({"type": "assistant_message", "text": "Streaming delta"}),
    )
    .unwrap();
    assert!(drain_turn_subagent_updates(&mut rx).is_empty());

    host.subagent(
        "parent",
        &json!({"id": "sub-1", "status": "running", "title": "Explore"}),
    );
    assert_eq!(host.state.subagents["parent"][0]["originTurnKey"], "u:m1");
    let u2 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u2.len(), 1);
    assert_monotonic(&u2, &mut last_rev);
    assert_eq!(u2[0]["live"]["phase"], "active");
    assert_eq!(u2[0]["live"]["active"][0]["childId"], "sub-1");

    host.subagent(
        "parent",
        &json!({"id": "sub-1", "status": "running", "title": "Explore"}),
    );
    assert!(drain_turn_subagent_updates(&mut rx).is_empty());

    host.append(
        "parent",
        json!({
            "type": "tool_call",
            "callId": "sub-1",
            "name": "Task",
            "status": "completed",
            "detail": {"type": "sub_agent", "description": "Explore"}
        }),
    )
    .unwrap();
    let u3 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u3.len(), 1);
    assert_monotonic(&u3, &mut last_rev);

    host.subagent(
        "parent",
        &json!({"id": "sub-1", "status": "completed", "title": "Explore"}),
    );
    let u4 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u4.len(), 1);
    assert_monotonic(&u4, &mut last_rev);
    assert_eq!(u4[0]["live"]["phase"], "synthesizing");

    host.finished("parent", &Outcome::Completed);
    let u5 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u5.len(), 1);
    assert_monotonic(&u5, &mut last_rev);
    assert_eq!(u5[0]["live"]["phase"], "settled");
    assert_eq!(u5[0]["turns"]["u:m1"]["entries"][0]["clickable"], true);
    assert_eq!(u5[0]["turns"]["u:m1"]["entries"][0]["childId"], "sub-1");

    host.append(
        "parent",
        json!({"type": "user_message", "messageId": "m2", "text": "Second turn"}),
    )
    .unwrap();
    let u6 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u6.len(), 1);
    assert_monotonic(&u6, &mut last_rev);

    host.subagent(
        "parent",
        &json!({"id": "sub-1", "status": "completed", "title": "Explore updated"}),
    );
    assert_eq!(host.state.subagents["parent"][0]["originTurnKey"], "u:m1");
    let u7 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u7.len(), 1);
    assert_monotonic(&u7, &mut last_rev);

    host.delete_provider_subagents("parent", &["sub-1".into()], false, false)
        .unwrap();
    let u8 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u8.len(), 1);
    assert_monotonic(&u8, &mut last_rev);
    assert_eq!(u8[0]["turns"]["u:m1"]["entries"][0]["clickable"], false);
    assert!(
        u8[0]["turns"]["u:m1"]["entries"][0]
            .get("childId")
            .is_none()
    );
    assert!(u8[0]["turns"]["u:m1"]["entries"][0].get("seq").is_none());

    host.state.agents.insert(
        "w1".into(),
        json!({
            "id": "w1",
            "workspaceId": "ws1",
            "provider": "codex",
            "cwd": cwd,
            "parentAgentId": "parent",
            "status": "running",
            "archivedAt": Value::Null,
            "lineage": {
                "parentAgentId": "parent",
                "role": "worker",
                "visibility": "supervised",
                "label": "Build",
                "originTurnKey": "u:m2",
            },
        }),
    );
    host.update_agent("w1");
    let u9 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u9.len(), 1);
    assert_monotonic(&u9, &mut last_rev);
    assert_eq!(u9[0]["live"]["phase"], "active");
    assert_eq!(u9[0]["live"]["runningCount"], 1);

    host.update_agent("w1");
    assert!(drain_turn_subagent_updates(&mut rx).is_empty());

    host.finished("w1", &Outcome::Completed);
    let u10 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u10.len(), 1);
    assert_monotonic(&u10, &mut last_rev);
    assert_eq!(u10[0]["live"]["runningCount"], 0);

    host.heard("parent", Event::Busy);
    let u11 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u11.len(), 1);
    assert_monotonic(&u11, &mut last_rev);
    assert_eq!(u11[0]["live"]["phase"], "synthesizing");

    host.finished("parent", &Outcome::Completed);
    let u12 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u12.len(), 1);
    assert_monotonic(&u12, &mut last_rev);
    assert_eq!(u12[0]["live"]["phase"], "settled");

    host.sessions
        .rewinds
        .insert("parent".into(), (json!("rw-1"), "m2".into(), true));
    host.heard("parent", Event::Rewound(Ok(())));
    let u13 = drain_turn_subagent_updates(&mut rx);
    assert_eq!(u13.len(), 1);
    assert_monotonic(&u13, &mut last_rev);
    assert_eq!(u13[0]["epoch"], "parent.1");
}

#[test]
fn single_agent_chat_without_subagents_emits_zero_turn_subagent_updates() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "solo".into(),
        json!({
            "id": "solo",
            "workspaceId": "ws1",
            "provider": "claude",
            "cwd": cwd,
            "status": "idle",
            "archivedAt": Value::Null,
        }),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    let mut rx = host.events.subscribe();

    host.append(
        "solo",
        json!({"type": "user_message", "messageId": "m1", "text": "Hello"}),
    )
    .unwrap();
    host.heard("solo", Event::Busy);
    host.append(
        "solo",
        json!({
            "type": "tool_call",
            "callId": "read-1",
            "name": "Read",
            "status": "completed",
            "detail": {"type": "read", "filePath": "README.md"}
        }),
    )
    .unwrap();
    host.append(
        "solo",
        json!({"type": "assistant_message", "text": "World"}),
    )
    .unwrap();
    host.finished("solo", &Outcome::Completed);
    host.update_agent("solo");
    host.sessions
        .rewinds
        .insert("solo".into(), (json!("rw-solo"), "m1".into(), true));
    host.heard("solo", Event::Rewound(Ok(())));

    assert!(drain_turn_subagent_updates(&mut rx).is_empty());
    assert!(!host.projection.turn_subagents.contains_key("solo"));

    let _ = host.turn_subagents_snapshot("solo").unwrap();
    host.append(
        "solo",
        json!({"type": "user_message", "messageId": "m2", "text": "Follow up"}),
    )
    .unwrap();
    host.append("solo", json!({"type": "assistant_message", "text": "Ok"}))
        .unwrap();
    host.finished("solo", &Outcome::Completed);
    assert!(drain_turn_subagent_updates(&mut rx).is_empty());
}

#[test]
fn lens_scopes_turn_subagents_rpc_and_events_to_owned_lent_agents() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let laptop = crate::borrow::Connection::new(Some("laptop".into()));
    let tablet = crate::borrow::Connection::new(Some("tablet".into()));
    let local = crate::borrow::Connection::new(None);

    let place_a = crate::borrow::handle(
        home,
        &json!({"type": "borrow/open", "requestId": "o1", "name": "web"}),
        &laptop,
        |_| true,
    )
    .unwrap()
    .unwrap();
    let cwd_a = place_a["message"]["payload"]["cwd"]
        .as_str()
        .unwrap()
        .to_owned();
    let place_b = crate::borrow::handle(
        home,
        &json!({"type": "borrow/open", "requestId": "o2", "name": "app"}),
        &tablet,
        |_| true,
    )
    .unwrap()
    .unwrap();
    let cwd_b = place_b["message"]["payload"]["cwd"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut state = State::default();
    state.agents.insert(
        "mine".into(),
        json!({"id": "mine", "provider": "claude", "cwd": home.join("local").display().to_string()}),
    );
    state.agents.insert(
        "lent_a".into(),
        json!({"id": "lent_a", "provider": "claude", "cwd": cwd_a}),
    );
    state.agents.insert(
        "lent_b".into(),
        json!({"id": "lent_b", "provider": "claude", "cwd": cwd_b}),
    );
    let host = Host::new(home.to_owned(), state).unwrap();
    let shared: Shared = Rc::new(RefCell::new(host));

    let ask_for = |id: &str| {
        json!({
            "type": "agent.turn_subagents.get.request",
            "requestId": "r1",
            "agentId": id,
            "extra": "ignored",
        })
    };
    let admitted = crate::lens::admit(&shared, &laptop, &ask_for("lent_a")).unwrap();
    assert_eq!(admitted["agentId"], "lent_a");
    assert!(admitted.get("extra").is_none());
    assert!(crate::lens::admit(&shared, &laptop, &ask_for("mine")).is_err());
    assert!(crate::lens::admit(&shared, &laptop, &ask_for("lent_b")).is_err());
    assert!(crate::lens::admit(&shared, &tablet, &ask_for("lent_a")).is_err());
    assert!(crate::lens::admit(&shared, &local, &ask_for("mine")).is_ok());

    let (lent_frame, mine_frame) = {
        let host = shared.borrow();
        (
            EventFrame::new(
                &host.state,
                "agent.turn_subagents.update",
                json!({"parentAgentId": "lent_a", "epoch": "lent_a", "revision": 1}),
            ),
            EventFrame::new(
                &host.state,
                "agent.turn_subagents.update",
                json!({"parentAgentId": "mine", "epoch": "mine", "revision": 1}),
            ),
        )
    };
    assert!(crate::lens::event(&shared, &laptop, &lent_frame).is_some());
    assert!(crate::lens::event(&shared, &tablet, &lent_frame).is_none());
    assert!(crate::lens::event(&shared, &local, &lent_frame).is_none());
    assert!(crate::lens::event(&shared, &local, &mine_frame).is_some());
    assert!(crate::lens::event(&shared, &laptop, &mine_frame).is_none());
    assert!(crate::lens::event(&shared, &tablet, &mine_frame).is_none());
}

#[test]
fn asked_permission_normalizes_edit_and_write_diff_details_before_storing_and_publishing() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.display().to_string();
    let mut state = State::default();
    state.agents.insert(
        "a1".into(),
        json!({
            "id": "a1",
            "workspaceId": "ws1",
            "provider": "claude",
            "cwd": cwd,
            "status": "running",
            "pendingPermissions": [],
            "archivedAt": Value::Null,
        }),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    let mut rx = host.events.subscribe();

    host.heard(
        "a1",
        Event::Asked(json!({
            "id": "perm-edit-1",
            "kind": "tool",
            "name": "Edit",
            "detail": {
                "type": "edit",
                "filePath": "/w/app.rs",
                "oldString": "ctx\nold\nend\n",
                "newString": "ctx\nnew1\nnew2\nend\n",
            }
        })),
    );

    host.heard(
        "a1",
        Event::Asked(json!({
            "id": "perm-write-1",
            "kind": "tool",
            "name": "Write",
            "detail": {
                "type": "write",
                "filePath": "/w/new.rs",
                "content": "a\nb\nc\n",
            }
        })),
    );

    let pending = host.state.agents["a1"]["pendingPermissions"]
        .as_array()
        .unwrap();
    assert_eq!(pending.len(), 2);

    let edit_detail = &pending[0]["detail"];
    assert_eq!(edit_detail["addedLines"], 2);
    assert_eq!(edit_detail["removedLines"], 1);
    assert!(edit_detail.get("oldString").is_none());
    assert!(edit_detail.get("newString").is_none());
    assert!(
        edit_detail["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-old\n+new1\n+new2\n")
    );

    let write_detail = &pending[1]["detail"];
    assert_eq!(write_detail["addedLines"], 3);
    assert_eq!(write_detail["removedLines"], 0);
    assert_eq!(write_detail["content"], "a\nb\nc\n");

    let mut asked_events = Vec::new();
    while let Ok(frame) = rx.try_recv() {
        let parsed: Value = serde_json::from_str(frame.text.as_str()).unwrap();
        if parsed.pointer("/message/type").and_then(Value::as_str) == Some("agent_stream")
            && parsed
                .pointer("/message/payload/event/type")
                .and_then(Value::as_str)
                == Some("permission_requested")
        {
            asked_events.push(parsed["message"]["payload"]["event"]["request"].clone());
        }
    }
    assert_eq!(asked_events.len(), 2);
    assert_eq!(asked_events[0]["id"], "perm-edit-1");
    assert_eq!(asked_events[0]["detail"]["addedLines"], 2);
    assert_eq!(asked_events[0]["detail"]["removedLines"], 1);
    assert!(asked_events[0]["detail"].get("oldString").is_none());
    assert!(asked_events[0]["detail"].get("newString").is_none());
    assert!(
        asked_events[0]["detail"]["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-old\n+new1\n+new2\n")
    );
    assert_eq!(asked_events[1]["id"], "perm-write-1");
    assert_eq!(asked_events[1]["detail"]["addedLines"], 3);
    assert_eq!(asked_events[1]["detail"]["removedLines"], 0);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let local = tokio::task::LocalSet::new();
    rt.block_on(local.run_until(async move {
        let shared: Shared = Rc::new(RefCell::new(host));
        let task = tokio::task::spawn_local(std::future::pending::<()>());
        let (tx, _cmd_rx) = tokio::sync::mpsc::unbounded_channel();
        shared.borrow_mut().sessions.live.insert(
            "a1".into(),
            LiveSession {
                experiments: Default::default(),
                commands: tx,
                session_commands: None,
                task,
                generation: 1,
            },
        );
        handle_event(
            &shared,
            "a1",
            1,
            Event::Asked(json!({
                "id": "perm-handle-1",
                "kind": "tool",
                "name": "Edit",
                "detail": {
                    "type": "edit",
                    "filePath": "/w/via_handle.rs",
                    "oldString": "before\n",
                    "newString": "after1\nafter2\n",
                }
            })),
        );
        let host = shared.borrow();
        let last = host.state.agents["a1"]["pendingPermissions"]
            .as_array()
            .unwrap()
            .last()
            .unwrap();
        assert_eq!(last["id"], "perm-handle-1");
        assert_eq!(last["detail"]["addedLines"], 2);
        assert_eq!(last["detail"]["removedLines"], 1);
        assert!(last["detail"].get("oldString").is_none());
        assert!(
            last["detail"]["unifiedDiff"]
                .as_str()
                .unwrap()
                .contains("-before\n+after1\n+after2\n")
        );
    }));
}

#[test]
fn append_publishes_normalized_edit_and_write_diffs_on_live_stream() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let mut state = State::default();
    state.agents.insert(
        "a1".into(),
        json!({"id": "a1", "workspaceId": "w1", "provider": "antigravity", "cwd": "/repo", "status": "running"}),
    );

    let mut host = Host::new(home.to_owned(), state).unwrap();
    let mut rx = host.events.subscribe();

    host.append(
        "a1",
        json!({
            "type": "tool_call",
            "callId": "edit-1",
            "name": "Edit",
            "status": "completed",
            "detail": {
                "type": "edit",
                "filePath": "/repo/a.rs",
                "oldString": "alpha\nbeta\n",
                "newString": "alpha\ngamma\ndelta\n"
            }
        }),
    )
    .unwrap();
    host.append(
        "a1",
        json!({
            "type": "tool_call",
            "callId": "write-1",
            "name": "Write",
            "status": "completed",
            "detail": {
                "type": "write",
                "filePath": "/repo/b.rs",
                "content": "one\ntwo\n"
            }
        }),
    )
    .unwrap();

    let mut streamed = Vec::new();
    while let Ok(frame) = rx.try_recv() {
        let ev: Value = serde_json::from_str(frame.text.as_str()).unwrap();
        if ev["message"]["type"] == "agent_stream" {
            streamed.push(ev["message"]["payload"]["event"]["item"].clone());
        }
    }
    assert_eq!(streamed.len(), 2);
    assert_eq!(streamed[0]["detail"]["addedLines"], 2);
    assert_eq!(streamed[0]["detail"]["removedLines"], 1);
    assert!(streamed[0]["detail"].get("oldString").is_none());
    assert!(streamed[0]["detail"].get("newString").is_none());
    assert!(
        streamed[0]["detail"]["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-beta\n+gamma\n+delta\n")
    );
    assert_eq!(streamed[1]["detail"]["addedLines"], 2);
    assert_eq!(streamed[1]["detail"]["removedLines"], 0);
}

#[test]
fn lens_denies_push_rpcs_and_hides_push_forgotten_from_lent_connections() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let lent = crate::borrow::Connection::new(Some("laptop".into()));
    let local = crate::borrow::Connection::new(None);
    let host = Host::new(home.to_owned(), State::default()).unwrap();
    let shared: Shared = Rc::new(RefCell::new(host));

    for request in [
        json!({
            "type": "push.register.request",
            "requestId": "r1",
            "pairing": "tok",
            "device": "dev",
            "token": "abc",
        }),
        json!({
            "type": "push.sync_auth.request",
            "requestId": "r2",
            "tokens": ["tok"],
            "gateway": "127.0.0.1:443",
            "tls": true,
        }),
        json!({
            "type": "aries.push.usage.request",
            "requestId": "r3",
            "label": "Claude",
            "percent": 80,
        }),
    ] {
        assert!(crate::lens::admit(&shared, &lent, &request).is_err());
        assert!(crate::lens::admit(&shared, &local, &request).is_ok());
    }

    let forgotten = {
        let host = shared.borrow();
        EventFrame::new(
            &host.state,
            "push.forgotten",
            json!({ "device": "dev-1", "pairing": "tok-1" }),
        )
    };
    assert!(crate::lens::event(&shared, &lent, &forgotten).is_none());
    assert!(crate::lens::event(&shared, &local, &forgotten).is_some());
}

#[tokio::test]
async fn pictures_rpcs_fallback_storage_clear_and_lens_boundaries() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("service");
    let legacy_dir = root.path().join("sent-pictures");
    let codex_home = root.path().join("codex");
    let claude_dir = root.path().join("claude");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&legacy_dir).unwrap();

    let codex_session = "22222222-3333-4444-8555-666666666666";
    let codex_day = codex_home
        .join("sessions")
        .join("2026")
        .join("01")
        .join("02");
    std::fs::create_dir_all(&codex_day).unwrap();
    std::fs::write(
        codex_day.join(format!("rollout-2026-{codex_session}.jsonl")),
        format!(
            "{}\n",
            json!({
                "payload": {
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "<image> check ui </image>"},
                        {"type": "input_image", "image_url": "data:image/png;base64,Q09ERVg="}
                    ]
                }
            })
        ),
    )
    .unwrap();

    let claude_session = "claude-pic-1";
    let claude_proj = claude_dir.join("projects").join("-tmp-proj-a");
    std::fs::create_dir_all(&claude_proj).unwrap();
    std::fs::write(
        claude_proj.join(format!("{claude_session}.jsonl")),
        format!(
            "{}\n",
            json!({
                "type": "user",
                "uuid": "claude-msg-1",
                "message": {
                    "content": [{
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/jpeg",
                            "data": "Q0xBVURF"
                        }
                    }]
                }
            })
        ),
    )
    .unwrap();

    crate::config::update(
        &home,
        &json!({
            "providers": {
                "codex": {"env": {"CODEX_HOME": codex_home}},
                "claude": {"env": {"CLAUDE_CONFIG_DIR": claude_dir}},
            }
        }),
    )
    .unwrap();

    let mut state = State::default();
    state.agents.insert(
        "agent-codex".into(),
        json!({
            "id": "agent-codex",
            "provider": "codex",
            "cwd": "/tmp/proj-codex",
            "updatedAt": "2026-01-02T00:00:00Z",
            "persistence": {"sessionId": codex_session},
        }),
    );
    state.agents.insert(
        "agent-claude".into(),
        json!({
            "id": "agent-claude",
            "provider": "claude",
            "cwd": "/tmp/proj-a",
            "updatedAt": "2026-01-01T00:00:00Z",
            "persistence": {"sessionId": claude_session},
        }),
    );
    let place_id = "0123456789abcdef0123456789abcdef";
    let borrowed_place = home.join("borrowed").join(place_id).join("repo");
    std::fs::create_dir_all(&borrowed_place).unwrap();
    std::fs::write(
        home.join("borrowed").join(format!("{place_id}.owner")),
        b"laptop",
    )
    .unwrap();
    state.agents.insert(
        "agent-lent".into(),
        json!({
            "id": "agent-lent",
            "provider": "claude",
            "cwd": borrowed_place.to_string_lossy(),
            "updatedAt": "2026-01-03T00:00:00Z",
        }),
    );

    let host = Host::new(home.clone(), state).unwrap();
    let shared: Shared = Rc::new(RefCell::new(host));

    use base64::Engine;
    let kept_a = base64::engine::general_purpose::STANDARD.encode(b"from-codex-agent");
    let kept_b = base64::engine::general_purpose::STANDARD.encode(b"from-claude-agent");
    crate::pictures::keep(
        &home,
        "agent-codex",
        "shared-msg",
        &[json!({"data": kept_a, "mimeType": "image/png"})],
    );
    crate::pictures::keep(
        &home,
        "agent-claude",
        "shared-msg",
        &[json!({"data": kept_b, "mimeType": "image/png"})],
    );
    std::fs::write(
        legacy_dir.join("legacy-only.json"),
        serde_json::to_vec(&json!(["data:image/webp;base64,TEVHQUNZ"])).unwrap(),
    )
    .unwrap();

    let from_kept = slow(
        &shared,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "p1",
            "agentId": "agent-codex",
            "messageId": "shared-msg",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        from_kept["message"]["payload"]["pictures"],
        json!([{"mimeType": "image/png", "data": kept_a}])
    );

    let from_codex_text = slow(
        &shared,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "p2",
            "agentId": "agent-codex",
            "text": "check ui",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        from_codex_text["message"]["payload"]["pictures"],
        json!([{"mimeType": "image/png", "data": "Q09ERVg="}])
    );

    let from_claude = slow(
        &shared,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "p3",
            "agentId": "agent-claude",
            "messageId": "claude-msg-1",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        from_claude["message"]["payload"]["pictures"],
        json!([{"mimeType": "image/jpeg", "data": "Q0xBVURF"}])
    );

    let from_legacy = slow(
        &shared,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "p4",
            "agentId": "agent-codex",
            "messageId": "legacy-only",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        from_legacy["message"]["payload"]["pictures"],
        json!([{"mimeType": "image/webp", "data": "TEVHQUNZ"}])
    );

    let lent_cannot_read_legacy = slow(
        &shared,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "p4b",
            "agentId": "agent-lent",
            "messageId": "legacy-only",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        lent_cannot_read_legacy["message"]["payload"]["pictures"],
        json!([])
    );

    let unknown_cannot_read_legacy = slow(
        &shared,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "p4c",
            "agentId": "does-not-exist",
            "messageId": "legacy-only",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        unknown_cannot_read_legacy["message"]["payload"]["pictures"],
        json!([])
    );

    let find_cwd_preferred = slow(
        &shared,
        &json!({
            "type": "agent.pictures.find_legacy.request",
            "requestId": "f1",
            "cwd": "/tmp/proj-a",
            "messageId": "shared-msg",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        find_cwd_preferred["message"]["payload"]["pictures"],
        json!([format!("data:image/png;base64,{kept_b}")])
    );

    let find_legacy_file = slow(
        &shared,
        &json!({
            "type": "agent.pictures.find_legacy.request",
            "requestId": "f2",
            "messageId": "legacy-only",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        find_legacy_file["message"]["payload"]["pictures"],
        json!(["data:image/webp;base64,TEVHQUNZ"])
    );

    let scoped_blocks_outside_and_legacy = slow(
        &shared,
        &json!({
            "type": "agent.pictures.find_legacy.request",
            "requestId": "f2b",
            "scopeFolder": "/tmp/proj-a",
            "messageId": "legacy-only",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        scoped_blocks_outside_and_legacy["message"]["payload"]["pictures"],
        json!([])
    );

    let scoped_blocks_other_folder_agent = slow(
        &shared,
        &json!({
            "type": "agent.pictures.find_legacy.request",
            "requestId": "f2c",
            "scopeFolder": "/tmp/proj-a",
            "text": "check ui",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        scoped_blocks_other_folder_agent["message"]["payload"]["pictures"],
        json!([])
    );

    let scoped_allows_inside_folder = slow(
        &shared,
        &json!({
            "type": "agent.pictures.find_legacy.request",
            "requestId": "f2d",
            "scopeFolder": "/tmp/proj-a",
            "messageId": "claude-msg-1",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        scoped_allows_inside_folder["message"]["payload"]["pictures"],
        json!(["data:image/jpeg;base64,Q0xBVURF"])
    );

    let find_provider = slow(
        &shared,
        &json!({
            "type": "agent.pictures.find_legacy.request",
            "requestId": "f3",
            "cwd": "/tmp/proj-codex",
            "text": "check ui",
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        find_provider["message"]["payload"]["pictures"],
        json!(["data:image/png;base64,Q09ERVg="])
    );

    let stored = slow(
        &shared,
        &json!({"type": "pictures.storage.request", "requestId": "s1"}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(stored["message"]["payload"]["count"], 3);
    assert!(stored["message"]["payload"]["bytes"].as_u64().unwrap() > 0);

    let cleared = slow(
        &shared,
        &json!({"type": "pictures.clear.request", "requestId": "c1"}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(cleared["message"]["payload"]["ok"], true);
    let stored_after = slow(
        &shared,
        &json!({"type": "pictures.storage.request", "requestId": "s2"}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(stored_after["message"]["payload"]["count"], 0);
    assert_eq!(stored_after["message"]["payload"]["bytes"], 0);

    let lent = crate::borrow::Connection::new(Some("laptop".into()));
    let local = crate::borrow::Connection::new(None);
    for request in [
        json!({"type": "pictures.storage.request", "requestId": "l1"}),
        json!({"type": "pictures.clear.request", "requestId": "l2"}),
        json!({"type": "agent.pictures.find_legacy.request", "requestId": "l3", "messageId": "m"}),
        json!({"type": "agent.history.stamps.request", "requestId": "l4", "items": []}),
        json!({"type": "usage.local.request", "requestId": "u1"}),
        json!({"type": "usage.disk.request", "requestId": "disk"}),
        json!({"type": "usage.space_limits.request", "requestId": "u2"}),
        json!({"type": "usage.space_cap.set.request", "requestId": "u3", "home": "/tmp/x", "cap": 10}),
        json!({"type": "github.run.request", "requestId": "g1", "op": "view", "repo": "a/b", "number": 1}),
        json!({"type": "provider.cli.inspect.request", "requestId": "c1", "path": "/usr/local/bin/agy"}),
        json!({"type": "provider.cli.update.request", "requestId": "c2", "path": "/usr/local/bin/agy"}),
        json!({"type": "provider.endpoint_models.request", "requestId": "c3", "base": "codex", "endpoint": "https://example.com", "key": ""}),
        json!({"type": "provider.claude.background.list.request", "requestId": "c4"}),
        json!({"type": "provider.claude.background.stop.request", "requestId": "c5", "session": "12345678"}),
    ] {
        assert!(crate::lens::admit(&shared, &lent, &request).is_err());
        assert!(crate::lens::admit(&shared, &local, &request).is_ok());
    }
    let allowed_lent = crate::lens::admit(
        &shared,
        &lent,
        &json!({
            "type": "agent.pictures.request",
            "requestId": "l5",
            "agentId": "agent-lent",
            "messageId": "m1",
        }),
    );
    assert!(allowed_lent.is_ok());
}

fn host_with_codex_rollout(home: &std::path::Path) -> (Shared, PathBuf) {
    let mut state = State::default();
    state.agents.insert(
        "test".into(),
        json!({"id":"test","provider":"codex","status":"idle","persistence":{"sessionId":"cold"},"updatedAt":"2026-06-01T00:00:00Z"}),
    );
    let root = home.join("sessions");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        home.join("config.json"),
        json!({"providers":{"codex":{"env":{"CODEX_HOME":home}}}}).to_string(),
    )
    .unwrap();
    let path = root.join("rollout-test-cold.jsonl");
    let shared = Rc::new(RefCell::new(Host::new(home.to_owned(), state).unwrap()));
    (shared, path)
}

fn completed_line(item: Value) -> String {
    format!(
        "{}\n",
        json!({"type":"event_msg","timestamp":"2026-06-02T00:00:00Z","payload":{"type":"item_completed","item":item}})
    )
}

#[tokio::test]
async fn concurrent_cold_opens_and_incremental_refresh_preserve_each_row_once() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, path) = host_with_codex_rollout(dir.path());
    let mut log = completed_line(json!({"type":"UserMessage","id":"one","content":["start"]}));
    std::fs::write(&path, &log).unwrap();
    let (a, b) = tokio::join!(
        timeline_load::warm(&shared, "test", false),
        timeline_load::warm(&shared, "test", false)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(shared.borrow().state.agents["test"]["readTo"], log.len());
    assert_eq!(shared.borrow().storage.timelines["test"].seq(), 1);
    shared.borrow_mut().state.agents.get_mut("test").unwrap()["readTo"] = Value::Null;
    log.push_str(&completed_line(
        json!({"type":"UserMessage","id":"two","content":["again"]}),
    ));
    for n in 0..515 {
        log.push_str(&completed_line(json!({"type":"CommandExecution","id":n.to_string(),"command":"echo","aggregated_output":"ok"})));
    }
    log.push_str(&completed_line(
        json!({"type":"AgentMessage","content":["done"]}),
    ));
    std::fs::write(&path, format!("{log}{{\"partial\":")).unwrap();
    let (a, b) = tokio::join!(
        history_sync::follow(&shared, "test"),
        history_sync::follow(&shared, "test")
    );
    a.unwrap();
    b.unwrap();
    let mut host = shared.borrow_mut();
    assert_eq!(host.state.agents["test"]["readTo"], log.len());
    assert_eq!(host.storage.timelines["test"].seq(), 518);
    assert_eq!(host.storage.timelines["test"].last_reply(), Some("done"));
    log.push_str(&completed_line(
        json!({"type":"AgentMessage","content":["more"]}),
    ));
    std::fs::write(&path, &log).unwrap();
    host.catch_up("test").unwrap();
    assert_eq!(host.state.agents["test"]["readTo"], log.len());
    host.evict_over_budget("", 0);
    assert_eq!(host.timeline("test").unwrap().seq(), 519);
    assert_eq!(
        host.timeline("test").unwrap().last_reply(),
        Some("done\n\nmore")
    );
    assert_eq!(
        host.timeline("test").unwrap().call("513").unwrap()["detail"]["output"],
        "ok"
    );
}

#[tokio::test]
async fn stale_cold_import_cannot_overwrite_a_replaced_session() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, path) = host_with_codex_rollout(dir.path());
    std::fs::write(
        &path,
        completed_line(json!({"type":"UserMessage","id":"one","content":["start"]})),
    )
    .unwrap();
    let replace = async {
        shared.borrow_mut().state.agents.get_mut("test").unwrap()["persistence"]["sessionId"] =
            json!("new");
    };
    let (opened, _) = tokio::join!(biased; timeline_load::warm(&shared,"test",false),replace);
    opened.unwrap();
    let host = shared.borrow();
    assert!(!host.storage.timelines.contains_key("test"));
    assert!(!dir.path().join("timelines/test.jsonl").exists());
}

#[test]
fn idle_byte_budget_evicts_the_oldest_unwatched_timeline_below_the_count_limit() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::new(dir.path().to_owned(), State::default()).unwrap();
    for id in ["watched", "older", "newer"] {
        host.state
            .agents
            .insert(id.into(), json!({"id":id,"status":"idle"}));
        host.timeline(id)
            .unwrap()
            .push(&json!({"type":"assistant_message","text":"x".repeat(8192)}));
    }
    host.watch_agents(&["watched".to_owned()]);
    let budget = host.storage.timelines["newer"].estimated_bytes();
    host.evict_over_budget("", budget);
    assert!(host.storage.timelines.contains_key("watched"));
    assert!(host.storage.timelines.contains_key("newer"));
    assert!(!host.storage.timelines.contains_key("older"));
    assert_eq!(
        host.timeline("older").unwrap().last_reply().unwrap().len(),
        8192
    );
}

#[test]
fn compacting_a_cold_log_advances_the_disk_generation() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, _) = host_with_codex_rollout(dir.path());
    let path = dir.path().join("timelines/test.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let body = (1..=70).map(|n| format!("{}\n",json!({"s":1,"e":n,"i":{"type":"tool_call","name":"shell","callId":"one","status":"completed","detail":{"type":"shell","output":n.to_string()}}}))).collect::<String>();
    std::fs::write(&path, &body).unwrap();
    let mut host = shared.borrow_mut();
    let timeline = host.timeline("test").unwrap();
    assert_eq!(timeline.call("one").unwrap()["detail"]["output"], "70");
    assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 1);
    let disk = host.storage.io_lock.lock().unwrap();
    assert!(disk.effective_timeline_gen(&path) > 0);
    assert_eq!(
        disk.effective_timeline_gen(&path),
        host.storage.timeline_io_gen.get()
    );
}

#[tokio::test]
async fn cold_loads_wait_for_the_same_agent_only() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, _) = host_with_codex_rollout(dir.path());
    let queue = shared.borrow_mut().storage.load_queue("busy");
    let _held = queue.lock().await;
    shared
        .borrow_mut()
        .state
        .agents
        .insert("busy".into(), json!({"id":"busy","status":"idle"}));
    let busy = timeline_load::warm(&shared, "busy", false);
    tokio::pin!(busy);
    let loaded = tokio::select! {
        biased;
        _ = &mut busy => false,
        result = timeline_load::warm(&shared,"test",false) => result.is_ok(),
    };
    assert!(loaded);
    assert!(!shared.borrow().storage.timelines.contains_key("busy"));
}

#[tokio::test]
async fn unchanged_archive_is_skipped_and_changed_frames_resume_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, path) = host_with_codex_rollout(dir.path());
    let path = path.with_extension("jsonl.ZST");
    let first = completed_line(json!({"type":"UserMessage","id":"one","content":["first"]}));
    let answer = completed_line(json!({"type":"AgentMessage","content":["answer"]}));
    let start = format!("{first}{answer}");
    let mut archive = zstd::encode_all(start.as_bytes(), 1).unwrap();
    std::fs::write(&path, &archive).unwrap();
    timeline_load::warm(&shared, "test", false).await.unwrap();
    let state = State::load(dir.path()).unwrap();
    assert_eq!(state.agents["test"]["readTo"], start.len());
    assert!(state.agents["test"]["readArchive"].is_string());
    drop(shared);
    let shared = Rc::new(RefCell::new(
        Host::new(dir.path().to_owned(), state).unwrap(),
    ));
    timeline_load::warm(&shared, "test", false).await.unwrap();
    let revision = shared.borrow().state.agents["test"]["readArchive"].clone();
    let unchanged = shared.borrow().storage.persist_dirty_gen.get();
    history_sync::follow_updates(&shared, "test", true)
        .await
        .unwrap();
    shared.borrow_mut().catch_up("test").unwrap();
    assert_eq!(shared.borrow().storage.persist_dirty_gen.get(), unchanged);
    let extension = completed_line(json!({"type":"AgentMessage","content":["continued"]}));
    archive.extend(zstd::encode_all(extension.as_bytes(), 1).unwrap());
    std::fs::write(&path, archive).unwrap();
    history_sync::follow_updates(&shared, "test", true)
        .await
        .unwrap();
    history_sync::follow(&shared, "test").await.unwrap();
    let host = shared.borrow();
    assert_eq!(
        host.state.agents["test"]["readTo"],
        start.len() + extension.len()
    );
    assert_ne!(host.state.agents["test"]["readArchive"], revision);
    assert_eq!(
        host.storage.timelines["test"].last_reply(),
        Some("answer\n\ncontinued")
    );
    assert_eq!(host.storage.timelines["test"].seq(), 3);
}

#[test]
fn delayed_compaction_cannot_replace_a_log_with_a_newer_flush() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, _) = host_with_codex_rollout(dir.path());
    let path = dir.path().join("timelines/test.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let line = json!({"s":1,"e":1,"i":{"type":"user_message","messageId":"u","text":"first"}});
    let original = format!("{line}\n").repeat(70);
    std::fs::write(&path, &original).unwrap();
    let prepared = crate::timeline::StagedLog::open(&path, false).unwrap();
    assert!(prepared.replaces_log());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    let mut host = shared.borrow_mut();
    host.timeline("test")
        .unwrap()
        .push(&json!({"type":"assistant_message","text":"newer"}));
    host.evict_over_budget("", 0);
    let before = std::fs::read(&path).unwrap();
    assert!(host.publish_staged(prepared, 0).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(host.timeline("test").unwrap().last_reply(), Some("newer"));
}

#[tokio::test]
async fn history_jobs_read_deferred_calls_and_dirty_artifacts() {
    let dir = tempfile::tempdir().unwrap();
    let (shared, _) = host_with_codex_rollout(dir.path());
    let saved = dir.path().join("saved.pdf");
    let unsaved = dir.path().join("pending.pdf");
    std::fs::write(&saved, "ok").unwrap();
    std::fs::write(&unsaved, "ok").unwrap();
    let command = format!("echo {} {}", saved.display(), "a".repeat(3000));
    {
        let mut host = shared.borrow_mut();
        host.state.agents.get_mut("test").unwrap()["cwd"] = json!(dir.path());
        let log = host.timeline("test").unwrap();
        log.push(&json!({"type":"tool_call","callId":"a","name":"shell","status":"completed","detail":{"type":"shell","command":command,"output":"done"}}));
        log.save().unwrap();
        log.push(&json!({"type":"assistant_message","text":unsaved}));
    }
    let tool = rpc::slow(
        &shared,
        &json!({"type":"agent.tool_call.get.request","agentId":"test","callId":"a"}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        tool["message"]["payload"]["item"]["detail"]["command"],
        command
    );
    let fork = rpc::slow(
        &shared,
        &json!({"type":"agent.fork_context.request","agentId":"test"}),
    )
    .await
    .unwrap()
    .unwrap();
    let body = std::fs::read_to_string(
        fork["message"]["payload"]["attachment"]["path"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert!(body.contains(&command));
    assert!(body.contains("pending.pdf"));
    let artifacts = artifacts_request_async(&shared, &json!({"agentId":"test"}))
        .await
        .unwrap();
    assert_eq!(artifacts["artifacts"].as_array().unwrap().len(), 2);
}
