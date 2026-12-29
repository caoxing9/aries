use super::*;

/// A Claude Code keeping its files in `dir`, a catalog of `old` in them
/// good for an hour yet, whose CLI is `script`.
#[cfg(unix)]
fn keeping_a_catalog(dir: &std::path::Path, script: &str) -> Value {
    use std::os::unix::fs::PermissionsExt;
    let catalogs = dir.join("cache/model-catalog");
    std::fs::create_dir_all(&catalogs).unwrap();
    std::fs::write(
        catalogs.join("me-cc.json"),
        json!({"version":2,"fetchedAt":1000,"staleAt":u32::MAX,
            "catalog":{"config":{"models":[{"id":"old","name":"Old"}]}}})
        .to_string(),
    )
    .unwrap();
    let cli = dir.join("claude-cli");
    std::fs::write(
        &cli,
        format!("#!/bin/sh\ncd '{}'\n{script}\n", catalogs.display()),
    )
    .unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    json!({"command":[cli],"env":{"CLAUDE_CONFIG_DIR":dir}})
}

#[cfg(unix)]
#[tokio::test]
async fn models_are_fetched_anew_though_the_catalog_is_not_stale_yet() {
    let dir = tempfile::tempdir().unwrap();
    // As Claude Code does: only one gone stale is fetched again, and it
    // stays until it is stopped.
    let settings = keeping_a_catalog(
        dir.path(),
        r#"grep -q '"staleAt":0' me-cc.json || exec sleep 30
echo '{"fetchedAt":2000,"staleAt":9000,"catalog":{"config":{"models":[{"id":"new","name":"New"}]}}}' > new
mv new me-cc.json
exec sleep 30"#,
    );
    let ids = || crate::models::list("claude", &settings)[0]["id"].clone();
    assert_eq!(ids(), "old");
    let refreshed = tokio::task::LocalSet::new()
        .run_until(refresh_models(&settings))
        .await;
    assert_eq!(refreshed, Ok(()));
    assert_eq!(ids(), "new");
}

#[cfg(unix)]
#[tokio::test]
async fn models_stay_listed_when_they_cannot_be_fetched() {
    let dir = tempfile::tempdir().unwrap();
    let settings = keeping_a_catalog(dir.path(), "exit 3");
    let started = std::time::Instant::now();
    let refreshed = tokio::task::LocalSet::new()
        .run_until(refresh_models(&settings))
        .await;
    assert!(refreshed.unwrap_err().contains("stopped before"));
    assert!(started.elapsed() < MODELS_WAIT);
    assert_eq!(crate::models::list("claude", &settings)[0]["id"], "old");
}

#[cfg(unix)]
#[tokio::test]
async fn on_a_setup_token_the_models_are_those_claude_code_answers_with() {
    let dir = tempfile::tempdir().unwrap();
    // It leaves the catalog of the sign-in before as it was.
    let mut settings = keeping_a_catalog(
        dir.path(),
        r#"read asked
echo '{"type":"control_response","response":{"subtype":"success","request_id":"hello","response":{"models":[
{"value":"default","resolvedModel":"claude-sonnet-5-6","displayName":"Default (recommended)","description":"Sonnet 5.6 · Efficient","supportedEffortLevels":["low","xhigh"]},
{"value":"sonnet","resolvedModel":"claude-sonnet-5-6","displayName":"Sonnet","description":"Sonnet 5.6 · Efficient","supportedEffortLevels":["low","xhigh"]},
{"value":"opus","resolvedModel":"claude-opus-5-6","displayName":"Opus","description":"Opus 5.6 · For complex work"},
{"value":"mine","displayName":"Mine","description":"Custom model"}]}}}' | tr -d '\n'
echo
exec sleep 30"#,
    );
    // In Claude Code's own settings, as in the provider's.
    std::fs::write(
        dir.path().join("settings.json"),
        r#"{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"sk-ant-oat01-models"}}"#,
    )
    .unwrap();
    assert!(crate::provider::local_signed_in("claude", &settings));
    let refreshed = tokio::task::LocalSet::new()
        .run_until(refresh_models(&settings))
        .await;
    assert_eq!(refreshed, Ok(()));
    let models = crate::models::list("claude", &settings);
    let listed: Vec<_> = models
        .iter()
        .map(|model| {
            (
                model["id"].as_str().unwrap(),
                model["label"].as_str().unwrap(),
                model["isDefault"] == true,
            )
        })
        .collect();
    assert_eq!(
        listed,
        [
            ("claude-sonnet-5-6", "Sonnet 5.6", true),
            ("claude-opus-5-6", "Opus 5.6", false),
            ("mine", "Mine", false),
        ]
    );
    assert_eq!(
        models[0]["thinkingOptions"],
        json!([{"id":"low","label":"Low"},{"id":"xhigh","label":"Extra high"}])
    );
    assert!(crate::models::claude_fetched(&settings) > 1000);

    // An API key goes before the token: the catalog again.
    settings["env"]["ANTHROPIC_API_KEY"] = json!("key");
    assert_eq!(crate::models::list("claude", &settings)[0]["id"], "old");
}

