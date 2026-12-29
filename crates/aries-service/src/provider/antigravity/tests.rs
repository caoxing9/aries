use super::*;

#[test]
fn a_sign_in_link_is_google_s_coming_back_to_this_host() {
    let link = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=x&state=s%201x&redirect_uri=http%3A%2F%2F127.0.0.1%3A47123%2F&scope=a+b";
    assert_eq!(sign_in_link(link), None, "a state with a space");
    let link = link.replace("s%201x", "s1");
    let pending = sign_in_link(&link).unwrap();
    assert_eq!(
        pending,
        Pending::Loopback {
            redirect: "http://127.0.0.1:47123/".into(),
            state: "s1".into()
        }
    );
    for wrong in [
        link.replace("accounts.google.com", "accounts.example.com"),
        link.replace("accounts.google.com", "u@accounts.google.com"),
        link.replace("response_type=code", "response_type=token"),
        link.replace("127.0.0.1%3A47123", "evil.example%3A47123"),
        link.replace("47123", "80"),
        format!("{link}&state=s2"),
        format!("{link}#x"),
    ] {
        assert_eq!(sign_in_link(&wrong), None, "{wrong}");
    }
}

#[test]
fn a_code_sign_in_link_matches_agy_login_and_accepts_code_or_url() {
    let link = "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=login-state";
    let pending = code_sign_in_link(link).unwrap();
    assert_eq!(
        pending,
        Pending::Code {
            redirect: "https://antigravity.google/oauth-callback".into(),
            state: "login-state".into(),
        }
    );
    assert_eq!(sign_in_link(link), None, "code link is not loopback");
    for wrong in [
        link.replace("antigravity.google", "antigravity.google.example.invalid"),
        link.replace("/o/oauth2/auth", "/o/oauth2/v2/auth"),
        link.replace("accounts.google.com", "user@accounts.google.com"),
        format!("{link}#frag"),
    ] {
        assert_eq!(code_sign_in_link(&wrong), None, "{wrong}");
    }
    let page = "https://antigravity.google/oauth-callback?state=login-state&code=4%2F0Ab-c";
    assert_eq!(
        reply_for(&pending, " 4/0Ab-code_1.x~ "),
        Ok("4/0Ab-code_1.x~".to_owned())
    );
    assert_eq!(reply_for(&pending, page), Ok(page.to_owned()));
    for invalid in [
        "",
        "4/0Ab code",
        "4/0Ab\nsecond line",
        &page.replace("login-state", "other-state"),
        &page.replace("antigravity.google", "evil.example"),
        &page.replace("&code=4%2F0Ab-c", ""),
        &format!("{page}&code=again"),
    ] {
        assert!(reply_for(&pending, invalid).is_err(), "{invalid}");
    }
}

#[test]
fn a_pasted_reply_is_this_sign_in_s() {
    let pending = Pending::Loopback {
        redirect: "http://127.0.0.1:47123/".into(),
        state: "s1".into(),
    };
    let reply = "http://127.0.0.1:47123/?state=s1&code=4%2F0abc&scope=x&iss=https%3A%2F%2Faccounts.google.com";
    assert_eq!(
        reply_for(&pending, &format!(" {reply} ")),
        Ok(reply.to_owned())
    );
    assert!(
        reply_for(
            &pending,
            "http://127.0.0.1:47123/?state=s1&error=access_denied"
        )
        .is_ok()
    );
    for wrong in [
        "http://127.0.0.1:47123/?state=s2&code=c",
        "http://127.0.0.1:47124/?state=s1&code=c",
        "http://127.0.0.1:47123/x?state=s1&code=c",
        "http://127.0.0.1:47123/?state=s1",
        "http://127.0.0.1:47123/?state=s1&code=c&error=e",
        "http://127.0.0.1:47123/?state=s1&code=c&iss=https%3A%2F%2Fevil.example",
        "http://127.0.0.1:47123/?state=s1&code=c&iss=https%3A%2F%2Faccounts.google.com&iss=https%3A%2F%2Faccounts.google.com",
        "https://example.com/?state=s1&code=c",
    ] {
        assert!(reply_for(&pending, wrong).is_err(), "{wrong}");
    }
}

#[test]
fn only_versions_from_1_5_1_below_2_are_driven() {
    for version in ["1.5.1", "1.5.14", "agy_acp_server_1.6.0", "1.9.0-rc1"] {
        assert!(supported(version), "{version}");
    }
    for version in ["1.5.0", "1.4.9", "2.0.0", "", "unknown"] {
        assert!(!supported(version), "{version}");
    }
}

#[test]
fn the_sign_in_is_named_by_the_settings_else_by_the_key_they_give() {
    assert_eq!(method(&json!({})), "oauth-personal");
    assert_eq!(
        method(&json!({"env":{"GEMINI_API_KEY":"k"}})),
        "gemini-api-key"
    );
    assert_eq!(
        method(&json!({"env":{"GOOGLE_API_KEY":"k"}})),
        "agent-platform"
    );
    assert_eq!(
        method(&json!({"authMethod":"oauth-business","env":{"GEMINI_API_KEY":"k"}})),
        "oauth-business"
    );
    assert_eq!(method(&json!({"authMethod":"made-up"})), "oauth-personal");
}

#[test]
fn its_settings_say_how_it_signs_in_and_never_a_credential() {
    let said = profile_settings(
        &json!({"env":{"GEMINI_API_KEY":"secret"},"gcp":{"project":"p","location":"l"}}),
        "gemini-api-key",
    );
    assert_eq!(
        said,
        json!({"auth":{"type":"gemini-api-key"},"gcp":{"project":"p","location":"l"}})
    );
    assert!(!said.to_string().contains("secret"));
}

