use super::*;

fn test_caller(agent_id: &str, project_key: &str, role: Role) -> Caller {
    Caller {
        agent_id: agent_id.into(),
        workspace_id: None,
        cwd: Some("/tmp/acme/app".into()),
        title: "Review PR #412".into(),
        provider: "codex".into(),
        project: Project {
            key: project_key.into(),
            root: None,
        },
        automation_id: None,
        role,
    }
}

#[test]
fn atomic_json_round_trip_and_project_scoped_dedupe_suppression() {
    let dir = tempfile::tempdir().unwrap();
    let proj_a = test_caller("agent-a", "github.com/acme/app", Role::Full);
    let proj_b = test_caller("agent-b", "github.com/acme/other", Role::Full);
    let req = json!({
        "title": "删掉旧鉴权兼容代码",
        "summary": "PR #412 · auth/legacy_token.ts:88",
        "who": "吴诺",
        "project": "spoofed/other",
        "dedupeKey": "pr-compat:acme/app#412:auth/legacy_token.ts",
        "remindInDays": 7,
        "action": {"kind": "start_agent", "label": "转入对话", "prompt": "check", "cwd": "/evil/path"},
    });
    let (mut item, status) = propose_item(dir.path(), &proj_a, &req).unwrap();
    assert_eq!(status, "created");
    assert_eq!(item.status, TodoStatus::Proposed);
    assert_eq!(item.revision, 1);
    assert_eq!(item.project.as_deref(), Some("github.com/acme/app"));
    // StartAgent cwd comes strictly from verified caller state, never from request.
    match &item.action {
        TodoAction::StartAgent { cwd, .. } => assert_eq!(cwd.as_deref(), Some("/tmp/acme/app")),
        other => panic!("unexpected action: {other:?}"),
    }

    let (dup, status2) = propose_item(dir.path(), &proj_a, &req).unwrap();
    assert_eq!(status2, "duplicate");
    assert_eq!(dup.id, item.id);

    let (other_proj, status_b) = propose_item(dir.path(), &proj_b, &req).unwrap();
    assert_eq!(status_b, "created");
    assert_ne!(other_proj.id, item.id);

    item.status = TodoStatus::Dismissed;
    save(dir.path(), &mut item).unwrap();
    assert_eq!(item.revision, 2);
    let (_, status3) = propose_item(dir.path(), &proj_a, &req).unwrap();
    assert_eq!(status3, "suppressed");

    let ro = test_caller("agent-ro", "github.com/acme/app", Role::ReadOnly);
    assert!(propose_item(dir.path(), &ro, &req).is_err());
}

#[test]
fn proposal_rate_cap_limits_noisy_runs() {
    let dir = tempfile::tempdir().unwrap();
    let who = test_caller("agent-noisy", "github.com/acme/app", Role::Full);
    for i in 0..PROPOSALS_PER_HOUR {
        let (_, st) = propose_item(
            dir.path(),
            &who,
            &json!({"title": format!("Item {i}"), "dedupeKey": format!("k{i}")}),
        )
        .unwrap();
        assert_eq!(st, "created");
    }
    let err = propose_item(
        dir.path(),
        &who,
        &json!({"title": "Too many", "dedupeKey": "k-extra"}),
    )
    .unwrap_err();
    assert!(err.contains("Proposal cap"), "{err}");
}