#[test]
fn skills_are_marked_among_claude_commands() {
    let marked = with_skills_marked(json!([
        {"name":"code-film","descriptionEnding":" (user)"},
        {"name":"dataviz","builtin":true,"menuDescription":"Chart guidance"},
        {"name":"compact","builtin":true},
    ]));
    let kinds: Vec<_> = marked
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["kind"].as_str())
        .collect();
    assert_eq!(kinds, [Some("skill"), Some("skill"), None]);
    // An older Claude Code that does not say what is built in: nothing is guessed.
    let old = with_skills_marked(json!([{"name":"compact"}]));
    assert_eq!(old[0].get("kind"), None);
}

fn test_start() -> Start {
    Start {
        family: "claude",
        cwd: "/repo".into(),
        settings: json!({}),
        session: None,
        model: Some("claude-sonnet-4-6".into()),
        thinking: None,
        mode: "plan".into(),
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
fn cli_args_use_native_fork_and_strip_write_and_shell_tools_when_readonly() {
    let mut s = test_start();
    s.fork_from = Some("parent-sid".into());
    s.fork_fallback_context = Some("portable brief".into());
    s.append_system_prompt = Some("worker hint".into());
    s.access_policy = super::super::AccessPolicy::ReadOnly;
    s.settings = json!({"disallowedTools": ["Bash", "WebFetch"]});

    let args = build_cli_args(&s);
    assert!(args.windows(2).any(|w| w == ["--resume", "parent-sid"]));
    assert!(args.contains(&"--fork-session".to_owned()));
    // Native fork keeps parent prompt cache hot by omitting --append-system-prompt.
    assert!(!args.contains(&"--append-system-prompt".to_owned()));
    // ReadOnly strips write/shell/plan-exit tools without duplicating user config.
    let disallowed: Vec<&str> = args
        .windows(2)
        .filter(|w| w[0] == "--disallowedTools")
        .map(|w| w[1].as_str())
        .collect();
    assert_eq!(disallowed.iter().filter(|t| **t == "Bash").count(), 1);
    assert!(disallowed.contains(&"WebFetch"));
    assert!(disallowed.contains(&"Edit"));
    assert!(disallowed.contains(&"Write"));
    assert!(disallowed.contains(&"ExitPlanMode"));

    // After falling back (fork_from cleared), portable context goes into --append-system-prompt
    // and additionalDirectories are forwarded via --add-dir.
    s.fork_from = None;
    s.additional_directories = vec!["/tmp/review-diffs".into()];
    let fallback_args = build_cli_args(&s);
    assert!(!fallback_args.contains(&"--fork-session".to_owned()));
    assert!(
        fallback_args
            .windows(2)
            .any(|w| w == ["--add-dir", "/tmp/review-diffs"])
    );
    let sys_idx = fallback_args
        .iter()
        .position(|a| a == "--append-system-prompt")
        .expect("append-system-prompt");
    assert!(fallback_args[sys_idx + 1].contains("worker hint"));
    assert!(fallback_args[sys_idx + 1].contains("portable brief"));

    // Non-git IsolatedDir attaches workspace_dir & board_shared_dir via --add-dir
    // while keeping CLI permission-mode at `default` so can_use_tool enforces run_dir writes.
    let mut iso = test_start();
    iso.cwd = "/home/boards/root/runs/w1".into();
    iso.mode = "acceptEdits".into();
    iso.access_policy = super::super::AccessPolicy::IsolatedDir {
        run_dir: "/home/boards/root/runs/w1".into(),
        workspace_dir: "/docs/notes".into(),
        board_shared_dir: Some("/home/boards/root/shared".into()),
        git_dir: None,
        autonomous: true,
    };
    let iso_args = build_cli_args(&iso);
    assert!(
        iso_args
            .windows(2)
            .any(|w| w == ["--permission-mode", "default"])
    );
    assert!(
        iso_args
            .windows(2)
            .any(|w| w == ["--add-dir", "/docs/notes"])
    );
    assert!(
        iso_args
            .windows(2)
            .any(|w| w == ["--add-dir", "/home/boards/root/shared"])
    );
}

#[test]
fn a_call_is_shown_by_what_its_tool_does() {
    assert_eq!(
        detail("Bash", &json!({"command":"ls"})),
        json!({"type":"shell","command":"ls"})
    );
    assert_eq!(detail("Read", &json!({"file_path":"/a"}))["filePath"], "/a");
    assert_eq!(
        detail("mcp__x__y", &json!({"a":1})),
        json!({"type":"unknown","input":{"a":1}})
    );
    let done = answered(
        detail("Bash", &json!({"command":"false"})),
        "Exit code 2\nboom",
        &Value::Null,
        true,
    );
    assert_eq!(
        (done["output"].clone(), done["exitCode"].clone()),
        (json!("Exit code 2\nboom"), json!(2))
    );
    let read = answered(
        detail("Read", &json!({"file_path":"/a"})),
        "1\thello",
        &json!({"file":{"content":"hello\n"}}),
        false,
    );
    assert_eq!(read["content"], "hello\n");
    let edit = answered(
        detail(
            "Edit",
            &json!({"file_path":"/a","old_string":"ctx\na\nend\n","new_string":"ctx\nb\nend\n"}),
        ),
        "ok",
        &json!({"structuredPatch":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["-a","+b"]}]}),
        false,
    );
    assert_eq!(edit["unifiedDiff"], "@@ -1,1 +1,1 @@\n-a\n+b\n");
    assert_eq!(
        (edit["addedLines"].clone(), edit["removedLines"].clone()),
        (json!(1), json!(1))
    );

    let running_edit = detail(
        "Edit",
        &json!({"file_path":"/a","old_string":"ctx\na\nend\n","new_string":"ctx\nb\nc\nend\n"}),
    );
    assert_eq!(
        (
            running_edit["addedLines"].clone(),
            running_edit["removedLines"].clone()
        ),
        (json!(2), json!(1))
    );

    let multi = detail(
        "MultiEdit",
        &json!({"file_path":"/a","edits":[
            {"old_string":"k1\nv1","new_string":"k1\nv2"},
            {"old_string":"k2\nv3","new_string":"k2\nv4\nv5"}
        ]}),
    );
    assert_eq!(
        (multi["addedLines"].clone(), multi["removedLines"].clone()),
        (json!(3), json!(2))
    );

    let overwrite = answered(
        detail("Write", &json!({"file_path":"/a","content":"l1\nl2\nl3\n"})),
        "ok",
        &json!({"type":"update","structuredPatch":[{"oldStart":1,"oldLines":3,"newStart":1,"newLines":3,"lines":[" l1","-old2","+l2"," l3"]}]}),
        false,
    );
    assert_eq!(
        (
            overwrite["addedLines"].clone(),
            overwrite["removedLines"].clone()
        ),
        (json!(1), json!(1))
    );
    assert!(
        overwrite["unifiedDiff"]
            .as_str()
            .unwrap()
            .contains("-old2\n+l2\n")
    );

    let noop_overwrite = answered(
        detail("Write", &json!({"file_path":"/a","content":"same\n"})),
        "ok",
        &json!({"type":"update","structuredPatch":[],"originalFile":"same\n","content":"same\n"}),
        false,
    );
    assert_eq!(
        (
            noop_overwrite["addedLines"].clone(),
            noop_overwrite["removedLines"].clone()
        ),
        (json!(0), json!(0))
    );
}