#[test]
fn oauth_personal_sets_ssh_connection_and_disables_auto_update() {
    let personal = environment(
        Path::new("/h"),
        Path::new("/h/runs/1"),
        Path::new("/h/browser"),
        "oauth-personal",
    );
    fn get<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
        env.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
    assert_eq!(get(&personal, "GEMINI_HOME"), Some("/h"));
    assert_eq!(get(&personal, "AGY_ACP_FORCE_FILE_STORAGE"), Some("1"));
    assert_eq!(
        get(&personal, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
        Some("1")
    );
    assert_eq!(get(&personal, "AGY_CLI_DISABLE_AUTO_UPDATE"), Some("true"));
    assert_eq!(get(&personal, "TMPDIR"), Some("/h/runs/1"));
    assert_eq!(get(&personal, "BROWSER"), Some("/h/browser"));
    assert!(get(&personal, "SSH_CONNECTION").is_some());

    // Only `oauth-personal` has `--login` and forces per-profile file storage.
    for other in ["oauth-business", "gemini-api-key", "agent-platform"] {
        let env = environment(
            Path::new("/h"),
            Path::new("/h/runs/1"),
            Path::new("/h/browser"),
            other,
        );
        assert_eq!(get(&env, "SSH_CONNECTION"), None, "{other}");
        assert_eq!(
            get(&env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
            None,
            "{other}"
        );
        assert_eq!(
            get(&env, "AGY_CLI_DISABLE_AUTO_UPDATE"),
            Some("true"),
            "{other}"
        );
    }
}

#[test]
fn sanitized_settings_keeps_only_the_active_methods_credential() {
    let raw = json!({
        "env": {
            "GEMINI_HOME": "/h",
            "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "0",
            "GEMINI_API_KEY": "g-key",
            "GOOGLE_API_KEY": "v-key",
            "CUSTOM": "keep"
        }
    });
    assert_eq!(
        sanitized_settings(&raw, "oauth-personal")["env"],
        json!({"CUSTOM": "keep"})
    );
    assert_eq!(
        sanitized_settings(&raw, "gemini-api-key")["env"],
        json!({"GEMINI_API_KEY": "g-key", "CUSTOM": "keep"})
    );
    assert_eq!(
        sanitized_settings(&raw, "agent-platform")["env"],
        json!({"GOOGLE_API_KEY": "v-key", "CUSTOM": "keep"})
    );
}

#[test]
fn auth_status_tracks_verified_unchecked_and_signed_out_per_method() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
    let initial = auth_status(&settings);
    assert_eq!(
        (&initial["loggedIn"], &initial["authStatus"]),
        (&json!(false), &json!("unknown"))
    );
    let app = dir.path().join(APP_DATA);
    std::fs::create_dir_all(&app).unwrap();
    // Token files (both 1.5 and legacy) count as authenticated.
    std::fs::write(app.join("antigravity-oauth-token"), "{}").unwrap();
    assert_eq!(auth_status(&settings)["authStatus"], "authenticated");
    std::fs::remove_file(app.join("antigravity-oauth-token")).unwrap();
    std::fs::write(app.join("acp_token.json"), "{}").unwrap();
    assert_eq!(auth_status(&settings)["authStatus"], "authenticated");
    std::fs::remove_file(app.join("acp_token.json")).unwrap();
    // Empty token files do not count as authenticated.
    std::fs::write(app.join("antigravity-oauth-token"), "").unwrap();
    assert_eq!(auth_status(&settings)["authStatus"], "unknown");
    std::fs::remove_file(app.join("antigravity-oauth-token")).unwrap();
    // Legacy Keychain-era `oauth-personal` marker with no local token file
    // requires signing in again into isolated file storage.
    save_auth_state(dir.path(), "oauth-personal", "authenticated");
    assert_eq!(
        (
            &auth_status(&settings)["loggedIn"],
            &auth_status(&settings)["authStatus"]
        ),
        (&json!(false), &json!("unauthenticated"))
    );
    // Explicit sign-out wins even when a stale token file exists.
    std::fs::write(app.join("antigravity-oauth-token"), "{}").unwrap();
    save_auth_state(dir.path(), "oauth-personal", "unauthenticated");
    assert_eq!(
        (
            &auth_status(&settings)["loggedIn"],
            &auth_status(&settings)["authStatus"]
        ),
        (&json!(false), &json!("unauthenticated"))
    );
    std::fs::remove_file(app.join("antigravity-oauth-token")).unwrap();
    // `oauth-business` may store credentials in the OS keyring without a local token file.
    let business = json!({"authMethod":"oauth-business","env":{"GEMINI_HOME":dir.path()}});
    assert_eq!(auth_status(&business)["authStatus"], "unknown");
    save_auth_state(dir.path(), "oauth-business", "authenticated");
    assert_eq!(
        (
            &auth_status(&business)["loggedIn"],
            &auth_status(&business)["authStatus"]
        ),
        (&json!(true), &json!("authenticated"))
    );
    save_auth_state(dir.path(), "oauth-business", "unauthenticated");
    assert_eq!(
        (
            &auth_status(&business)["loggedIn"],
            &auth_status(&business)["authStatus"]
        ),
        (&json!(false), &json!("unauthenticated"))
    );
    // Switching authMethod ignores another method's marker.
    let key_missing = json!({"authMethod":"gemini-api-key","env":{"GEMINI_HOME":dir.path()}});
    assert_eq!(auth_status(&key_missing)["authStatus"], "unauthenticated");
    let key_present = json!({"authMethod":"gemini-api-key","env":{"GEMINI_HOME":dir.path(),"GEMINI_API_KEY":"k"}});
    assert_eq!(auth_status(&key_present)["authStatus"], "unknown");
    save_auth_state(dir.path(), "gemini-api-key", "authenticated");
    assert_eq!(auth_status(&key_present)["authStatus"], "authenticated");
}

#[cfg(unix)]
#[test]
fn global_gemini_rules_and_skills_link_into_profile_without_replacing_own() {
    let root = tempfile::tempdir().unwrap();
    let user_gemini = root.path().join("home/.gemini");
    let profile = root.path().join("profile");
    std::fs::create_dir_all(user_gemini.join("config/skills/review")).unwrap();
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(user_gemini.join("AGENTS.md"), "global").unwrap();
    std::fs::write(user_gemini.join("GEMINI.md"), "global-g").unwrap();
    std::fs::write(user_gemini.join("config/skills.json"), "{}").unwrap();
    // Profile owns its own GEMINI.md; empty skills placeholder is replaced.
    std::fs::write(profile.join("GEMINI.md"), "own").unwrap();
    std::fs::create_dir_all(profile.join("config/skills")).unwrap();

    link_user_config(&profile, &user_gemini);
    assert_eq!(
        std::fs::read_link(profile.join("AGENTS.md")).unwrap(),
        user_gemini.join("AGENTS.md")
    );
    assert_eq!(
        std::fs::read_to_string(profile.join("GEMINI.md")).unwrap(),
        "own"
    );
    assert_eq!(
        std::fs::read_link(profile.join("config/skills")).unwrap(),
        user_gemini.join("config/skills")
    );
    assert_eq!(
        std::fs::read_link(profile.join("config/skills.json")).unwrap(),
        user_gemini.join("config/skills.json")
    );
    // Removing target cleans up the dangling symlink on next prepare.
    std::fs::remove_file(user_gemini.join("AGENTS.md")).unwrap();
    link_user_config(&profile, &user_gemini);
    assert!(profile.join("AGENTS.md").symlink_metadata().is_err());
}

#[test]
fn a_mode_it_lacks_is_its_default() {
    let offered = ["default".to_owned(), "plan".to_owned()];
    assert_eq!(agent_mode("plan", &offered), "plan");
    assert_eq!(agent_mode("auto", &offered), "default");
    assert_eq!(agent_mode("bypassPermissions", &offered), "default");
    assert_eq!(agent_mode("plan", &["architect".to_owned()]), "architect");
}

#[test]
fn what_is_answered_here_is_what_the_mode_lets_through() {
    let read = json!({"kind":"read"});
    let edit_in = json!({"kind":"edit","locations":[{"path":"/w/a.rs"}]});
    let edit_extra = json!({"kind":"edit","locations":[{"path":"/extra/b.rs"}]});
    let edit_out = json!({"kind":"edit","locations":[{"path":"/etc/hosts"}]});
    let sneaking = json!({"kind":"edit","locations":[{"path":"/w/../etc/hosts"}]});
    let command = json!({"kind":"execute"});
    let extra = vec!["/extra".to_owned()];
    assert!(answered("default", &read, "/w", &[]));
    assert!(!answered("default", &edit_in, "/w", &[]));
    assert!(answered("acceptEdits", &edit_in, "/w", &[]));
    assert!(!answered("acceptEdits", &edit_extra, "/w", &[]));
    assert!(answered("acceptEdits", &edit_extra, "/w", &extra));
    assert!(!answered("acceptEdits", &edit_out, "/w", &extra));
    assert!(!answered("acceptEdits", &sneaking, "/w", &extra));
    assert!(!answered("acceptEdits", &command, "/w", &[]));
    assert!(answered("bypassPermissions", &command, "/w", &[]));
    assert!(!answered("auto", &command, "/w", &[]));
}

#[test]
fn the_models_are_the_session_s_model_option_with_its_thinking_levels() {
    let opened = json!({"configOptions":[
        {"id":"model","category":"model","type":"select","currentValue":"gemini-3-pro",
         "options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"},{"value":"claude-sonnet","name":"Claude Sonnet"}]},
        {"id":"effort","category":"thought_level","type":"select","currentValue":"high",
         "options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]}]});
    let models = offered_models(&opened);
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["isDefault"], true);
    assert_eq!(models[1]["label"], "Claude Sonnet");
    assert_eq!(models[0]["thinkingOptions"][1]["id"], "high");
    assert!(models[1]["thinkingOptions"].is_null());
    assert_eq!(models[0]["defaultThinkingOptionId"], "high");
    let listed = json!({"models":{"currentModelId":"m2","availableModels":[{"modelId":"m1","name":"One"},{"modelId":"m2"}]}});
    let models = offered_models(&listed);
    assert_eq!(
        (models[1]["id"].as_str(), models[1]["isDefault"].as_bool()),
        (Some("m2"), Some(true))
    );
}

fn test_agent(emit: Emit) -> Antigravity {
    // Point at a unique non-existent temp path so unit tests never read or
    // overwrite the developer's real `~/.aries/providers/antigravity/default`.
    let isolated = std::env::temp_dir().join(format!(
        "aries-antigravity-test-unused-{}",
        crate::state::id()
    ));
    let mut turn = TurnState::new();
    turn.busy = true;
    turn.prompts = 1;
    let mut choices = SessionChoices::new();
    choices.ready = true;
    Antigravity {
        start: Start {
            family: "antigravity",
            cwd: "/w".into(),
            settings: json!({"env": {"GEMINI_HOME": isolated.display().to_string()}}),
            session: Some("s1".into()),
            model: None,
            thinking: None,
            mode: "default".into(),
            cost: 0.0,
            env: Vec::new(),
            plugins: Vec::new(),
            record: None,
            append_system_prompt: None,
            additional_directories: Vec::new(),
            features: Value::Null,
            fork_from: None,
            fork_fallback_context: None,
            access_policy: super::super::AccessPolicy::Standard,
            orchestration: super::super::OrchestrationPolicy::default(),
            computer: None,
            skydive: None,
        },
        outdated: Default::default(),
        emit,
        compaction: Default::default(),
        transport: AcpTransport::new(Some("s1".into())),
        turn,
        choices,
        tools: ToolTracker::new(),
        subagents: SubagentTracker::new(),
        asks: PendingAsks::new(),
    }
}

#[test]
fn synthetic_network_warning_reply_becomes_transient_network_failure() {
    let events = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Event>::new()));
    let sink = events.clone();
    let mut agent = test_agent(Box::new(move |event| sink.borrow_mut().push(event)));
    agent.update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "messageId": "m1",
        "content": {"type": "text", "text": "⚠ There was a network issue "}
    }));
    agent.update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "messageId": "m1",
        "content": {"type": "text", "text": "connecting to the server, please try again."}
    }));
    // Still buffered — no synthetic assistant_message emitted.
    assert!(events.borrow().is_empty());
    agent.idle();
    let captured = events.borrow();
    assert_eq!(captured.len(), 1);
    match &captured[0] {
        Event::Idle(Outcome::Failed { kind, message }) => {
            assert_eq!(*kind, FailureKind::TransientNetwork);
            assert_eq!(
                message,
                "There was a network issue connecting to the server, please try again."
            );
        }
        other => panic!(
            "expected transient network Idle failure, got {:?}",
            std::mem::discriminant(other)
        ),
    }
}

#[test]
fn normal_warning_reply_is_flushed_as_assistant_message() {
    let events = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Event>::new()));
    let sink = events.clone();
    let mut agent = test_agent(Box::new(move |event| sink.borrow_mut().push(event)));
    agent.update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "messageId": "m1",
        "content": {"type": "text", "text": "⚠ Note: check your migration before deploying."}
    }));
    agent.idle();
    let captured = events.borrow();
    assert_eq!(captured.len(), 2);
    assert!(matches!(&captured[0], Event::Item(item) if item["type"] == "assistant_message"));
    assert!(matches!(&captured[1], Event::Idle(Outcome::Completed)));
}

