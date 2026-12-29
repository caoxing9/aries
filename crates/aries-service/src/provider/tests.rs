use super::*;
use std::env;

#[test]
fn pictures_go_where_they_were_named() {
    let a = json!({"data":"A","mimeType":"image/png","name":"image.png"});
    let b = json!({"data":"B","mimeType":"image/png","name":"image.png"});
    let images = [a.clone(), b.clone()];
    let text = "this [image.png] button is off, unlike [image.png] here";
    assert_eq!(
        pieces(text, &images),
        vec![
            Piece::Text("this [image.png]"),
            Piece::Image(&a),
            Piece::Text(" button is off, unlike [image.png]"),
            Piece::Image(&b),
            Piece::Text(" here"),
        ]
    );
    // A picture first, then words; no blank words between.
    assert_eq!(
        pieces("[image.png]", &images[..1]),
        vec![Piece::Text("[image.png]"), Piece::Image(&a)]
    );
    // Unnamed (an older client) or not in the text: after the words.
    let old = json!({"data":"C","mimeType":"image/png"});
    assert_eq!(
        pieces("look", std::slice::from_ref(&old)),
        vec![Piece::Text("look"), Piece::Image(&old)]
    );
    assert_eq!(
        pieces("", std::slice::from_ref(&old)),
        vec![Piece::Image(&old)]
    );
}

#[test]
fn a_mode_a_family_lacks_is_its_default() {
    assert_eq!(mode("claude", Some("plan")), "plan");
    assert_eq!(mode("claude", Some("full-access")), "default");
    assert_eq!(mode("codex", None), "auto");
    assert_eq!(family("work", &json!({"extends":"claude"})), Some("claude"));
    assert_eq!(family("opencode", &Value::Null), None);
}