#[test]
fn an_elicitation_is_read_in_codexs_shape() {
    let asked = json!({"subtype":"elicitation","mcp_server_name":"computer-use",
        "message":"Allow ChatGPT to use Safari?","requested_schema":{"type":"object",
        "properties":{"approval":{"type":"string","enum":["once","session"]}},"required":["approval"]}});
    let params = elicitation_params(&asked);
    assert_eq!(params["mode"], "form");
    assert_eq!(
        granted_key(&params),
        ("computer-use".to_owned(), "computer-use".to_owned())
    );
    assert_eq!(
        super::super::elicitation::response(&params, Some(super::super::elicitation::Grant::Once)),
        json!({"action":"accept","content":{"approval":"once"}})
    );
}

#[test]
fn answers_are_filed_under_their_questions() {
    let input = json!({"questions":[{"question":"Which one?","header":"Pick"},{"question":"Sure?"}],
        "answers":{"Pick":"A","Sure?":"Yes","Stray":"x"}});
    assert_eq!(
        answers(input)["answers"],
        json!({"Which one?":"A","Sure?":"Yes"})
    );
}

#[test]
fn a_command_in_the_background_is_known_by_the_id_its_answer_says() {
    let words =
        "Command running in background with ID: bq5pyot0i. Output is being written to: /tmp/x";
    assert_eq!(
        TaskTracker::background_id(words, &Value::Null).as_deref(),
        Some("bq5pyot0i")
    );
    assert_eq!(
        TaskTracker::background_id("", &json!({"backgroundTaskId":"b1"})).as_deref(),
        Some("b1")
    );
    assert_eq!(TaskTracker::background_id("done", &Value::Null), None);
}