#[test]
fn update_steps_emits_once_per_change_and_keeps_status() {
    let emitted = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink = emitted.clone();
    let mut agent = test_agent(Box::new(move |event| {
        if let Event::Item(item) = event {
            sink.borrow_mut().push(item);
        }
    }));

    // `tool_call` before `rawInput` arrives: emits neither a tool row nor an empty todo.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "c1",
        "title": "default_api:update_steps",
        "status": "pending"
    }));
    assert!(emitted.borrow().is_empty());

    // `tool_call_update` carries the steps: emits once with `tasks: true` and `status`.
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "c1",
        "status": "in_progress",
        "rawInput": {"steps": [
            {"title": "Rebase", "status": "done"},
            {"title": "Open PR", "status": "in_progress"},
            {"title": "Merge", "status": "pending"}
        ]}
    }));
    // Completion update for the same call does not emit a duplicate todo.
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "c1",
        "status": "completed",
        "content": [{"type": "content", "content": {"type": "text", "text": "OK"}}]
    }));
    // A duplicate `plan` notification with the same entries is also ignored.
    agent.update(&json!({
        "sessionUpdate": "plan",
        "entries": [
            {"content": "Rebase", "status": "completed"},
            {"content": "Open PR", "status": "in_progress"},
            {"content": "Merge", "status": "pending"}
        ]
    }));
    assert_eq!(emitted.borrow().len(), 1);
    assert_eq!(
        emitted.borrow()[0],
        json!({
            "type": "todo",
            "tasks": true,
            "items": [
                {"text": "Rebase", "completed": true, "status": "completed"},
                {"text": "Open PR", "completed": false, "status": "in_progress"},
                {"text": "Merge", "completed": false, "status": "pending"}
            ]
        })
    );

    // A later `update_steps` call with changed progress emits once (not twice).
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "c2",
        "title": "default_api:update_steps",
        "status": "pending",
        "rawInput": {"steps": [
            {"title": "Rebase", "status": "done"},
            {"title": "Open PR", "status": "done"},
            {"title": "Merge", "status": "done"}
        ]}
    }));
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "c2",
        "status": "completed"
    }));
    assert_eq!(emitted.borrow().len(), 2);
    assert_eq!(emitted.borrow()[1]["items"][2]["completed"], true);

    // Next turn clears `last_todo`, so even an identical list emits for the new turn.
    agent.begin();
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "c3",
        "title": "update_steps",
        "rawInput": {"steps": [
            {"title": "Rebase", "status": "done"},
            {"title": "Open PR", "status": "done"},
            {"title": "Merge", "status": "done"}
        ]}
    }));
    assert_eq!(emitted.borrow().len(), 3);
}

#[test]
fn elicitation_form_maps_acp_schema_and_answers_back_to_typed_content() {
    let params = json!({
        "sessionId": "s1",
        "mode": "form",
        "message": "Clarify details",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "q10": {
                    "type": "string",
                    "title": "Extra note"
                },
                "q2": {
                    "type": "array",
                    "title": "Pick targets",
                    "items": {
                        "anyOf": [
                            {"const": "mac", "title": "Mac, desktop"},
                            {"const": "ios", "title": "iPhone"}
                        ]
                    }
                },
                "q1": {
                    "type": "string",
                    "title": "Display style",
                    "oneOf": [
                        {"const": "top", "title": "Top bar"},
                        {"const": "bottom", "title": "Bottom footer"}
                    ],
                    "default": "top"
                },
                "confirm": {
                    "type": "boolean",
                    "title": "Include backend?",
                    "default": true
                },
                "gap": {
                    "type": "integer",
                    "title": "Minutes"
                }
            },
            "required": ["q1", "q2"]
        }
    });
    let (title, questions, fields) = elicitation_form(&params);
    assert_eq!(title, "Clarify details");
    let list = questions.as_array().unwrap();
    // Required keys come first in `required` order, then remaining in natural order (`confirm`, `gap`, `q10`).
    let ids: Vec<_> = list.iter().map(|q| q["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["q1", "q2", "confirm", "gap", "q10"]);
    assert_eq!(list[0]["default"], "Top bar");
    assert_eq!(list[0]["required"], true);
    assert_eq!(list[0]["allowOther"], false);
    assert_eq!(list[1]["multiSelect"], true);
    assert_eq!(list[2]["default"], "Yes");
    assert_eq!(list[2]["required"], false);
    assert_eq!(list[4]["allowOther"], true);

    let content = elicitation_content(
        &fields,
        &json!({
            "behavior": "allow",
            "updatedInput": {
                "values": {
                    "q1": "Top bar",
                    "q2": ["Mac, desktop", "iPhone"],
                    "confirm": "Yes",
                    "gap": "5",
                    "q10": ""
                }
            }
        }),
    );
    assert_eq!(
        content,
        json!({
            "q1": "top",
            "q2": ["mac", "ios"],
            "confirm": true,
            "gap": 5
        })
    );
}

#[test]
fn ask_question_tool_call_normalizes_and_tracks_pending_question() {
    let emitted = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink = emitted.clone();
    let mut agent = test_agent(Box::new(move |event| {
        if let Event::Item(item) = event {
            sink.borrow_mut().push(item);
        }
    }));

    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_q1",
        "title": "Run ask_question",
        "status": "in_progress",
        "rawInput": {
            "questions": [
                {"question": "Pick one?", "options": ["Opt A", "Opt B"], "is_multi_select": false},
                {"question": "Pick many?", "options": ["X", "Y"], "is_multi_select": true}
            ]
        }
    }));
    assert_eq!(
        agent.tools.pending_question_call.as_deref(),
        Some("call_q1")
    );
    assert_eq!(emitted.borrow().len(), 1);
    assert_eq!(emitted.borrow()[0]["name"], "Ask question");
    assert_eq!(emitted.borrow()[0]["detail"]["type"], "plain_text");

    let (questions, meta) = ask_question_items(&agent.tools.calls["call_q1"]);
    assert_eq!(questions[0]["multiSelect"], false);
    assert_eq!(questions[0]["options"][0]["label"], "Opt A");
    assert_eq!(questions[1]["multiSelect"], true);

    let reply = format_question_reply(
        &meta,
        &json!({"updatedInput":{"values":{"q1":"Opt A","q2":["X","Y"]}}}),
    );
    assert_eq!(reply, "1. Pick one?: Opt A\n2. Pick many?: X, Y");

    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "call_q1",
        "status": "completed"
    }));
    assert_eq!(agent.tools.pending_question_call, None);
}

#[test]
fn background_work_promotes_only_backgrounded_daemons_and_schedules() {
    let backgrounds = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink = backgrounds.clone();
    let mut agent = test_agent(Box::new(move |event| {
        if let Event::Background(list) = event {
            sink.borrow_mut().push(list);
        }
    }));

    // 1. A synchronous foreground command never flashes BackgroundWorkLine.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "sync1",
        "kind": "execute",
        "title": "git status",
        "status": "in_progress",
        "rawInput": {"CommandLine": "git status"}
    }));
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "sync1",
        "status": "completed"
    }));
    assert!(backgrounds.borrow().is_empty());

    // 2. A command still `in_progress` when the model emits a reply chunk
    //    is promoted to background work (like `gh pr checks --watch`) and cleared on completion.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "watch1",
        "kind": "execute",
        "title": "gh pr checks 194 --watch",
        "status": "in_progress",
        "rawInput": {
            "CommandLine": "gh pr checks 194 --watch",
            "toolSummary": "Watch PR 194 CI checks"
        }
    }));
    assert!(backgrounds.borrow().is_empty());
    agent.update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "messageId": "m1",
        "content": {"type": "text", "text": "Monitoring CI in background."}
    }));
    assert_eq!(backgrounds.borrow().len(), 1);
    assert_eq!(
        backgrounds.borrow()[0],
        json!([{
            "id": "watch1",
            "kind": "local_bash",
            "description": "Watch PR 194 CI checks",
            "command": "gh pr checks 194 --watch",
            "canStop": false
        }])
    );
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "watch1",
        "status": "completed"
    }));
    assert_eq!(backgrounds.borrow().len(), 2);
    assert_eq!(backgrounds.borrow()[1], json!([]));

    // 3. A daemon command and a schedule immediately appear and survive `idle(Completed)`.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "dev1",
        "kind": "execute",
        "title": "npm run dev",
        "status": "in_progress",
        "rawInput": {"CommandLine": "npm run dev", "IsDaemon": true}
    }));
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "sched1",
        "kind": "other",
        "title": "Run schedule",
        "status": "in_progress",
        "rawInput": {"Prompt": "Check deployment status"}
    }));
    assert_eq!(agent.tools.background, vec!["dev1", "sched1"]);
    agent.turn.prompts = 0;
    agent.idle();
    // Normal `end_turn` preserves active background work and keeps the process alive.
    assert_eq!(agent.tools.background, vec!["dev1", "sched1"]);
    assert_eq!(
        backgrounds.borrow().last().unwrap(),
        &json!([
            {
                "id": "dev1",
                "kind": "local_bash",
                "description": "npm run dev",
                "command": "npm run dev",
                "canStop": false
            },
            {
                "id": "sched1",
                "kind": "schedule",
                "description": "Check deployment status",
                "canStop": false
            }
        ])
    );

    // 4. Closing the process clears background work.
    agent.close();
    assert!(agent.tools.background.is_empty());
    assert_eq!(backgrounds.borrow().last().unwrap(), &json!([]));
}