#[test]
fn orphaned_checking_and_executing_items_recover_safely() {
    let dir = tempfile::tempdir().unwrap();
    let at = now_ms();
    let mut stuck_check = TodoItem {
        schema_version: 1,
        revision: 0,
        id: "td_stuck_check".into(),
        title: "Stuck check".into(),
        summary: String::new(),
        status: TodoStatus::Checking,
        kind: "pr_compat".into(),
        project: None,
        who: None,
        origin: TodoOrigin::default(),
        ref_info: None,
        schedule: TodoSchedule {
            remind_at: Some(at - 5_000),
            quiet_hours: false,
            bypass_quiet_once: false,
            defer_count: 0,
        },
        check: TodoCheck::None,
        action: TodoAction::None,
        resolution: None,
        dedupe_key: None,
        created_at: at - 120_000,
        updated_at: at - 120_000,
        due_at: None,
        completed_at: None,
        expires_at: None,
    };
    save(dir.path(), &mut stuck_check).unwrap();

    let mut stuck_exec = TodoItem {
        id: "td_stuck_exec".into(),
        status: TodoStatus::Executing,
        ..stuck_check.clone()
    };
    save(dir.path(), &mut stuck_exec).unwrap();

    assert!(recover_orphaned_checks(dir.path()));
    let healed_check = load_one(dir.path(), "td_stuck_check").unwrap();
    assert_eq!(healed_check.status, TodoStatus::Due);

    // Interrupted external execution transitions to Done/uncertain, NEVER back to Due.
    let healed_exec = load_one(dir.path(), "td_stuck_exec").unwrap();
    assert_eq!(healed_exec.status, TodoStatus::Done);
    assert_eq!(
        healed_exec.resolution.as_ref().map(|r| r.kind.as_str()),
        Some("uncertain")
    );
}

#[test]
fn confirm_tokens_are_single_use_and_revision_bound() {
    let dir = tempfile::tempdir().unwrap();
    let who = test_caller("agent-c", "github.com/acme/app", Role::Full);
    let (item, _) = propose_item(dir.path(), &who, &json!({"title": "Send DM"})).unwrap();
    let preview = ActionPreview {
        channel: "飞书".into(),
        destination: "吴诺 (ou_uno)".into(),
        target_kind: Some("--open-id".into()),
        target_value: Some("ou_uno".into()),
        text: "hi".into(),
    };
    let tok = record_confirm("sess_1", &item, preview.clone(), None, now_ms());
    let rec = take_confirm("sess_1", &tok, now_ms()).unwrap();
    assert_eq!(rec.item_id, item.id);
    assert_eq!(rec.expected_revision, item.revision);
    assert_eq!(rec.preview, preview);
    // Single-use: second consume fails.
    assert!(take_confirm("sess_1", &tok, now_ms()).is_err());
}

#[test]
fn server_side_undo_validates_revision_and_cannot_replay() {
    let dir = tempfile::tempdir().unwrap();
    let who = test_caller("agent-u", "github.com/acme/app", Role::Full);
    let (mut item, _) = propose_item(dir.path(), &who, &json!({"title": "Undo me"})).unwrap();
    let prev = item.clone();
    item.status = TodoStatus::Dismissed;
    save(dir.path(), &mut item).unwrap();
    let token = record_undo(&prev, item.revision, now_ms());
    let rec = take_undo(&token, now_ms()).unwrap();
    assert_eq!(rec.expected_revision, item.revision);
    assert_eq!(rec.snapshot.status, TodoStatus::Proposed);
    assert!(take_undo(&token, now_ms()).is_err());
}

#[test]
fn quiet_hours_pushes_late_night_and_weekend_to_weekday_morning() {
    let sat = Local
        .with_ymd_and_hms(2026, 12, 19, 14, 0, 0)
        .earliest()
        .unwrap();
    assert!(is_quiet_hours(sat.timestamp_millis()));
    let shifted = Local
        .timestamp_millis_opt(adjust_for_quiet_hours(sat.timestamp_millis()))
        .single()
        .unwrap();
    assert_eq!(shifted.weekday(), Weekday::Mon);
    assert_eq!((shifted.hour(), shifted.minute()), (9, 30));

    let wed = Local
        .with_ymd_and_hms(2026, 12, 16, 11, 0, 0)
        .earliest()
        .unwrap();
    assert!(!is_quiet_hours(wed.timestamp_millis()));
    assert_eq!(
        adjust_for_quiet_hours(wed.timestamp_millis()),
        wed.timestamp_millis()
    );
}