#[test]
fn a_new_conversation_is_offered_auto_mode_first() {
    let snapshot = snapshot(&json!({}));
    let names: Vec<&str> = snapshot["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| entry["provider"].as_str())
        .collect();
    assert!(
        !names.contains(&"gemini"),
        "gemini is hidden from default list: {names:?}"
    );
    for entry in snapshot["entries"].as_array().unwrap() {
        let offered = entry["defaultModeId"].as_str().unwrap();
        // These providers start in their own default mode.
        let wanted = if matches!(entry["provider"].as_str(), Some("gemini" | "antigravity")) {
            "default"
        } else {
            "auto"
        };
        assert_eq!(offered, wanted);
        // One of the modes it lists, so a client can show it.
        assert!(
            entry["modes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|mode| mode["id"] == offered),
            "{entry}"
        );
    }
    // A request that names no mode is still given the one that asks.
    assert_eq!(mode("claude", None), "default");
}

#[test]
fn local_signed_in_detects_isolated_credentials_without_subprocesses() {
    let dir = tempfile::tempdir().unwrap();
    let claude_dir = dir.path().join("claude");
    let codex_dir = dir.path().join("codex");
    let gemini_dir = dir.path().join("gemini");
    std::fs::create_dir_all(&claude_dir).unwrap();
    std::fs::create_dir_all(&codex_dir).unwrap();
    std::fs::create_dir_all(&gemini_dir).unwrap();

    let claude_cfg = json!({"env":{"CLAUDE_CONFIG_DIR":claude_dir}});
    let codex_cfg = json!({"env":{"CODEX_HOME":codex_dir}});
    let gemini_cfg = json!({"env":{"GEMINI_CLI_HOME":gemini_dir}});

    // Empty isolated config dirs report signed out (unless host env overrides API keys).
    if env::var("ANTHROPIC_API_KEY").is_err() {
        assert!(!local_signed_in("claude", &claude_cfg));
    }
    if env::var("OPENAI_API_KEY").is_err() {
        assert!(!local_signed_in("codex", &codex_cfg));
    }
    if env::var("GEMINI_API_KEY").is_err() && env::var("GOOGLE_API_KEY").is_err() {
        assert!(!local_signed_in("gemini", &gemini_cfg));
    }

    // Adding local credentials flips signed-in to true.
    std::fs::write(
        claude_dir.join(".credentials.json"),
        "{\"claudeAiOauth\":{}}",
    )
    .unwrap();
    std::fs::write(codex_dir.join("auth.json"), "{\"tokens\":{}}").unwrap();
    std::fs::write(gemini_dir.join("oauth_creds.json"), "{}").unwrap();
    assert!(local_signed_in("claude", &claude_cfg));
    assert!(local_signed_in("codex", &codex_cfg));
    assert!(local_signed_in("gemini", &gemini_cfg));
    // Custom API endpoint also counts as configured/signed-in.
    assert!(local_signed_in(
        "claude",
        &json!({"env":{"CLAUDE_CONFIG_DIR":dir.path().join("empty"),"ANTHROPIC_BASE_URL":"https://example.test"}})
    ));

    // Grok Build's: the `{}` `grok logout` leaves is no sign-in; a
    // credentials file is (by its size only, never read).
    let grok_dir = dir.path().join("grok");
    std::fs::create_dir_all(&grok_dir).unwrap();
    let grok_cfg = json!({"env":{"GROK_HOME":grok_dir}});
    if env::var("XAI_API_KEY").is_err() {
        assert!(!local_signed_in("grok", &grok_cfg));
        std::fs::write(grok_dir.join("auth.json"), "{}").unwrap();
        assert!(!local_signed_in("grok", &grok_cfg));
    }
    std::fs::write(
        grok_dir.join("auth.json"),
        format!("{{\"k\":\"{}\"}}", "x".repeat(64)),
    )
    .unwrap();
    assert!(local_signed_in("grok", &grok_cfg));
}

#[test]
fn classify_failure_distinguishes_network_auth_quota_and_fatal() {
    assert_eq!(
        classify_failure(
            None,
            "There was a network issue connecting to the server, please try again."
        ),
        FailureKind::TransientNetwork
    );
    assert_eq!(
        classify_failure(Some(503), "Service Unavailable"),
        FailureKind::TransientNetwork
    );
    assert_eq!(
        classify_failure(None, "stream disconnected before completion (ECONNRESET)"),
        FailureKind::TransientNetwork
    );
    assert_eq!(
        classify_failure(Some(401), "network error: unauthorized"),
        FailureKind::Auth
    );
    assert_eq!(
        classify_failure(None, "Claude Code stopped (not signed in)"),
        FailureKind::Auth
    );
    assert_eq!(
        classify_failure(Some(429), "rate limit exceeded"),
        FailureKind::RateLimited
    );
    assert_eq!(
        classify_failure(
            None,
            "Antigravity did not go on: the account's quota may be used up"
        ),
        FailureKind::RateLimited
    );
    assert_eq!(
        classify_failure(None, "Antigravity did not start in time"),
        FailureKind::Fatal
    );
    assert_eq!(
        classify_failure(None, "invalid_request_error: context length exceeded"),
        FailureKind::Fatal
    );
}

#[test]
fn synthetic_network_warning_matches_only_single_line_network_alerts() {
    assert_eq!(
        synthetic_network_warning(
            "⚠ There was a network issue connecting to the server, please try again."
        )
        .as_deref(),
        Some("There was a network issue connecting to the server, please try again.")
    );
    assert_eq!(
        synthetic_network_warning("⚠ Be careful with database migrations."),
        None
    );
    assert_eq!(
        synthetic_network_warning("⚠ Network issue\n\nHere is my full analysis."),
        None
    );
}

#[test]
fn earlier_preserves_structured_orchestration_worker_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let record = dir.path().join("timeline.jsonl");
    let rows = [
        json!({
            "s": 1,
            "e": 1,
            "i": {
                "type": "user_message",
                "text": "Split API fix and test run"
            }
        }),
        json!({
            "s": 2,
            "e": 2,
            "i": {
                "type": "assistant_message",
                "text": "Delegated two workers."
            }
        }),
        json!({
            "s": 3,
            "e": 3,
            "i": {
                "type": "user_message",
                "source": "orchestration",
                "text": "2 workers finished",
                "orchestration": {
                    "workers": [
                        {
                            "workerId": "w1",
                            "label": "API Patcher",
                            "provider": "codex",
                            "status": "completed",
                            "diffStat": {
                                "additions": 14,
                                "deletions": 3,
                                "files": ["src/api.rs", "src/lib.rs"]
                            }
                        },
                        {
                            "workerId": "w2",
                            "label": "Test Runner",
                            "provider": "claude",
                            "status": "failed",
                            "error": "assertion failed in api_test"
                        }
                    ]
                }
            }
        }),
        json!({
            "s": 4,
            "e": 4,
            "i": {
                "type": "assistant_message",
                "text": "API Patcher finished; Test Runner failed."
            }
        }),
        json!({
            "s": 5,
            "e": 5,
            "i": {
                "type": "user_message",
                "text": "Retry the failing test"
            }
        }),
    ];
    let body: String = rows.iter().map(|row| format!("{row}\n")).collect();
    std::fs::write(&record, body).unwrap();

    let rebuilt = earlier(&record, 60_000).expect("rebuilt earlier history");
    assert!(rebuilt.contains("User: Split API fix and test run"));
    assert!(rebuilt.contains("2 workers finished"));
    assert!(rebuilt.contains("[orchestration workers]"));
    assert!(
        rebuilt
            .contains("- API Patcher (codex): completed | diff: +14/-3 (src/api.rs, src/lib.rs)")
    );
    assert!(
        rebuilt.contains("- Test Runner (claude): failed | error: assertion failed in api_test")
    );
    assert!(!rebuilt.contains("Retry the failing test"));
}