#[test]
fn detached_wakeup_starts_busy_and_schedules_settle_on_usage_update() {
    let states = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink = states.clone();
    let mut agent = test_agent(Box::new(move |event| match event {
        Event::Busy => sink.borrow_mut().push("busy"),
        Event::Idle(_) => sink.borrow_mut().push("idle"),
        _ => {}
    }));
    agent.turn.busy = false;
    agent.turn.prompts = 0;

    // Pre-existing background command finishing alone does not flip to busy.
    agent.tools.calls.insert(
        "dev1".into(),
        json!({"kind":"execute","title":"npm run dev","status":"in_progress","rawInput":{"IsDaemon":true}}),
    );
    agent.tools.call_order.push("dev1".into());
    agent.tools.track_background("dev1", &mut agent.emit);
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "dev1",
        "status": "completed"
    }));
    assert!(!agent.turn.busy);
    assert!(agent.tools.background.is_empty());
    assert!(states.borrow().is_empty());

    // When the model wakes up with no open prompt, the agent enters a detached busy turn.
    agent.update(&json!({
        "sessionUpdate": "agent_message_chunk",
        "messageId": "wake1",
        "content": {"type": "text", "text": "Dev server stopped."}
    }));
    assert!(agent.turn.busy);
    assert!(agent.turn.detached);
    assert!(agent.turn.detached_idle.is_some());
    assert_eq!(*states.borrow(), vec!["busy"]);

    // A new foreground tool call pauses detached auto-idle until it completes.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "check1",
        "kind": "read",
        "title": "Read log",
        "status": "in_progress"
    }));
    assert!(agent.turn.detached_idle.is_none());
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "check1",
        "status": "completed"
    }));
    assert!(agent.turn.detached_idle.is_some());

    // `usage_update` schedules the short settle timer.
    agent.update(&json!({
        "sessionUpdate": "usage_update",
        "used": 1000,
        "size": 100000
    }));
    assert!(agent.turn.detached_idle.is_some());

    // Settling ends the detached turn cleanly.
    agent.idle();
    assert!(!agent.turn.busy);
    assert!(!agent.turn.detached);
    assert_eq!(*states.borrow(), vec!["busy", "idle"]);
}

#[test]
fn replayed_compactions_wait_for_a_result_without_showing_a_live_spinner() {
    let mut replay = SessionReplay::default();
    let chunk = json!({"sessionUpdate":"compaction_summary_chunk","compactionId":"one",
        "content":{"type":"text","text":"summary"}});
    replay.apply(&chunk);
    replay.apply(
        &json!({"sessionUpdate":"compaction_update","compactionId":"two","status":"in_progress"}),
    );
    replay.apply(
        &json!({"sessionUpdate":"compaction_update","compactionId":"one","status":"completed"}),
    );
    replay.apply(&chunk);
    assert_eq!(replay.items.len(), 2);
    assert_eq!(replay.items[0]["status"], "completed");
    assert_eq!(replay.items[1]["status"], "unconfirmed");
    assert!(replay.items[0].get("content").is_none());
}

#[test]
fn available_commands_update_normalizes_and_merges_native_shortcuts() {
    let cmds = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink = cmds.clone();
    let mut agent = test_agent(Box::new(move |event| {
        if let Event::SessionCommands(list) = event {
            sink.borrow_mut().push(list);
        }
    }));
    agent.update(&json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            {"name": "/plan", "description": "Plan first", "input": {"hint": "<task>"}},
            {"name": "swarm", "description": "Run a swarm"},
            {"name": "PLAN", "description": "Duplicate ignored"},
            {"name": "model", "description": "Pick a model"}
        ]
    }));
    assert_eq!(cmds.borrow().len(), 1);
    let list = cmds.borrow()[0]
        .as_ref()
        .unwrap()
        .as_array()
        .unwrap()
        .clone();
    let names: Vec<&str> = list.iter().filter_map(|c| c["name"].as_str()).collect();
    assert_eq!(
        names,
        [
            "plan",
            "swarm",
            "model",
            "permissions",
            "mcp",
            "new",
            "resume",
            "status",
            "memory"
        ]
    );
    assert_eq!(list[0]["argumentHint"], "<task>");
    assert_eq!(list[2]["description"], "Pick a model");
    agent.close();
    assert!(matches!(cmds.borrow().last(), Some(None)));
}

#[test]
fn invoke_subagent_and_swarm_track_subagents_and_sync_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let subs = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let items = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let s_sink = subs.clone();
    let i_sink = items.clone();
    let mut agent = test_agent(Box::new(move |event| match event {
        Event::Subagent(v) => s_sink.borrow_mut().push(v),
        Event::Item(v) => i_sink.borrow_mut().push(v),
        _ => {}
    }));
    agent.start.settings = json!({"env": {"GEMINI_HOME": dir.path()}});

    let sub_cid = "94bf1a09-a58e-4669-b9d5-23407369b217";
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_sub1",
        "title": "default_api:invoke_subagent",
        "status": "in_progress",
        "rawInput": {
            "TypeName": "research",
            "Role": "Mobile UI Inspector",
            "Prompt": "Check mobile subagent UI",
            "Model": "flash"
        }
    }));
    assert_eq!(
        items.borrow().last().unwrap()["detail"]["type"],
        "sub_agent"
    );
    assert_eq!(
        items.borrow().last().unwrap()["detail"]["subagentIds"],
        json!(["call_sub1"])
    );
    assert_eq!(subs.borrow().last().unwrap()["id"], "call_sub1");
    assert_eq!(
        subs.borrow().last().unwrap()["title"],
        "Mobile UI Inspector"
    );
    assert_eq!(
        subs.borrow().last().unwrap()["subtitle"],
        "research · flash"
    );
    assert_eq!(subs.borrow().last().unwrap()["status"], "running");

    // Completing `invoke_subagent` records `conversationId` and keeps subagent `running`.
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "call_sub1",
        "status": "completed",
        "content": [{"type": "content", "content": {"type": "text", "text": format!(
            "Created the following subagent:\n{{\n  \"conversationId\": \"{sub_cid}\"\n}}"
        )}}]
    }));
    assert_eq!(subs.borrow().last().unwrap()["conversationId"], sub_cid);
    assert_eq!(subs.borrow().last().unwrap()["status"], "running");
    assert_eq!(
        items.borrow().last().unwrap()["detail"]["subagentIds"],
        json!(["call_sub1"])
    );

    // Writing a finished transcript transitions the subagent to `completed` on poll.
    let log_dir = dir
        .path()
        .join("antigravity-acp/brain")
        .join(sub_cid)
        .join(".system_generated/logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    std::fs::write(
        log_dir.join("transcript.jsonl"),
        format!(
            "{}\n",
            json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","content":"All done."})
        ),
    )
    .unwrap();
    agent.poll_subagents();
    assert_eq!(subs.borrow().last().unwrap()["status"], "completed");

    // `send_message` wakes the subagent back to `running`, and `manage_subagents(kill)` cancels it.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_msg1",
        "title": "default_api:send_message",
        "status": "completed",
        "rawInput": {"Recipient": sub_cid, "Message": "Check one more file"}
    }));
    assert_eq!(subs.borrow().last().unwrap()["status"], "running");

    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_kill1",
        "title": "default_api:manage_subagents",
        "status": "completed",
        "rawInput": {"Action": "kill", "ConversationIds": [sub_cid]}
    }));
    assert_eq!(subs.borrow().last().unwrap()["status"], "canceled");

    // `swarm(action="add")` tracks multiple workers, `model` updates subtitle, `status` syncs states, `kill` cancels.
    let w1_cid = "11111111-2222-3333-4444-555555555555";
    let w2_cid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_sw1",
        "title": "default_api:swarm",
        "status": "completed",
        "rawInput": {
            "action": "add",
            "name": "fix",
            "brief": "Repair failing tests",
            "tasks": ["Fix parser tests", "Fix router tests"]
        },
        "content": [{"type":"content","content":{"type":"text","text": format!(
            "@fix-1 ({w1_cid})\n@fix-2 ({w2_cid})"
        )}}]
    }));
    assert_eq!(
        items.borrow().last().unwrap()["detail"]["type"],
        "sub_agent"
    );
    assert_eq!(
        items.borrow().last().unwrap()["detail"]["subagentIds"],
        json!(["call_sw1:fix-1", "call_sw1:fix-2"])
    );
    assert_eq!(
        agent.subagents.subagents["call_sw1:fix-1"]
            .conversation_id
            .as_deref(),
        Some(w1_cid)
    );
    assert_eq!(
        agent.subagents.subagents["call_sw1:fix-2"]
            .conversation_id
            .as_deref(),
        Some(w2_cid)
    );

    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_sw2",
        "title": "default_api:swarm",
        "status": "completed",
        "rawInput": {"action": "status"},
        "content": [{"type":"content","content":{"type":"text","text": "@fix-1: waiting\n@fix-2: working"}}]
    }));
    assert_eq!(
        agent.subagents.subagents["call_sw1:fix-1"].status,
        "completed"
    );
    assert_eq!(
        agent.subagents.subagents["call_sw1:fix-2"].status,
        "running"
    );

    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_sw3",
        "title": "default_api:swarm",
        "status": "completed",
        "rawInput": {"action": "kill", "name": "fix-2"}
    }));
    assert_eq!(
        agent.subagents.subagents["call_sw1:fix-2"].status,
        "canceled"
    );
}

#[test]
fn session_open_params_attaches_extra_system_prompt_and_additional_dirs() {
    let plain = session_open_params(json!({"cwd":"/w","mcpServers":[]}), None, &[]);
    assert!(plain.get("_meta").is_none());
    assert!(plain.get("additionalDirectories").is_none());

    let blank = session_open_params(
        json!({"cwd":"/w","mcpServers":[]}),
        Some("   "),
        &["  ".into()],
    );
    assert!(blank.get("_meta").is_none());
    assert!(blank.get("additionalDirectories").is_none());

    let with_both = session_open_params(
        json!({"cwd":"/w","mcpServers":[]}),
        Some("  Answer in Chinese.  "),
        &["/extra/a".into(), "/extra/b".into()],
    );
    assert_eq!(
        with_both.pointer("/_meta/antigravity/systemPrompt/append"),
        Some(&json!("Answer in Chinese."))
    );
    assert_eq!(
        with_both["additionalDirectories"],
        json!(["/extra/a", "/extra/b"])
    );
}