#[test]
fn check_outcome_transitions_cover_resolved_waiting_still_open() {
    let at = now_ms();
    let mut item = TodoItem {
        schema_version: 1,
        revision: 1,
        id: "td_test1".into(),
        title: "Compat".into(),
        summary: String::new(),
        status: TodoStatus::Checking,
        kind: "pr_compat".into(),
        project: None,
        who: None,
        origin: TodoOrigin::default(),
        ref_info: None,
        schedule: TodoSchedule {
            bypass_quiet_once: true,
            ..TodoSchedule::default()
        },
        check: TodoCheck::Mock {
            outcome: "resolved".into(),
            message: "Removed in commit abc123".into(),
            last_checked_at: None,
            last_outcome: None,
            last_message: None,
        },
        action: TodoAction::None,
        resolution: None,
        dedupe_key: None,
        created_at: at,
        updated_at: at,
        due_at: None,
        completed_at: None,
        expires_at: None,
    };

    apply_check_outcome(
        &mut item,
        &CheckOutcome {
            outcome: "waiting".into(),
            message: "PR still open".into(),
        },
        true,
        at,
    );
    assert_eq!(item.status, TodoStatus::Scheduled);
    assert!(!item.schedule.bypass_quiet_once);
    assert!(item.schedule.quiet_hours);
    assert!(item.schedule.remind_at.unwrap() >= at + WAITING_DEFER_MS);

    apply_check_outcome(
        &mut item,
        &CheckOutcome {
            outcome: "still_open".into(),
            message: "Still present on main".into(),
        },
        true,
        at,
    );
    assert_eq!(item.status, TodoStatus::Due);

    apply_check_outcome(
        &mut item,
        &CheckOutcome {
            outcome: "resolved".into(),
            message: "Cleaned up".into(),
        },
        true,
        at,
    );
    assert_eq!(item.status, TodoStatus::AutoResolved);
    assert_eq!(item.resolution.as_ref().unwrap().seal, "已自清");
}

#[test]
fn only_exact_managed_aries_todo_tools_match() {
    for name in [
        "mcp__aries_todo__todo_propose",
        "mcp__plugin_aries-todo_aries_todo__todo_resolve",
        "aries_todo/todo_list",
        "aries_todo.todo_propose",
        "aries-todo.todo_list",
    ] {
        assert!(is_todo_tool(name), "{name}");
    }
    assert!(is_readonly_todo_tool("mcp__aries_todo__todo_list"));
    assert!(!is_readonly_todo_tool("mcp__aries_todo__todo_propose"));
    for name in [
        "todo_list",
        "todo_propose",
        "mcp__evil_aries_todo_proxy__todo_propose",
        "other_server__todo_propose",
        "bash",
    ] {
        assert!(!is_todo_tool(name), "{name}");
    }
}

#[test]
fn strip_internal_fields_hides_todo_token() {
    let mut agent = json!({"id": "a1", "todoToken": "secret_tok", "memoryToken": "m"});
    crate::orchestration::strip_internal_fields(&mut agent);
    assert!(agent.get("todoToken").is_none());
    assert!(agent.get("memoryToken").is_none());
}

#[test]
fn disabled_by_default_unless_enabled_in_config() {
    assert!(!enabled(&json!({})));
    assert!(!enabled(&json!({"todo": {}})));
    assert!(!enabled(&json!({"todo": {"enabled": false}})));
    assert!(enabled(&json!({"todo": {"enabled": true}})));
}

#[test]
fn mcp_tools_schema_is_compact() {
    let serialized = serde_json::to_string(&mcp_tools()).unwrap();
    assert!(
        serialized.len() < 1500,
        "MCP tool schema unexpectedly large: {} bytes",
        serialized.len()
    );
}

