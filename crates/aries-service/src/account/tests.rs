use super::*;

#[test]
fn cached_quota_stores_valid_windows_and_skips_errors() {
    record_cached_quota(&[
        json!({
            "providerId": "test-cached-ok",
            "planLabel": "Pro",
            "windows": [{"id": "primary", "label": "Session", "usedPct": 15.0}],
        }),
        json!({
            "providerId": "test-cached-err",
            "windows": [],
            "error": "rate limited",
        }),
    ]);
    let hit = cached_quota("test-cached-ok").expect("cached quota");
    assert_eq!(hit["planLabel"], "Pro");
    assert_eq!(hit["windows"][0]["usedPct"], 15.0);
    assert!(hit["cachedAgeSecs"].as_u64().is_some());
    assert!(cached_quota("test-cached-err").is_none());
}

#[test]
fn codex_windows_are_named_for_how_long_they_last() {
    // A plan with only a weekly window reports it as `primary`.
    let weekly_only = codex_windows(&json!({
        "primary": {"usedPercent": 17, "windowDurationMins": 10080, "resetsAt": 1798431488},
        "secondary": null,
    }));
    assert_eq!(weekly_only.len(), 1);
    assert_eq!(weekly_only[0]["id"], "primary");
    assert_eq!(weekly_only[0]["kind"], "weekly");
    assert_eq!(weekly_only[0]["label"], "Weekly");
    assert_eq!(weekly_only[0]["usedPct"], 17);

    let both = codex_windows(&json!({
        "primary": {"usedPercent": 1, "windowDurationMins": 300},
        "secondary": {"usedPercent": 2, "windowDurationMins": 10080},
    }));
    let kinds: Vec<_> = both.iter().map(|w| w["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["session", "weekly"]);

    // No length said: named by its place, as before.
    let unsaid = codex_windows(&json!({
        "primary": {"usedPercent": 1},
        "secondary": {"usedPercent": 2, "windowDurationMins": null},
    }));
    let kinds: Vec<_> = unsaid.iter().map(|w| w["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["session", "weekly"]);

    let odd = codex_windows(&json!({
        "primary": {"usedPercent": 1, "windowDurationMins": 1440},
        "secondary": {"usedPercent": 2, "windowDurationMins": 43200},
    }));
    assert_eq!(odd[0]["kind"], "other");
    assert_eq!(odd[0]["label"], "Daily");
    assert_eq!(odd[1]["kind"], "monthly");
}

#[test]
fn available_credits_group_by_kind_and_spend_first_expiry() {
    let available = credits(
        "codex",
        &json!({"credits":[
        {"id":"later","status":"available","resetType":"session","expiresAt":"2027-02-01T00:00:00Z"},
        {"id":"first","status":"available","resetType":"session","expiresAt":"2027-01-01T00:00:00Z"},
        {"id":"spent","status":"redeemed"}]}),
    );
    assert_eq!(available["provider"], "codex");
    assert_eq!(available["available"], 2);
    assert_eq!(available["options"][0]["creditId"], "first");
    assert_eq!(available["options"][0]["count"], 2);
}

#[test]
fn codex_providers_include_enabled_builtin_and_isolated_extended_accounts() {
    let cfg = json!({
        "providers": {
            "codex-work": {"extends": "codex", "label": "Work", "env": {"CODEX_HOME": "/tmp/codex-work"}},
            "codex-wrapper": {"extends": "codex", "label": "Wrapper", "command": ["/bin/codex-wrap", "--profile", "team"]},
            "codex-wrapper-bin": {"extends": "codex", "label": "WrapperBin", "command": ["/usr/local/bin/codex-work"]},
            "codex-plain-cmd": {"extends": "codex", "label": "PlainCmd", "command": ["codex"]},
            "codex-flag-cmd": {"extends": "codex", "label": "FlagCmd", "command": ["codex", "-c", "model_reasoning_effort=\"high\""]},
            "codex-str-cmd": {"extends": "codex", "label": "StrCmd", "command": "/bin/codex-wrap"},
            "codex-shared": {"extends": "codex", "label": "NoHome"},
            "codex-gateway": {"extends": "codex", "label": "Gateway", "env": {"OPENAI_BASE_URL": "https://proxy.example/v1", "OPENAI_API_KEY": "sk-1", "CODEX_HOME": "/tmp/gw"}},
            "codex-off": {"extends": "codex", "enabled": false, "env": {"CODEX_HOME": "/tmp/off"}},
            "parker": {"extends": "antigravity"}
        }
    });
    let mut names: Vec<String> = codex_providers(&cfg).into_iter().map(|(n, _)| n).collect();
    names.sort();
    assert_eq!(
        names,
        ["codex", "codex-work", "codex-wrapper", "codex-wrapper-bin"]
    );

    let disabled = json!({
        "providers": {
            "codex": {"enabled": false},
            "codex-work": {"extends": "codex", "env": {"CODEX_HOME": "/tmp/codex-work"}}
        }
    });
    let names: Vec<String> = codex_providers(&disabled)
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    assert_eq!(names, ["codex-work"]);
}

#[cfg(unix)]
#[tokio::test]
async fn codex_credits_list_and_use_route_to_exact_profile_and_reject_disabled() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let log = home.join("consume.log");
    let wrapper = home.join("mock-codex.sh");
    let script = format!(
        "#!/bin/sh\n\
         PROFILE=\"default\"\n\
         if [ \"$1\" = \"--profile\" ]; then PROFILE=\"$2\"; shift 2; fi\n\
         if [ -n \"$CODEX_HOME\" ]; then PROFILE=\"$PROFILE:$CODEX_HOME\"; fi\n\
         while IFS= read -r line; do\n\
           case \"$line\" in\n\
             *'\"method\":\"initialize\"'*) printf '{{\"id\":1,\"result\":{{}}}}\\n' ;;\n\
             *'\"method\":\"account/rateLimits/read\"'*)\n\
               printf '{{\"id\":2,\"result\":{{\"rateLimitResetCredits\":{{\"availableCount\":1,\"credits\":[{{\"id\":\"cr-%s\",\"status\":\"available\",\"resetType\":\"session\",\"title\":\"Reset\"}}]}}}}}}\\n' \"$PROFILE\" ;;\n\
             *'\"method\":\"account/rateLimitResetCredit/consume\"'*)\n\
               printf '%s\\n' \"$PROFILE\" >> '{}'\n\
               printf '{{\"id\":2,\"result\":{{\"outcome\":\"reset\"}}}}\\n' ;;\n\
           esac\n\
         done\n",
        log.display()
    );
    std::fs::write(&wrapper, script).unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();

    let cfg = json!({
        "providers": {
            "codex": {
                "command": [wrapper.display().to_string(), "--profile", "main"],
                "env": {"CODEX_HOME": "/home/main"}
            },
            "codex-team": {
                "extends": "codex",
                "command": [wrapper.display().to_string(), "--profile", "team"],
                "env": {"CODEX_HOME": "/home/team"}
            },
            "codex-disabled": {
                "extends": "codex",
                "enabled": false,
                "command": [wrapper.display().to_string(), "--profile", "disabled"],
                "env": {"CODEX_HOME": "/home/disabled"}
            },
            "codex-plain-alias": {
                "extends": "codex",
                "command": ["codex"]
            },
            "codex-flag-alias": {
                "extends": "codex",
                "command": ["codex", "-c", "model_reasoning_effort=\"high\""]
            },
            "codex-str-alias": {
                "extends": "codex",
                "command": wrapper.display().to_string()
            }
        }
    });
    std::fs::write(
        home.join("config.json"),
        serde_json::to_string(&cfg).unwrap(),
    )
    .unwrap();

    let listed = handle(&json!({"type": "provider.credits.list.request"}), home)
        .await
        .unwrap();
    let items = listed["providers"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    let team = items
        .iter()
        .find(|p| p["provider"] == "codex-team")
        .unwrap();
    assert_eq!(team["options"][0]["creditId"], "cr-team:/home/team");

    let used = handle(
        &json!({
            "type": "provider.credits.use.request",
            "input": {"provider": "codex-team", "requestId": "req-1", "creditId": "cr-team:/home/team"}
        }),
        home,
    )
    .await
    .unwrap();
    assert_eq!(used["outcome"], "reset");
    assert_eq!(
        std::fs::read_to_string(&log).unwrap().trim(),
        "team:/home/team"
    );

    for blocked in [
        "codex-disabled",
        "codex-plain-alias",
        "codex-flag-alias",
        "codex-str-alias",
    ] {
        let err = handle(
            &json!({
                "type": "provider.credits.use.request",
                "input": {"provider": blocked, "requestId": format!("req-{blocked}")}
            }),
            home,
        )
        .await
        .unwrap_err();
        assert!(err.contains("unavailable"), "{blocked}: {err}");
    }
    // None of the rejected requests ever touched the default profile.
    assert_eq!(
        std::fs::read_to_string(&log).unwrap().trim(),
        "team:/home/team"
    );
}

/// The whole answer on this host, with its own sign-ins: run by hand
/// (`cargo test -p aries-service live_usage -- --ignored --nocapture`).
#[tokio::test]
#[ignore = "reads this host's Claude Code and Codex sign-ins and asks their services"]
async fn live_usage_lists_each_provider_signed_in_here() {
    let home = tempfile::tempdir().unwrap();
    let reply = handle(&json!({"type":"provider.usage.list.request"}), home.path())
        .await
        .unwrap();
    for provider in reply["providers"].as_array().unwrap() {
        let windows: Vec<String> = provider["windows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|window| {
                format!(
                    "{} {}%",
                    window["label"].as_str().unwrap_or_default(),
                    window["usedPct"]
                )
            })
            .collect();
        println!(
            "{} ({}): {:?} error={}",
            provider["providerId"], provider["planLabel"], windows, provider["error"]
        );
    }
    assert!(
        reply["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|provider| provider["providerId"] == "claude")
    );
}

#[tokio::test]
async fn in_flight_coalesces_concurrent_probes_and_recovers_on_leader_cancel() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let gate: Arc<InFlight<String, usize>> = Arc::new(InFlight::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let mut tasks = Vec::new();
    for _ in 0..4 {
        let gate = Arc::clone(&gate);
        let calls = Arc::clone(&calls);
        tasks.push(tokio::spawn(async move {
            gate.run("k1".to_owned(), || {
                let calls = Arc::clone(&calls);
                async move {
                    let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    n * 10
                }
            })
            .await
        }));
    }
    let results: Vec<usize> = join_all(tasks)
        .await
        .into_iter()
        .map(|r| r.unwrap())
        .collect();
    assert_eq!(results, vec![10, 10, 10, 10]);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // If the leader is aborted mid-flight, a waiter must take over cleanly instead of hanging.
    let started = Arc::new(tokio::sync::Notify::new());
    let leader = {
        let gate = Arc::clone(&gate);
        let started = Arc::clone(&started);
        tokio::spawn(async move {
            gate.run("k2".to_owned(), || {
                let started = Arc::clone(&started);
                async move {
                    started.notify_one();
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    1usize
                }
            })
            .await
        })
    };
    started.notified().await;
    let waiter = {
        let gate = Arc::clone(&gate);
        tokio::spawn(async move { gate.run("k2".to_owned(), || async { 42usize }).await })
    };
    tokio::time::sleep(Duration::from_millis(15)).await;
    leader.abort();
    let val = tokio::time::timeout(Duration::from_secs(2), waiter)
        .await
        .expect("waiter must not deadlock after leader abort")
        .unwrap();
    assert_eq!(val, 42);
}

#[cfg(unix)]
#[tokio::test]
async fn codex_usage_caches_for_60s_and_coalesces_concurrent_requests() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let count_file = dir.path().join("calls.log");
    let wrapper = dir.path().join("mock-codex-usage.sh");
    let script = format!(
        "#!/bin/sh\n\
         printf '1\\n' >> '{}'\n\
         sleep 0.05\n\
         while IFS= read -r line; do\n\
           case \"$line\" in\n\
             *'\"method\":\"initialize\"'*) printf '{{\"id\":1,\"result\":{{}}}}\\n' ;;\n\
             *'\"method\":\"account/rateLimits/read\"'*)\n\
               printf '{{\"id\":2,\"result\":{{\"rateLimits\":{{\"planType\":\"Pro\",\"primary\":{{\"usedPercent\":25,\"resetsAt\":1800000000}}}}}}}}\\n' ;;\n\
           esac\n\
         done\n",
        count_file.display()
    );
    std::fs::write(&wrapper, script).unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();

    let settings = json!({
        "command": [wrapper.display().to_string()],
        "env": {"CODEX_HOME": dir.path().display().to_string()}
    });
    let name = format!("codex-cache-test-{}", crate::state::id());

    // 3 concurrent calls must coalesce into 1 subprocess spawn.
    let (a, b, c) = tokio::join!(
        codex_usage(&name, &settings, false),
        codex_usage(&name, &settings, false),
        codex_usage(&name, &settings, false),
    );
    assert_eq!(a.as_ref().unwrap()["planLabel"], "Pro");
    assert_eq!(b, a);
    assert_eq!(c, a);
    let calls = std::fs::read_to_string(&count_file)
        .unwrap()
        .lines()
        .count();
    assert_eq!(calls, 1, "concurrent calls must coalesce into 1 subprocess");

    // Subsequent call within 60s hits cache without spawning.
    let d = codex_usage(&name, &settings, false).await;
    assert_eq!(d, a);
    assert_eq!(
        std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count(),
        1
    );

    // `force = true` bypasses cache and spawns a fresh probe.
    let _ = codex_usage(&name, &settings, true).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count(),
        2
    );
    forget_codex_usage(&name);
}