#[test]
fn fallback_prompt_prefixes_preserve_root_system_prompt_when_meta_append_unavailable() {
    assert_eq!(
        fallback_prompt_prefix(true, Some("root hint"), Some("brief")),
        None
    );
    assert_eq!(
        fallback_prompt_prefix(false, Some("  root hint  "), None).as_deref(),
        Some("root hint")
    );
    assert_eq!(
        fallback_prompt_prefix(false, Some("root hint"), Some("brief")).as_deref(),
        Some("root hint\n\nbrief")
    );
    assert_eq!(fallback_prompt_prefix(false, Some("   "), None), None);

    assert_eq!(
        resume_fallback_prompt_prefix(true, Some("root hint"), Some("earlier")).as_deref(),
        Some("earlier")
    );
    assert_eq!(
        resume_fallback_prompt_prefix(false, Some("root hint"), None).as_deref(),
        Some("root hint")
    );
    assert_eq!(
        resume_fallback_prompt_prefix(false, Some("root hint"), Some("earlier")).as_deref(),
        Some("root hint\n\nearlier")
    );
}

#[test]
fn live_mode_config_and_title_updates_sync_without_clobbering_host_modes() {
    use std::cell::RefCell;
    use std::rc::Rc;

    let modes = Rc::new(RefCell::new(Vec::<String>::new()));
    let models = Rc::new(RefCell::new(Vec::<String>::new()));
    let thinkings = Rc::new(RefCell::new(Vec::<String>::new()));
    let titles = Rc::new(RefCell::new(Vec::<String>::new()));
    let (m1, m2, m3, m4) = (
        modes.clone(),
        models.clone(),
        thinkings.clone(),
        titles.clone(),
    );
    let mut agent = test_agent(Box::new(move |event| match event {
        Event::Mode(v) => m1.borrow_mut().push(v),
        Event::Model(v) => m2.borrow_mut().push(v),
        Event::Thinking(v) => m3.borrow_mut().push(v),
        Event::Title(v) => m4.borrow_mut().push(v),
        _ => {}
    }));
    agent.choices.modes = vec!["default".into(), "plan".into(), "auto".into()];
    agent.start.mode = "acceptEdits".into();

    // Host-enforced `acceptEdits` runs on Antigravity's `default` mode: must NOT be clobbered.
    agent.update(&json!({"sessionUpdate":"current_mode_update","currentModeId":"default"}));
    assert_eq!(agent.start.mode, "acceptEdits");
    assert!(modes.borrow().is_empty());

    // Switching into `plan` from the server DOES sync to host mode `plan`.
    agent.update(&json!({"sessionUpdate":"current_mode_update","currentModeId":"plan"}));
    assert_eq!(agent.start.mode, "plan");
    assert_eq!(*modes.borrow(), vec!["plan"]);

    // Exiting `plan` back to `default` syncs back to `default`.
    agent.update(&json!({"sessionUpdate":"current_mode_update","currentModeId":"default"}));
    assert_eq!(agent.start.mode, "default");
    assert_eq!(*modes.borrow(), vec!["plan", "default"]);

    // `config_option_update` syncs model, thinking level, and mode when ready.
    agent.update(&json!({
        "sessionUpdate": "config_option_update",
        "configOptions": [
            {"id":"model","category":"model","currentValue":"gemini-3-pro","options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"}]},
            {"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"high","name":"High"}]},
            {"id":"mode","category":"mode","currentValue":"auto","options":[{"value":"default","name":"Default"},{"value":"auto","name":"Auto"}]}
        ]
    }));
    assert_eq!(*models.borrow(), vec!["gemini-3-pro"]);
    assert_eq!(*thinkings.borrow(), vec!["high"]);
    assert_eq!(*modes.borrow(), vec!["plan", "default", "auto"]);

    // Before `ready`, `config_option_update` updates local state without clobbering user's Start choices.
    agent.choices.ready = false;
    agent.update(&json!({
        "sessionUpdate": "config_option_update",
        "configOptions": [
            {"id":"model","category":"model","currentValue":"gemini-2.5-flash","options":[{"value":"gemini-2.5-flash","name":"Flash"}]}
        ]
    }));
    assert_eq!(agent.start.model.as_deref(), Some("gemini-3-pro"));
    assert_eq!(models.borrow().len(), 1);

    // `session_info_update` emits trimmed non-empty titles.
    agent.update(&json!({"sessionUpdate":"session_info_update","title":"  Fix OAuth flow  "}));
    assert_eq!(*titles.borrow(), vec!["Fix OAuth flow"]);
}

#[tokio::test]
async fn updates_while_busy_keep_the_choices_queued_for_the_next_turn() {
    let mut agent = test_agent(Box::new(|event| {
        assert!(!matches!(event, Event::Thinking(_) | Event::Model(_)));
    }));
    let model =
        json!({"id":"model","currentValue":"first","options":[{"value":"first"},{"value":"next"}]});
    let thinking = json!({"id":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"high"}]});
    let config = json!({"configOptions":[model,thinking]});
    agent.choices.model = Choice::of(&config, "model");
    agent.choices.thinking = Choice::of(&config, "thought_level");
    agent.start.model = Some("first".into());
    agent
        .command(Command::Thinking(Some("low".into())))
        .await
        .unwrap();
    agent.update(&json!({"sessionUpdate":"config_option_update","configOptions":[model]}));
    assert_eq!(agent.start.thinking.as_deref(), Some("low"));
    agent
        .command(Command::Model(Some("next".into())))
        .await
        .unwrap();
    agent.update(&json!({"sessionUpdate":"config_option_update","configOptions":[model,thinking]}));
    assert_eq!(agent.start.thinking.as_deref(), Some("low"));
    assert_eq!(agent.start.model.as_deref(), Some("next"));
}

#[test]
fn a_complete_catalog_clears_removed_levels_but_a_partial_update_keeps_them() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();
    let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
    let mut options = json!({"configOptions":[
        {"id":"model","currentValue":"one","options":[{"value":"one"},{"value":"two"}]},
        {"id":"thought_level","currentValue":"high","options":[{"value":"high"}]}
    ]});
    let mut previous = offered_models(&options);
    options["configOptions"][0]["currentValue"] = json!("two");
    record_probe_options(&mut previous, &options);
    assert!(save_models(dir.path(), previous, false, None).unwrap());
    options["configOptions"].as_array_mut().unwrap().pop();
    let mut next = offered_models(&options);
    options["configOptions"][0]["currentValue"] = json!("one");
    options["sessionUpdate"] = json!("config_option_update");
    record_probe_options(&mut next, &options);
    assert!(save_models(dir.path(), next.clone(), false, None).unwrap());
    let cached = models(&settings);
    assert_eq!(cached[0]["defaultThinkingOptionId"], "high");
    assert_eq!(cached[1]["thinkingOptions"], json!([]));
    options.as_object_mut().unwrap().remove("sessionUpdate");
    record_probe_options(&mut next, &options);
    assert!(save_models(dir.path(), next, false, None).unwrap());
    let cached = models(&settings);
    assert!(
        cached
            .iter()
            .all(|model| model["thinkingOptions"] == json!([])
                && model["defaultThinkingOptionId"].is_null())
    );
}

#[test]
fn the_plan_a_session_tells_is_kept_and_listed_with_the_provider() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();
    let settings = json!({"extends":"antigravity","env":{"GEMINI_HOME":dir.path()}});
    let free = json!({"sessionId":"s","_meta":{"antigravity":{"tier":{
        "name":"Antigravity Starter Quota","id":"free-tier",
        "upgradeUri":"https://antigravity.google/g1-upgrade"}}}});
    assert!(save_plan(dir.path(), &free, true, None));
    assert_eq!(
        plan(&settings),
        Some(json!({"name":"Antigravity Starter Quota","id":"free-tier",
            "upgradeUri":"https://antigravity.google/g1-upgrade"}))
    );
    // Told again as it was, nothing changes.
    assert!(!save_plan(dir.path(), &free, true, None));
    let config = json!({"providers":{"work":settings}});
    let listed = || {
        crate::provider::snapshot(&config)["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["provider"] == "work")
            .cloned()
            .unwrap()
    };
    let listed = listed();
    assert_eq!(listed["plan"]["name"], "Antigravity Starter Quota");
    assert_eq!(
        listed["plan"]["upgradeUri"],
        "https://antigravity.google/g1-upgrade"
    );
    // A resumed session that tells none leaves it; a new one clears it.
    assert!(!save_plan(
        dir.path(),
        &json!({"sessionId":"s"}),
        false,
        None
    ));
    assert!(plan(&settings).is_some());
    assert!(save_plan(dir.path(), &json!({"sessionId":"s"}), true, None));
    assert_eq!(plan(&settings), None);
    assert!(
        crate::provider::snapshot(&config)["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| entry["plan"].is_null())
    );
    // Signing out forgets it with the models.
    save_plan(dir.path(), &free, true, None);
    forget_account(dir.path());
    assert_eq!(plan(&settings), None);
}

#[test]
fn a_plan_is_its_name_and_only_a_secure_link_to_raise_it() {
    let tier = |tier: Value| json!({"_meta":{"antigravity":{"tier":tier}}});
    assert_eq!(
        offered_plan(&tier(
            json!({"name":" Pro ","id":"","upgradeUri":"http://x"})
        )),
        Some(json!({"name":"Pro"}))
    );
    assert_eq!(offered_plan(&tier(json!({"id":"free-tier"}))), None);
    assert_eq!(offered_plan(&json!({"sessionId":"s"})), None);
}

#[test]
fn changing_models_does_not_change_the_levels_available_to_other_conversations() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();
    let mut agent = test_agent(Box::new(|_| {}));
    agent.start.settings = json!({"env":{"GEMINI_HOME":dir.path()}});
    let model = |current: &str| {
        json!({"id":"model","currentValue":current,"options":[
            {"value":"gemini-4-neon"},{"value":"claude-opus-5-5"}
        ]})
    };
    let levels = |values: &[&str]| {
        json!({"id":"thought_level","currentValue":"high",
        "options":values.iter().map(|value| json!({"value":value})).collect::<Vec<_>>()})
    };
    let gemini = json!({"sessionUpdate":"config_option_update","configOptions":[
        model("gemini-4-neon"), levels(&["low","medium","high","xhigh"])
    ]});
    let opus = json!({"sessionUpdate":"config_option_update","configOptions":[
        model("claude-opus-5-5"), levels(&["low","medium","high"])
    ]});
    agent.update(&gemini);
    agent.update(&opus);
    let cached = models(&agent.start.settings);
    assert_eq!(cached[0]["thinkingOptions"][3]["id"], "xhigh");
    assert_eq!(cached[1]["thinkingOptions"].as_array().unwrap().len(), 3);
    agent.update(
        &json!({"sessionUpdate":"config_option_update","configOptions":[model("gemini-4-neon")]}),
    );
    assert!(agent.choices.thinking.is_none());
    assert_eq!(models(&agent.start.settings), cached);
    agent.update(&gemini);
    assert_eq!(models(&agent.start.settings), cached);
    assert!(!save_models(dir.path(), offered_models(&opus), true, None).unwrap());
    assert!(!save_models(dir.path(), offered_models(&gemini), false, None).unwrap());
    assert_eq!(models(&agent.start.settings), cached);
}