#[test]
fn confirm_tokens_are_session_scoped_and_purged_on_disconnect() {
    let now = now_ms();
    let item = TodoItem {
        schema_version: SCHEMA_VERSION,
        revision: 3,
        id: "td_session_test".into(),
        title: "Remind author".into(),
        summary: String::new(),
        status: TodoStatus::Due,
        kind: "pr_compat".into(),
        project: Some("repo".into()),
        who: None,
        origin: TodoOrigin::default(),
        ref_info: None,
        schedule: TodoSchedule::default(),
        check: TodoCheck::None,
        action: TodoAction::None,
        resolution: None,
        dedupe_key: None,
        created_at: now,
        updated_at: now,
        due_at: Some(now),
        completed_at: None,
        expires_at: None,
    };
    let preview = ActionPreview {
        channel: "飞书".into(),
        destination: "吴思远 (ou_123)".into(),
        target_kind: Some("--open-id".into()),
        target_value: Some("ou_123".into()),
        text: "方便看下 PR #42 兼容代码吗？".into(),
    };

    let tok_a = record_confirm("sess_a", &item, preview.clone(), None, now);
    // Wrong session cannot consume tok_a (and does not destroy it).
    assert!(take_confirm("sess_b", &tok_a, now).is_err());
    // Correct session consumes it once; replay fails.
    assert!(take_confirm("sess_a", &tok_a, now).is_ok());
    assert!(take_confirm("sess_a", &tok_a, now).is_err());

    // Disconnect clears all pending confirm tokens for that session only.
    let tok_a2 = record_confirm("sess_a", &item, preview.clone(), None, now);
    let tok_b = record_confirm("sess_b", &item, preview, None, now);
    clear_session_confirms("sess_a");
    assert!(take_confirm("sess_a", &tok_a2, now).is_err());
    assert!(take_confirm("sess_b", &tok_b, now).is_ok());
}

#[test]
fn delivery_idempotency_key_is_stable_across_retries_and_bounded() {
    let p1 = ActionPreview {
        channel: "飞书".into(),
        destination: "吴思远 (ou_123)".into(),
        target_kind: Some("--open-id".into()),
        target_value: Some("ou_123".into()),
        text: "请清理旧鉴权兼容代码".into(),
    };
    let k1 = delivery_idempotency_key("td_abc", &p1);
    let k2 = delivery_idempotency_key("td_abc", &p1);
    assert_eq!(k1, k2);
    assert!(k1.len() <= 50 && k1.starts_with("atd_"));

    let mut p_changed = p1.clone();
    p_changed.text = "换一句提醒".into();
    assert_ne!(k1, delivery_idempotency_key("td_abc", &p_changed));
}

#[test]
fn oversized_todo_file_is_rejected_and_skipped_on_load() {
    let dir = tempfile::tempdir().unwrap();
    let who = test_caller("agent-cap", "github.com/acme/app", Role::Full);
    let (good, _) = propose_item(dir.path(), &who, &json!({"title": "Normal todo"})).unwrap();

    let bloated_path = super::dir(dir.path()).join("td_bloated.json");
    let payload = vec![b' '; (MAX_TODO_FILE_BYTES + 1024) as usize];
    fs::write(&bloated_path, payload).unwrap();

    let err = load_one(dir.path(), "td_bloated").unwrap_err();
    assert!(err.contains("size limit"), "unexpected error: {err}");

    let loaded = load_all(dir.path());
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].id, good.id);
}