#[test]
fn long_output_is_cut_on_a_character() {
    let long = "é".repeat(diff::KEPT);
    let cut = clip(&long);
    assert!(cut.len() <= diff::KEPT + 3 && cut.ends_with('…'));
}

#[test]
fn answered_named_preserves_orch_workers_before_60kb_clip() {
    let huge = serde_json::to_string(&json!({
        "completed": [
            {
                "workerId": "w-claude-1",
                "label": "First",
                "provider": "codex",
                "status": "idle",
                "phase": "completed",
                "lastReply": "a".repeat(diff::KEPT + 10_000)
            },
            {
                "workerId": "w-claude-2",
                "label": "Second",
                "provider": "antigravity",
                "status": "idle",
                "phase": "completed",
                "lastReply": "done"
            }
        ]
    }))
    .unwrap();
    assert!(huge.len() > diff::KEPT);

    let mcp_detail = answered_named(
        "mcp__aries_orch__aries_orch",
        detail("mcp__aries_orch__aries_orch", &json!({"action": "wait"})),
        &huge,
        &Value::Null,
        false,
    );
    assert!(mcp_detail["output"].as_str().unwrap().ends_with('…'));
    assert_eq!(
        mcp_detail["orchWorkers"],
        json!([
            {
                "workerId": "w-claude-1",
                "label": "First",
                "provider": "codex",
                "status": "idle",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            },
            {
                "workerId": "w-claude-2",
                "label": "Second",
                "provider": "antigravity",
                "status": "idle",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            }
        ])
    );

    let shell_detail = answered_named(
        "Bash",
        detail(
            "Bash",
            &json!({"command": "aries worker wait w-claude-1 w-claude-2 --json"}),
        ),
        "",
        &json!({"stdout": huge, "stderr": ""}),
        false,
    );
    assert!(shell_detail["output"].as_str().unwrap().ends_with('…'));
    assert_eq!(shell_detail["orchWorkers"].as_array().unwrap().len(), 2);

    let err_payload = serde_json::to_string(&json!({
        "isError": true,
        "content": [{"type": "text", "text": "e".repeat(diff::KEPT + 5000)}]
    }))
    .unwrap();
    let err_detail = answered_named(
        "mcp__aries_orch__aries_orch",
        detail("mcp__aries_orch__aries_orch", &json!({"action": "wait"})),
        &err_payload,
        &Value::Null,
        false,
    );
    assert_eq!(err_detail["outputIsError"], json!(true));
    assert!(err_detail.get("orchWorkers").is_none());
    assert_eq!(mcp_detail["orch"]["docked"], json!(true));
    assert_eq!(mcp_detail["orch"]["workersCount"], json!(2));
    assert_eq!(shell_detail["orch"]["docked"], json!(true));
    assert_eq!(shell_detail["orch"]["workersCount"], json!(2));
    assert_eq!(err_detail["orch"]["isError"], json!(true));
    assert_eq!(err_detail["orch"]["docked"], json!(true));
}