#[test]
fn config_option_update_caches_models_preserves_thinking_and_defaults_and_emits_provider_models() {
    use std::cell::RefCell;
    use std::rc::Rc;

    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();

    let provider_model_events = Rc::new(RefCell::new(0usize));
    let counter = provider_model_events.clone();
    let mut agent = test_agent(Box::new(move |event| {
        if matches!(event, Event::ProviderModels) {
            *counter.borrow_mut() += 1;
        }
    }));
    // `test_agent` itself must never default to the user's real profile folder.
    if let Some(user_home) = std::env::var_os("HOME").map(PathBuf::from) {
        assert_ne!(
            home(&agent.start.settings),
            Some(user_home.join(DEFAULT_HOME))
        );
    }
    agent.start.settings = json!({"env": {"GEMINI_HOME": dir.path().display().to_string()}});

    // Seed cache from an initial session open.
    let initial_opened = json!({"configOptions": [
        {"id":"model","category":"model","currentValue":"gemini-4-neon","options":[
            {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
            {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"}
        ]},
        {"id":"thought_level","category":"thought_level","currentValue":"high","options":[
            {"value":"low","name":"Low"},
            {"value":"high","name":"High"}
        ]}
    ]});
    agent.choices.model = Choice::of(&initial_opened, "model");
    agent.choices.thinking = Choice::of(&initial_opened, "thought_level");
    assert!(save_models(dir.path(), offered_models(&initial_opened), false, None).unwrap());

    let switched = json!({
        "sessionUpdate": "config_option_update",
        "configOptions": [
            {"id":"model","category":"model","currentValue":"claude-sonnet-5-5","options":[
                {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"}
            ]},
            {"id":"thought_level","category":"thought_level","currentValue":"low","options":[
                {"value":"low","name":"Low"},
                {"value":"high","name":"High"}
            ]}
        ]
    });
    agent.update(&switched);
    agent.update(&switched);
    assert_eq!(*provider_model_events.borrow(), 1);
    let cached = models(&agent.start.settings);
    assert_eq!(cached[0]["id"], "gemini-4-neon");
    assert_eq!(cached[0]["isDefault"], true);
    assert_eq!(cached[1]["isDefault"], false);
    assert_eq!(cached[0]["defaultThinkingOptionId"], "high");
    assert_eq!(cached[1]["defaultThinkingOptionId"], "low");

    // A partial `config_option_update` with only `model` (omitting `thought_level`)
    // preserves `self.thinking` options instead of wiping `thinkingOptions` to `[]`,
    // updates the model list, and emits `Event::ProviderModels`.
    agent.update(&json!({
        "sessionUpdate": "config_option_update",
        "configOptions": [
            {"id":"model","category":"model","currentValue":"claude-sonnet-5-5","options":[
                {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                {"value":"gemini-4-carbon","name":"Gemini 4 Carbon"},
                {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"}
            ]}
        ]
    }));
    assert_eq!(*provider_model_events.borrow(), 2);
    let cached = models(&agent.start.settings);
    assert_eq!(cached.len(), 3);
    assert_eq!(cached[0]["isDefault"], true);
    assert_eq!(cached[1]["id"], "gemini-4-carbon");
    assert_eq!(cached[1]["thinkingOptions"], json!([]));
    assert_eq!(cached[2]["thinkingOptions"].as_array().unwrap().len(), 2);
    assert_eq!(cached[0]["defaultThinkingOptionId"], "high");

    // A partial `config_option_update` with only `thought_level` refreshes cached
    // thinking options and emits `Event::ProviderModels`.
    agent.update(&json!({
        "sessionUpdate": "config_option_update",
        "configOptions": [
            {"id":"thought_level","category":"thought_level","currentValue":"xhigh","options":[
                {"value":"low","name":"Low"},
                {"value":"high","name":"High"},
                {"value":"xhigh","name":"Extra"}
            ]}
        ]
    }));
    assert_eq!(*provider_model_events.borrow(), 3);
    let cached = models(&agent.start.settings);
    assert_eq!(cached[0]["thinkingOptions"].as_array().unwrap().len(), 2);
    assert_eq!(cached[1]["thinkingOptions"], json!([]));
    assert_eq!(cached[2]["thinkingOptions"][2]["id"], "xhigh");
    assert_eq!(cached[2]["defaultThinkingOptionId"], "low");
    assert_eq!(cached[0]["defaultThinkingOptionId"], "high");

    // A `mode`-only update does not touch cached models or emit `Event::ProviderModels`.
    agent.update(&json!({
        "sessionUpdate": "config_option_update",
        "configOptions": [
            {"id":"mode","category":"mode","currentValue":"plan","options":[
                {"value":"default","name":"Default"},
                {"value":"plan","name":"Plan"}
            ]}
        ]
    }));
    assert_eq!(*provider_model_events.borrow(), 3);
}

#[test]
fn mcp_config_mutates_profile_and_formats_project_acp_servers() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    let project = dir.path().join("project");
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    let settings = json!({"env":{"GEMINI_HOME": profile.display().to_string()}});
    let cwd = project.display().to_string();

    // Project `.mcp.json` with one stdio server, one HTTP server, and one disabled server.
    std::fs::write(
        project.join(".mcp.json"),
        serde_json::to_vec_pretty(&json!({
            "mcpServers": {
                "proj-fs": {"command": "npx", "args": ["-y", "fs-mcp"], "env": {"ROOT": "/w"}},
                "proj-http": {"serverUrl": "https://mcp.example.com", "headers": {"Authorization": "Bearer k"}},
                "proj-off": {"command": "echo", "disabled": true}
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // Add profile servers and verify toggle/remove.
    let added = mutate_mcp_server(
        &settings,
        "add",
        &json!({"name": "my-api", "target": "https://api.example.com/mcp"}),
        Some(&cwd),
    )
    .unwrap();
    assert!(
        added
            .iter()
            .any(|s| s["name"] == "my-api" && s["scope"] == "profile" && s["status"] == "enabled")
    );
    assert!(
        added
            .iter()
            .any(|s| s["name"] == "proj-fs" && s["scope"] == "project" && s["editable"] == false)
    );

    let toggled = mutate_mcp_server(
        &settings,
        "toggle",
        &json!({"name": "my-api", "enabled": false}),
        Some(&cwd),
    )
    .unwrap();
    assert!(
        toggled
            .iter()
            .any(|s| s["name"] == "my-api" && s["status"] == "disabled")
    );

    // ACP `session_mcp_servers` includes project servers with EnvVariable/HttpHeader arrays and respects capabilities.
    let acp_stdio_only = session_mcp_servers(&settings, &cwd, false, false);
    assert_eq!(acp_stdio_only.len(), 1);
    assert_eq!(acp_stdio_only[0]["name"], "proj-fs");
    assert_eq!(
        acp_stdio_only[0]["env"],
        json!([{"name":"ROOT","value":"/w"}])
    );

    let acp_all = session_mcp_servers(&settings, &cwd, true, true);
    assert_eq!(acp_all.len(), 2);
    let http = acp_all.iter().find(|s| s["name"] == "proj-http").unwrap();
    assert_eq!(http["type"], "http");
    assert_eq!(http["url"], "https://mcp.example.com");
    assert_eq!(
        http["headers"],
        json!([{"name":"Authorization","value":"Bearer k"}])
    );

    // Removing profile server leaves project servers intact.
    let after_rm =
        mutate_mcp_server(&settings, "remove", &json!({"name": "my-api"}), Some(&cwd)).unwrap();
    assert!(!after_rm.iter().any(|s| s["name"] == "my-api"));

    // Host-managed `aries_orch` MCP server is injected ONLY when `can_orchestrate` is true
    // and never pollutes `list_mcp_servers`.
    let mut start = Start {
        family: "antigravity",
        cwd: cwd.clone(),
        settings: settings.clone(),
        session: None,
        model: None,
        thinking: None,
        mode: "default".into(),
        cost: 0.0,
        env: vec![
            ("ARIES_AGENT_TOKEN".into(), "tok-1".into()),
            ("ARIES_AGENT_ID".into(), "ag-1".into()),
            ("ARIES_SERVICE_HOME".into(), "/tmp/aries-svc".into()),
        ],
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories: Vec::new(),
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy: super::super::AccessPolicy::Standard,
        orchestration: super::super::OrchestrationPolicy {
            can_orchestrate: false,
            can_message: false,
            aries_home: Some(PathBuf::from("/tmp/aries-svc")),
            memory: false,
            todo: false,
            borrowed: false,
        },
        computer: None,
        skydive: None,
    };
    let without_orch = session_mcp_servers_for(&start, false, false);
    assert!(!without_orch.iter().any(|s| s["name"] == "aries_orch"));
    assert!(!without_orch.iter().any(|s| s["name"] == "cua-driver"));
    start.computer = Some(PathBuf::from("/opt/aries/cua-driver"));
    let with_computer = session_mcp_servers_for(&start, false, false);
    let computer = with_computer
        .iter()
        .find(|s| s["name"] == "cua-driver")
        .expect("injected cua-driver");
    assert_eq!(computer["command"], "/opt/aries/cua-driver");
    assert_eq!(computer["args"], json!(crate::computer::args()));
    assert_eq!(
        computer["env"][0],
        json!({"name": "CUA_DRIVER_RS_TELEMETRY_ENABLED", "value": "false"})
    );
    assert!(!with_computer.iter().any(|s| s["name"] == "openskydive"));
    start.skydive = Some(PathBuf::from("/opt/aries/openskydive"));
    assert!(
        session_mcp_servers_for(&start, false, false).contains(&json!({
            "name": "openskydive",
            "command": "/opt/aries/openskydive",
            "args": ["mcp"],
            "env": [],
        }))
    );
    start.computer = None;
    start.skydive = None;

    start.orchestration.can_message = true;
    let messages = session_mcp_servers_for(&start, false, false);
    let messages = messages.iter().find(|s| s["name"] == "aries_orch").unwrap();
    assert_eq!(
        messages["args"],
        json!(["mcp-orch", "--home", "/tmp/aries-svc", "--messages-only"])
    );

    start.orchestration.can_orchestrate = true;
    let with_orch = session_mcp_servers_for(&start, false, false);
    let orch = with_orch
        .iter()
        .find(|s| s["name"] == "aries_orch")
        .expect("injected aries_orch");
    assert_eq!(orch["command"], "/tmp/aries-svc/bin/aries");
    assert_eq!(
        orch["args"],
        json!(["mcp-orch", "--home", "/tmp/aries-svc"])
    );
    assert_eq!(
        orch["env"],
        json!([
            {"name": "ARIES_AGENT_TOKEN", "value": "tok-1"},
            {"name": "ARIES_AGENT_ID", "value": "ag-1"},
            {"name": "ARIES_SERVICE_HOME", "value": "/tmp/aries-svc"}
        ])
    );
    assert!(
        !list_mcp_servers(&settings, Some(&cwd))
            .iter()
            .any(|s| s["name"] == "aries_orch")
    );
}

#[test]
fn session_replay_collects_chunks_tools_and_plans() {
    let mut replay = SessionReplay::default();
    replay.apply(&json!({"sessionUpdate":"user_message_chunk","content":{"text":"Fix "}}));
    replay.apply(&json!({"sessionUpdate":"user_message_chunk","content":{"text":"bug"}}));
    replay.apply(&json!({"sessionUpdate":"agent_thought_chunk","content":{"text":"checking..."}}));
    replay.apply(&json!({"sessionUpdate":"tool_call","toolCallId":"t1","title":"run_command","kind":"execute","status":"in_progress","rawInput":{"CommandLine":"cargo test"}}));
    replay.apply(&json!({"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"ok"}}]}));
    replay.apply(&json!({"sessionUpdate":"agent_message_chunk","content":{"text":"All good."}}));
    replay.apply(
        &json!({"sessionUpdate":"plan","entries":[{"content":"Ship","status":"completed"}]}),
    );

    assert_eq!(replay.items.len(), 5);
    assert_eq!(
        replay.items[0],
        json!({"type":"user_message","text":"Fix bug"})
    );
    assert_eq!(
        replay.items[1],
        json!({"type":"reasoning","text":"checking..."})
    );
    assert_eq!(replay.items[2]["type"], "tool_call");
    assert_eq!(replay.items[2]["status"], "completed");
    assert_eq!(replay.items[2]["detail"]["command"], "cargo test");
    assert_eq!(
        replay.items[3],
        json!({"type":"assistant_message","text":"All good."})
    );
    assert_eq!(replay.items[4]["type"], "todo_list");
}

#[test]
fn workflow_artifact_and_swarm_title_render_rich_metadata() {
    use std::cell::RefCell;
    use std::rc::Rc;

    let items = Rc::new(RefCell::new(Vec::<Value>::new()));
    let subs = Rc::new(RefCell::new(Vec::<Value>::new()));
    let (i1, s1) = (items.clone(), subs.clone());
    let mut agent = test_agent(Box::new(move |event| match event {
        Event::Item(v) => i1.borrow_mut().push(v),
        Event::Subagent(v) => s1.borrow_mut().push(v),
        _ => {}
    }));

    // 1. run_workflow -> structured workflow detail
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "wf_1",
        "title": "run_workflow",
        "kind": "other",
        "status": "completed",
        "rawInput": {
            "Description": "Fan out audit across crates",
            "ScriptPath": "/w/scripts/audit.py",
            "Cwd": "/w"
        },
        "content": [{"type": "content", "content": {"type": "text", "text": "3 crates audited"}}]
    }));
    let wf = items.borrow().last().cloned().unwrap();
    assert_eq!(wf["detail"]["type"], "workflow");
    assert_eq!(wf["detail"]["description"], "Fan out audit across crates");
    assert_eq!(wf["detail"]["scriptPath"], "/w/scripts/audit.py");
    assert_eq!(wf["detail"]["output"], "3 crates audited");

    // 2. write_file with ArtifactMetadata -> detail.artifact attached
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "art_1",
        "title": "write_file",
        "kind": "edit",
        "status": "completed",
        "rawInput": {
            "Path": "/w/plan.md",
            "Content": "# Migration Plan\nStep 1",
            "ArtifactMetadata": {
                "Summary": "Database migration plan for review",
                "UserFacing": true,
                "RequestFeedback": true
            }
        }
    }));
    let art = items.borrow().last().cloned().unwrap();
    assert_eq!(art["detail"]["type"], "write");
    assert_eq!(art["detail"]["filePath"], "/w/plan.md");
    assert_eq!(
        art["detail"]["artifact"]["summary"],
        "Database migration plan for review"
    );
    assert_eq!(art["detail"]["artifact"]["userFacing"], true);
    assert_eq!(art["detail"]["artifact"]["requestFeedback"], true);

    // 3. swarm add + swarm title -> emits swarm: true and propagates swarmTitle
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "sw_add",
        "title": "swarm",
        "kind": "other",
        "status": "completed",
        "rawInput": {
            "action": "add",
            "name": "reviewer",
            "model": "gemini-3-pro",
            "brief": "Review the diff"
        }
    }));
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "sw_title",
        "title": "swarm",
        "kind": "other",
        "status": "completed",
        "rawInput": {
            "action": "title",
            "title": "Release verification"
        }
    }));
    let last_sub = subs.borrow().last().cloned().unwrap();
    assert_eq!(last_sub["id"], "sw_add");
    assert_eq!(last_sub["swarm"], true);
    assert_eq!(last_sub["swarmTitle"], "Release verification");
}