#[tokio::test]
async fn tick_prunes_old_terminal_items_and_coalesces_todo_updates() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            fs::write(
                home.join("config.json"),
                json!({"todo": {"enabled": true}}).to_string(),
            )
            .unwrap();

            // Install a minimal plugin with a fast todoCheck returning "resolved".
            let plugin_dir = home.join("plugins/fast-check");
            fs::create_dir_all(plugin_dir.join(".aries-plugin")).unwrap();
            fs::write(
                plugin_dir.join(".aries-plugin/plugin.json"),
                json!({
                    "id": "fast-check",
                    "name": "Fast Check",
                    "todoChecks": {
                        "ping": {
                            "label": "Ping",
                            "command": "printf '{\"outcome\":\"resolved\",\"message\":\"done\"}\\n'"
                        }
                    }
                })
                .to_string(),
            )
            .unwrap();

            let at = now_ms();
            let make_item = |id: &str, status: TodoStatus, updated_at: i64| TodoItem {
                schema_version: SCHEMA_VERSION,
                revision: 0,
                id: id.into(),
                title: id.into(),
                summary: String::new(),
                status,
                kind: "pr_compat".into(),
                project: None,
                who: None,
                origin: TodoOrigin::default(),
                ref_info: None,
                schedule: TodoSchedule {
                    remind_at: Some(at - 1_000),
                    quiet_hours: false,
                    bypass_quiet_once: false,
                    defer_count: 0,
                },
                check: TodoCheck::None,
                action: TodoAction::None,
                resolution: None,
                dedupe_key: None,
                created_at: updated_at,
                updated_at,
                due_at: None,
                completed_at: None,
                expires_at: None,
            };

            // Old (> 90d) Expired should be pruned; recent Dismissed must remain.
            let mut old_expired = make_item(
                "td_old_exp",
                TodoStatus::Expired,
                at - TERMINAL_PRUNE_AGE_MS - 60_000,
            );
            save(home, &mut old_expired).unwrap();
            let mut recent_dismissed =
                make_item("td_recent_dis", TodoStatus::Dismissed, at - 60_000);
            save(home, &mut recent_dismissed).unwrap();

            // Orphaned Checking should recover in the same single scan.
            let mut orphaned = make_item("td_orphan", TodoStatus::Checking, at - 120_000);
            save(home, &mut orphaned).unwrap();

            // 6 checkable scheduled items to verify bounded batch + coalesced todo_update.
            for i in 0..6 {
                let mut item =
                    make_item(&format!("td_chk_{i}"), TodoStatus::Scheduled, at - 10_000);
                item.check = TodoCheck::Plugin {
                    plugin_id: "fast-check".into(),
                    check_id: "ping".into(),
                    params: json!({}),
                    last_checked_at: None,
                    last_outcome: None,
                    last_message: None,
                    fail_count: 0,
                };
                save(home, &mut item).unwrap();
            }

            let shared = std::rc::Rc::new(RefCell::new(
                crate::host::Host::new(home.to_owned(), crate::state::State::default()).unwrap(),
            ));
            let mut rx = shared.borrow().events.subscribe();

            tick(&shared);

            // Wait for the spawned bounded check batch to settle.
            let mut updates = 0usize;
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                let all_done = (0..6).all(|i| {
                    load_one(home, &format!("td_chk_{i}"))
                        .is_ok_and(|it| it.status == TodoStatus::AutoResolved)
                });
                while let Ok(ev) = rx.try_recv() {
                    if ev.kind == "todo_update" {
                        updates += 1;
                    }
                }
                if all_done && updates >= 2 {
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "timed out waiting for todo tick checks (updates={updates})"
                );
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            while let Ok(ev) = rx.try_recv() {
                if ev.kind == "todo_update" {
                    updates += 1;
                }
            }

            // Coalesced: 1 for initial scan + 1 after bounded batch finishes (never 7+).
            assert_eq!(
                updates, 2,
                "expected 2 coalesced todo_update events, got {updates}"
            );
            assert!(
                load_one(home, "td_old_exp").is_err(),
                "old expired todo should be pruned"
            );
            assert!(
                load_one(home, "td_recent_dis").is_ok(),
                "recent dismissed todo must be kept"
            );
            assert_eq!(load_one(home, "td_orphan").unwrap().status, TodoStatus::Due);
        })
        .await;
}