#[test]
fn claude_sub_agent_tool_stamps_canonical_subagent_ids() {
    let task_start = crate::provider::tool(
        "toolu_task_1",
        "Task",
        "running",
        detail(
            "Task",
            &json!({"subagent_type": "Explore", "description": "Inspect router"}),
        ),
        None,
    );
    assert_eq!(task_start["detail"]["type"], "sub_agent");
    assert_eq!(task_start["detail"]["subagentIds"], json!(["toolu_task_1"]));

    let agent_done = crate::provider::tool(
        "toolu_agent_2",
        "Agent",
        "completed",
        answered_named(
            "Agent",
            detail(
                "Agent",
                &json!({"subagent_type": "general-purpose", "description": "Audit tests"}),
            ),
            "Done",
            &Value::Null,
            false,
        ),
        None,
    );
    assert_eq!(agent_done["detail"]["type"], "sub_agent");
    assert_eq!(
        agent_done["detail"]["subagentIds"],
        json!(["toolu_agent_2"])
    );

    let empty_id = crate::provider::tool(
        "   ",
        "Task",
        "running",
        detail("Task", &json!({"description": "No id"})),
        None,
    );
    assert!(empty_id["detail"].get("subagentIds").is_none());

    let shell_call = crate::provider::tool(
        "toolu_bash_1",
        "Bash",
        "running",
        detail("Bash", &json!({"command": "echo ok"})),
        None,
    );
    assert!(shell_call["detail"].get("subagentIds").is_none());
}

#[test]
fn live_mode_switch_keeps_isolated_ro_guarded_claude_in_default_cli_mode() {
    let mut isolated = Start {
        family: "claude",
        cwd: "/tmp/boards/root/runs/w1".into(),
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
        additional_directories: vec!["/tmp/workspace".into(), "/tmp/boards/root/shared".into()],
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy: crate::provider::AccessPolicy::IsolatedDir {
            run_dir: "/tmp/boards/root/runs/w1".into(),
            workspace_dir: "/tmp/workspace".into(),
            board_shared_dir: Some("/tmp/boards/root/shared".into()),
            git_dir: None,
            autonomous: false,
        },
        orchestration: crate::provider::OrchestrationPolicy::default(),
        computer: None,
        skydive: None,
    };
    assert_eq!(effective_cli_mode(&isolated), "default");

    // Simulating live `Command::Mode("acceptEdits")` must keep CLI mode in `default`
    // so edits route through `can_use_tool` instead of writing into `--add-dir`.
    isolated.sync_mode("acceptEdits");
    assert_eq!(isolated.mode, "acceptEdits");
    assert!(matches!(
        isolated.access_policy,
        crate::provider::AccessPolicy::IsolatedDir {
            autonomous: true,
            ..
        }
    ));
    assert_eq!(effective_cli_mode(&isolated), "default");

    // Live switch to `auto` also stays guarded in `default`.
    isolated.sync_mode("auto");
    assert_eq!(effective_cli_mode(&isolated), "default");

    // Live switch to `plan` passes `plan` through cleanly.
    isolated.sync_mode("plan");
    assert_eq!(effective_cli_mode(&isolated), "plan");

    // Non-isolated Standard sessions still forward `acceptEdits` directly.
    let mut standard = isolated;
    standard.access_policy = crate::provider::AccessPolicy::Standard;
    standard.sync_mode("acceptEdits");
    assert_eq!(effective_cli_mode(&standard), "acceptEdits");
}

#[test]
fn cli_args_preserve_append_system_prompt_on_fresh_and_resumed_sessions() {
    let mut fresh = test_start();
    fresh.append_system_prompt = Some("  orchestration rules  ".into());
    let fresh_args = build_cli_args(&fresh);
    assert!(
        fresh_args
            .windows(2)
            .any(|w| w == ["--append-system-prompt", "orchestration rules"])
    );

    let mut resumed = test_start();
    resumed.session = Some("existing-sid".into());
    resumed.append_system_prompt = Some("  orchestration rules  ".into());
    resumed.fork_fallback_context = Some("stale fallback brief".into());
    let resumed_args = build_cli_args(&resumed);
    assert!(
        resumed_args
            .windows(2)
            .any(|w| w == ["--resume", "existing-sid"])
    );
    assert!(!resumed_args.contains(&"--fork-session".to_owned()));
    let sys_idx = resumed_args
        .iter()
        .position(|a| a == "--append-system-prompt")
        .expect("append-system-prompt on resume");
    assert_eq!(resumed_args[sys_idx + 1], "orchestration rules");

    resumed.append_system_prompt = Some("   ".into());
    let resumed_blank = build_cli_args(&resumed);
    assert!(!resumed_blank.contains(&"--append-system-prompt".to_owned()));
}