#[test]
fn features_include_sandbox_and_discovered_custom_agents() {
    let dir = std::env::temp_dir().join(format!("aries-agy-feat-{}", crate::state::id()));
    let profile = dir.join("profile");
    let cwd = dir.join("work");
    std::fs::create_dir_all(profile.join("config/agents")).unwrap();
    std::fs::create_dir_all(cwd.join(".gemini/agents")).unwrap();
    std::fs::write(profile.join("config/agents/security.md"), "# Security").unwrap();
    std::fs::write(cwd.join(".gemini/agents/reviewer.md"), "# Reviewer").unwrap();
    std::fs::write(cwd.join(".gemini/agents/README.md"), "# Ignore").unwrap();
    let settings = json!({"env": {"GEMINI_HOME": profile.display().to_string()}});
    let cwd_str = cwd.display().to_string();

    let feats = features(
        &settings,
        Some(&cwd_str),
        &json!({"sandbox": true, "agent": "reviewer"}),
    );
    let sandbox = feats.iter().find(|f| f["id"] == "sandbox").unwrap();
    assert_eq!(sandbox["type"], "toggle");
    assert_eq!(sandbox["value"], true);

    let agent_feat = feats.iter().find(|f| f["id"] == "agent").unwrap();
    assert_eq!(agent_feat["type"], "select");
    assert_eq!(agent_feat["value"], "reviewer");
    let option_ids: Vec<&str> = agent_feat["options"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|o| o["id"].as_str())
        .collect();
    assert!(option_ids.contains(&"default"));
    assert!(option_ids.contains(&"reviewer"));
    assert!(option_ids.contains(&"security"));
    assert!(!option_ids.contains(&"README"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn session_replay_push_text_merges_consecutive_chunks_in_place() {
    let mut replay = SessionReplay::default();
    replay.push_text("assistant_message", "Hello");
    replay.push_text("assistant_message", ", ");
    replay.push_text("assistant_message", "world!");
    replay.push_text("reasoning", "thinking...");
    assert_eq!(replay.items.len(), 2);
    assert_eq!(replay.items[0]["text"], "Hello, world!");
    assert_eq!(replay.items[1]["text"], "thinking...");
}

#[tokio::test]
async fn run_dir_drop_removes_directory_asynchronously() {
    let parent = tempfile::tempdir().unwrap();
    let run = parent.path().join("run-drop-test");
    std::fs::create_dir_all(&run).unwrap();
    std::fs::write(run.join("blob.bin"), b"data").unwrap();
    {
        let _guard = RunDir(Some(run.clone()));
        assert!(run.exists());
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while run.exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "RunDir drop should remove directory in background"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[test]
fn resolves_disk_subagent_and_swarm_ids_filters_child_calls_and_formats_board_tools() {
    let dir = tempfile::tempdir().unwrap();
    let root_id = "11111111-1111-4111-8111-111111111111";
    let sub_cid = "22222222-2222-4222-8222-222222222222";
    let w1_cid = "33333333-3333-4333-8333-333333333333";
    let mon_cid = "44444444-4444-4444-8444-444444444444";

    let items = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Value>::new()));
    let subs = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Value>::new()));
    let i_sink = items.clone();
    let s_sink = subs.clone();
    let mut agent = test_agent(Box::new(move |ev| match ev {
        Event::Item(v) => i_sink.borrow_mut().push(v),
        Event::Subagent(v) => s_sink.borrow_mut().push(v),
        _ => {}
    }));
    agent.start.settings = json!({"env": {"GEMINI_HOME": dir.path().display().to_string()}});
    agent.transport.session = Some(root_id.to_owned());

    // Write Antigravity on-disk subagent + inbox + transcript (no UUID in ACP output).
    let brain = dir.path().join("antigravity-acp/brain");
    let root_sys = brain.join(root_id).join(".system_generated");
    std::fs::create_dir_all(root_sys.join("subagents")).unwrap();
    std::fs::create_dir_all(root_sys.join("swarm")).unwrap();
    std::fs::write(
        root_sys.join("subagents").join(format!("{sub_cid}.json")),
        json!({
            "conversationId": sub_cid,
            "state": "SUBAGENT_STATE_ALIVE",
            "subagentDescriptor": {"typeName": "research", "role": "Audit Worker"}
        })
        .to_string(),
    )
    .unwrap();
    let sub_inbox = brain.join(sub_cid).join(".system_generated/messages");
    std::fs::create_dir_all(&sub_inbox).unwrap();
    std::fs::write(
        sub_inbox.join("launch.json"),
        json!({
            "id": "launch",
            "sender": root_id,
            "content": "Audit repo",
            "sourceMetadata": {"tool": {"conversationId": root_id, "toolCall": {"id": "call_sub", "name": "invoke_subagent"}}}
        })
        .to_string(),
    )
    .unwrap();
    let sub_logs = brain.join(sub_cid).join(".system_generated/logs");
    std::fs::create_dir_all(&sub_logs).unwrap();
    std::fs::write(
        sub_logs.join("transcript.jsonl"),
        format!(
            "{}\n",
            json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon-xhigh","tool_calls":[{"name":"read_file","args":{"Path":"\"/w/a.rs\""}}]})
        ),
    )
    .unwrap();

    // ACP emits `invoke_subagent` with empty `content`/`rawOutput` (real agy 1.5.30 behavior).
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_sub",
        "title": "Run invoke_subagent",
        "status": "in_progress",
        "rawInput": {"TypeName": "research", "Role": "Audit Worker", "Prompt": "Audit repo"}
    }));
    assert!(
        agent.has_pollable_subagent(),
        "must stay pollable while conversationId is unresolved"
    );
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "call_sub",
        "status": "completed"
    }));
    assert_eq!(
        agent.subagents.subagents["call_sub"]
            .conversation_id
            .as_deref(),
        Some(sub_cid)
    );

    // Poll picks up the model from `transcript.jsonl`.
    agent.poll_subagents();
    assert_eq!(
        agent.subagents.subagents["call_sub"].model.as_deref(),
        Some("gemini-4-neon-xhigh")
    );
    assert_eq!(agent.subagents.subagents["call_sub"].status, "running");

    // Forwarded child tool call `<child_cid>:<call_id>` must NOT pollute parent timeline.
    let items_before = items.borrow().len();
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": format!("{sub_cid}:call_child_1"),
        "title": "Run read_file",
        "kind": "read",
        "status": "in_progress",
        "rawInput": {"Path": "/w/a.rs"}
    }));
    assert_eq!(
        items.borrow().len(),
        items_before,
        "forwarded child tool call must not appear in parent timeline"
    );
    assert!(
        agent
            .tools
            .child_calls
            .contains_key(&format!("{sub_cid}:call_child_1"))
    );
    agent.update(&json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": format!("{sub_cid}:call_child_1"),
        "status": "completed"
    }));
    assert!(
        !agent
            .tools
            .child_calls
            .contains_key(&format!("{sub_cid}:call_child_1"))
    );

    // Swarm `add` with empty ACP output resolves via `members.json` and adopts extra members.
    std::fs::write(
        root_sys.join("swarm/members.json"),
        json!({
            "title": "Release Swarm",
            "members": {
                "coordinator": {"conversation_id": root_id, "role": "coordinator"},
                "reviewer": {"conversation_id": w1_cid, "role": "worker", "model": "gemini-3-flash", "wake_mode": "working"},
                "monitor": {"conversation_id": mon_cid, "role": "monitor", "model": "gemini-3-flash", "wake_mode": "mentions"}
            }
        })
        .to_string(),
    )
    .unwrap();
    let w1_logs = brain.join(w1_cid).join(".system_generated/logs");
    std::fs::create_dir_all(&w1_logs).unwrap();
    std::fs::write(
        w1_logs.join("transcript.jsonl"),
        format!(
            "{}\n{}\n",
            json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-3-flash","tool_calls":[{"name":"swarm_wait","args":{}}]}),
            json!({"step_index":1,"type":"GENERIC","status":"DONE","content":"parked"})
        ),
    )
    .unwrap();

    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_sw_add",
        "title": "Run swarm",
        "status": "completed",
        "rawInput": {"action": "add", "name": "reviewer", "brief": "Review changes"}
    }));
    assert_eq!(
        agent.subagents.subagents["call_sw_add"]
            .conversation_id
            .as_deref(),
        Some(w1_cid)
    );
    assert_eq!(
        agent.subagents.subagents["call_sw_add"]
            .swarm_title
            .as_deref(),
        Some("Release Swarm")
    );
    // Mid-turn, unseen roster entries wait until the turn settles so they don't race `swarm add`.
    assert!(
        !agent
            .subagents
            .subagents
            .contains_key(&format!("swarm:{mon_cid}"))
    );

    // Once idle, polling adopts unseen roster members (`@monitor`) and reads `swarm_wait` DONE -> parked ("completed").
    agent.turn.busy = false;
    agent.poll_subagents();
    assert!(
        agent
            .subagents
            .subagents
            .contains_key(&format!("swarm:{mon_cid}"))
    );
    assert_eq!(
        agent.subagents.subagents[&format!("swarm:{mon_cid}")].status,
        "completed"
    );
    assert_eq!(agent.subagents.subagents["call_sw_add"].status, "completed");
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": format!("{w1_cid}:call_wake_1"),
        "title": "Run read_file",
        "status": "in_progress"
    }));
    assert_eq!(agent.subagents.subagents["call_sw_add"].status, "running");

    // Native `post_message`, `read_board`, `swarm_wait` render cleanly on parent timeline.
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_pm",
        "title": "Run post_message",
        "status": "completed",
        "rawInput": {"text": "@reviewer please verify"}
    }));
    let pm = items.borrow().last().cloned().unwrap();
    assert_eq!(pm["name"], "Post to swarm board");
    assert_eq!(pm["detail"]["text"], "@reviewer please verify");

    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_rb",
        "title": "Running read_board",
        "status": "completed",
        "rawInput": {"status": true}
    }));
    let rb = items.borrow().last().cloned().unwrap();
    assert_eq!(rb["name"], "Read swarm status");

    // MCP tool named `swarm` must NOT be misclassified as native Swarm.
    let sub_count_before = agent.subagents.subagents.len();
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_mcp_sw",
        "title": "Run swarm",
        "status": "completed",
        "_meta": {"is_mcp_tool_call": true},
        "rawInput": {"action": "add", "name": "fake"}
    }));
    assert_eq!(agent.subagents.subagents.len(), sub_count_before);

    // Truncating/rewriting a transcript after a wakeup resets `woke_at_lines` so completion isn't suppressed.
    let mut appended = std::fs::read_to_string(sub_logs.join("transcript.jsonl")).unwrap();
    for i in 1..=4 {
        appended.push_str(&format!(
            "{}\n",
            json!({"step_index":i,"type":"PLANNER_RESPONSE","status":"DONE","content":"done"})
        ));
    }
    std::fs::write(sub_logs.join("transcript.jsonl"), &appended).unwrap();
    agent.poll_subagents();
    assert_eq!(agent.subagents.subagents["call_sub"].status, "completed");
    agent.update(&json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "call_wake_sub",
        "title": "default_api:send_message",
        "status": "completed",
        "rawInput": {"Recipient": sub_cid, "Message": "Re-run"}
    }));
    assert_eq!(agent.subagents.subagents["call_sub"].status, "running");
    assert_eq!(agent.subagents.subagents["call_sub"].woke_at_lines, 5);
    // Rewrite transcript shorter (1 line) -> must reset `woke_at_lines` and settle to `completed`.
    std::fs::write(
        sub_logs.join("transcript.jsonl"),
        format!(
            "{}\n",
            json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","content":"rewritten"})
        ),
    )
    .unwrap();
    agent.poll_subagents();
    assert_eq!(agent.subagents.subagents["call_sub"].woke_at_lines, 0);
    assert_eq!(agent.subagents.subagents["call_sub"].status, "completed");
}