#[test]
fn background_session_json_filtering_and_id_validation() {
    let raw = json!([
        { "kind": "background", "sessionId": "abcdef12-3456-7890" },
        { "kind": "foreground", "sessionId": "fg-session-1234" },
        { "kind": "background", "sessionId": 42 },
        { "kind": "background" },
        { "kind": "background", "sessionId": "12345678-aaaa-bbbb" },
    ])
    .to_string();
    assert_eq!(
        parse_background_sessions(&raw),
        vec!["abcdef12-3456-7890", "12345678-aaaa-bbbb"]
    );
    assert!(parse_background_sessions("not json").is_empty());
    assert!(parse_background_sessions("{}").is_empty());

    assert!(is_valid_session_id("12345678"));
    assert!(is_valid_session_id("AbCd-0123-efgh-4567"));
    assert!(is_valid_session_id(&"a".repeat(64)));
    assert!(!is_valid_session_id("1234567"));
    assert!(!is_valid_session_id(&"a".repeat(65)));
    assert!(!is_valid_session_id("bad_session"));
    assert!(!is_valid_session_id("bad/session"));
    assert!(!is_valid_session_id("bad session"));
    assert!(!is_valid_session_id("--help00"));
    assert!(!is_valid_session_id("-v123456"));
    assert!(!is_valid_session_id("-abcdef12"));
}

#[cfg(unix)]
#[tokio::test]
async fn background_sessions_deduplicate_inflight_and_stop_passes_short_prefix() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    let dir = tempfile::tempdir().unwrap();
    let calls_log = dir.path().join("calls.log");
    let stop_log = dir.path().join("stop.log");
    let fake_claude = dir.path().join("claude");
    std::fs::write(
        &fake_claude,
        format!(
            "#!/bin/sh\nif [ \"$1\" = \"agents\" ] && [ \"$2\" = \"--json\" ]; then\n  echo x >> '{}'\n  sleep 0.15\n  printf '%s' '[{{\"kind\":\"background\",\"sessionId\":\"abcdef12-3456-7890\"}},{{\"kind\":\"interactive\",\"sessionId\":\"ignore-me\"}}]'\n  exit 0\nfi\nif [ \"$1\" = \"stop\" ]; then\n  printf '%s' \"$2\" > '{}'\n  if [ \"$2\" = \"fail0000\" ]; then\n    echo 'first warning' >&2\n    echo 'session already ended' >&2\n    exit 1\n  fi\n  exit 0\nfi\nexit 2\n",
            calls_log.display(),
            stop_log.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o755)).unwrap();

    let in_flight = Arc::new(InFlightList::new());
    let (a, b, c) = tokio::join!(
        background_sessions_with(Arc::clone(&in_flight), {
            let p = fake_claude.clone();
            move || Some(p)
        }),
        background_sessions_with(Arc::clone(&in_flight), {
            let p = fake_claude.clone();
            move || Some(p)
        }),
        background_sessions_with(Arc::clone(&in_flight), {
            let p = fake_claude.clone();
            move || Some(p)
        }),
    );
    let expected = vec!["abcdef12-3456-7890".to_owned()];
    assert_eq!(a, expected);
    assert_eq!(b, expected);
    assert_eq!(c, expected);
    let count = std::fs::read_to_string(&calls_log).unwrap().lines().count();
    assert_eq!(count, 1);

    assert_eq!(
        stop_background_session_with(Some(fake_claude.clone()), "short", false).await,
        Err("Not a session".to_owned())
    );
    assert_eq!(
        stop_background_session_with(Some(fake_claude.clone()), "abcdef12-3456", true).await,
        Err("Not in tests".to_owned())
    );
    assert_eq!(
        stop_background_session_with(None, "abcdef12-3456", false).await,
        Err("Claude Code was not found".to_owned())
    );
    assert_eq!(
        stop_background_session_with(Some(fake_claude.clone()), "abcdef12-3456-7890", false).await,
        Ok(())
    );
    assert_eq!(std::fs::read_to_string(&stop_log).unwrap(), "abcdef12");
    assert_eq!(
        stop_background_session_with(Some(fake_claude), "fail0000-rest", false).await,
        Err("session already ended".to_owned())
    );
}
