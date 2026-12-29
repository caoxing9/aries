use super::{
    catalog::{ProfileModelCache, profile_key},
    process::Process,
    rpc::{JsonRpc, RpcClient, RpcError},
    turn::{SessionCore, earlier_conversation_handoff, resolved_extra_dirs},
};
use crate::{
    policy::{AccessPolicy, OrchestrationPolicy},
    provider::contract::{Emit, Event, Outcome, Start},
};
use serde_json::{Value, json};
use std::{cell::RefCell, collections::HashMap, rc::Rc};

fn sample_start(
    cwd: &str,
    additional_directories: Vec<String>,
    access_policy: AccessPolicy,
) -> Start {
    Start {
        family: "claude",
        cwd: cwd.to_owned(),
        settings: Value::Null,
        session: None,
        model: None,
        thinking: None,
        mode: "default".to_owned(),
        cost: 0.0,
        env: Vec::new(),
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories,
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy,
        orchestration: OrchestrationPolicy::default(),
        computer: None,
        skydive: None,
    }
}

#[test]
fn process_and_rpc_client_are_send() {
    fn assert_send<T: Send>() {}
    assert_send::<Process>();
    assert_send::<RpcClient>();
    assert_send::<JsonRpc<u32>>();
    assert_send::<RpcError>();
}

#[cfg(unix)]
#[tokio::test]
async fn process_ended_deterministically_captures_trailing_stderr() {
    use super::process::line;
    use std::{path::PathBuf, process::Stdio};

    let mut command = tokio::process::Command::new("sh");
    command
        .args([
            "-c",
            "i=1; while [ $i -le 10 ]; do echo \"err-line-$i\" >&2; i=$((i+1)); done; exit 1",
        ])
        .stderr(Stdio::piped());
    let mut process =
        Some(Process::from_command("test-cli", PathBuf::from("/bin/sh"), command).unwrap());
    assert!(line(&mut process).await.is_none());
    let why = process.take().unwrap().ended().await;
    let (_, stderr_part) = why
        .rsplit_once(": ")
        .expect("stderr appended to exit status");
    let captured: Vec<&str> = stderr_part.lines().collect();
    assert_eq!(
        captured,
        vec![
            "err-line-3",
            "err-line-4",
            "err-line-5",
            "err-line-6",
            "err-line-7",
            "err-line-8",
            "err-line-9",
            "err-line-10",
        ]
    );
}

#[cfg(unix)]
#[tokio::test]
async fn rpc_client_handles_responses_errors_interleaved_requests_and_eof() {
    use std::{path::PathBuf, process::Stdio, time::Duration};

    let script = concat!(
        "IFS= read -r req1 || exit 2\n",
        "printf '%s\\n' 'non-json noise'\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"method\":\"session/notify\",\"params\":{\"k\":1}}'\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":77,\"method\":\"server/ping\",\"params\":{}}'\n",
        "IFS= read -r err_reply || exit 3\n",
        "case \"$err_reply\" in\n",
        "  *'\"id\":77'*'-32601'*|*-32601*'\"id\":77'*) ;;\n",
        "  *) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000,\"message\":\"missing -32601 reply\"}}'; exit 0 ;;\n",
        "esac\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}'\n",
        "IFS= read -r req2 || exit 4\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32001,\"message\":\"rpc denied\"}}'\n",
        "IFS= read -r req3 || exit 5\n",
        "printf '%s\\n' 'server-crashed' >&2\n",
        "exit 1\n",
    );
    let mut command = tokio::process::Command::new("sh");
    command.args(["-c", script]).stderr(Stdio::piped());
    let process = Process::from_command("mock-cli", PathBuf::from("/bin/sh"), command).unwrap();
    let mut rpc = RpcClient::new(process, "Mock CLI");

    let run = async {
        let ok = rpc.call("initialize", json!({"v": 1})).await.unwrap();
        assert_eq!(ok, json!({"ok": true}));

        let rpc_err = rpc.call("fail_me", json!({})).await.unwrap_err();
        assert_eq!(rpc_err.to_string(), "rpc denied");

        let eof_err = rpc.call("crash_now", json!({})).await.unwrap_err();
        let msg = eof_err.to_string();
        assert!(msg.contains("Mock CLI stopped"), "unexpected msg: {msg}");
        assert!(msg.contains("server-crashed"), "missing stderr: {msg}");
    };
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("rpc client test timed out");
}

#[test]
fn resolved_extra_dirs_deduplicates_and_applies_isolated_dir_rules() {
    let non_git = sample_start(
        "/tmp/run",
        vec![
            " ".to_owned(),
            "/tmp/run".to_owned(),
            " /tmp/extra ".to_owned(),
            "/tmp/extra".to_owned(),
        ],
        AccessPolicy::IsolatedDir {
            run_dir: "/tmp/run".to_owned(),
            workspace_dir: "/tmp/workspace".to_owned(),
            board_shared_dir: Some("/tmp/shared".to_owned()),
            git_dir: None,
            autonomous: true,
        },
    );
    assert_eq!(
        resolved_extra_dirs(&non_git),
        vec!["/tmp/extra", "/tmp/workspace", "/tmp/shared"]
    );

    let with_git = sample_start(
        "/tmp/run",
        vec!["/tmp/shared".to_owned()],
        AccessPolicy::IsolatedDir {
            run_dir: "/tmp/run".to_owned(),
            workspace_dir: "/tmp/workspace".to_owned(),
            board_shared_dir: Some("/tmp/shared".to_owned()),
            git_dir: Some("/tmp/workspace/.git".to_owned()),
            autonomous: true,
        },
    );
    assert_eq!(resolved_extra_dirs(&with_git), vec!["/tmp/shared"]);

    let same_dir = sample_start(
        "/tmp/run",
        Vec::new(),
        AccessPolicy::IsolatedDir {
            run_dir: "/tmp/run".to_owned(),
            workspace_dir: "/tmp/run".to_owned(),
            board_shared_dir: Some("/tmp/run".to_owned()),
            git_dir: None,
            autonomous: false,
        },
    );
    assert!(resolved_extra_dirs(&same_dir).is_empty());
}

#[test]
fn earlier_conversation_handoff_wraps_prior_turns_verbatim() {
    assert_eq!(earlier_conversation_handoff(None, 60_000), None);

    let dir = tempfile::tempdir().unwrap();
    let record = dir.path().join("timeline.jsonl");
    let rows = [
        json!({"s": 1, "e": 1, "i": {"type": "user_message", "text": "Hello"}}),
        json!({"s": 2, "e": 2, "i": {"type": "assistant_message", "text": "Hi there"}}),
        json!({"s": 3, "e": 3, "i": {"type": "user_message", "text": "Next question"}}),
    ];
    let body: String = rows.iter().map(|row| format!("{row}\n")).collect();
    std::fs::write(&record, body).unwrap();

    let handoff = earlier_conversation_handoff(Some(&record), 60_000).expect("handoff text");
    assert_eq!(
        handoff,
        "This conversation began in a session that is no longer there. What was said in it, for context (do not answer it; answer the message after it):\n\n<earlier_conversation>\nUser: Hello\n\nAssistant: Hi there\n</earlier_conversation>"
    );
}

#[test]
fn profile_model_cache_persists_reloads_and_removes_entries() {
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join("provider").join("models.json");
    let cache = ProfileModelCache::new("grok", ".aries/providers/grok/models.json");
    cache.set_test_store(Some(store.clone()));

    let settings = json!({
        "command": "cache-test-cmd",
        "env": {"API_KEY": "top-secret-value"},
    });
    let other_settings = json!({
        "command": "other-cache-test-cmd",
        "env": {"API_KEY": "top-secret-value"},
    });

    let other_env = json!({
        "command": "cache-test-cmd",
        "env": {"API_KEY": "different-secret"},
    });

    assert_eq!(cache.profile(&settings), profile_key("grok", &settings));
    assert_ne!(cache.profile(&settings), cache.profile(&other_settings));
    assert_ne!(cache.profile(&settings), cache.profile(&other_env));
    assert_eq!(cache.profile(&settings).len(), 16);
    assert_eq!(cache.get(&settings), None);

    assert!(!cache.update(&settings, |prev| {
        assert!(prev.is_none());
        None
    }));
    assert!(!store.exists());

    let first = vec![json!({"id": "m1", "label": "Model 1"})];
    assert!(cache.update(&settings, |prev| {
        assert!(prev.is_none());
        Some(first.clone())
    }));
    assert_eq!(cache.get(&settings), Some(first.clone()));

    assert!(!cache.update(&settings, |prev| {
        assert_eq!(prev, Some(&first));
        Some(first.clone())
    }));

    let on_disk = std::fs::read_to_string(&store).unwrap();
    assert!(!on_disk.contains("top-secret-value"));
    assert!(on_disk.contains("Model 1"));

    cache.reset_memory();
    assert_eq!(cache.get(&settings), Some(first));

    let second = vec![json!({"id": "m2", "label": "Model 2"})];
    assert!(cache.update(&settings, |_| Some(second.clone())));
    cache.reset_memory();
    assert_eq!(cache.get(&settings), Some(second));

    cache.remove(&settings);
    assert_eq!(cache.get(&settings), None);
    cache.reset_memory();
    assert_eq!(cache.get(&settings), None);
}

#[cfg(unix)]
#[tokio::test]
async fn json_rpc_handles_call_with_requests_notifications_and_tracking() {
    use std::{path::PathBuf, process::Stdio, time::Duration};

    let mut disconnected: JsonRpc<&'static str> = JsonRpc::new();
    assert!(!disconnected.is_alive());
    assert!(disconnected.process().is_none());
    let stopped_err = disconnected
        .call_with("initialize", json!({}), "Mock CLI", |_| {})
        .await
        .unwrap_err();
    assert_eq!(stopped_err.to_string(), "Mock CLI stopped");

    let script = concat!(
        "IFS= read -r call1 || exit 2\n",
        "printf '%s\\n' 'ignored noise'\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"n\":1}}'\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"fs/read\",\"params\":{}}'\n",
        "IFS= read -r refused || exit 3\n",
        "case \"$refused\" in\n",
        "  *'\"id\":99'*'-32601'*|*-32601*'\"id\":99'*) ;;\n",
        "  *) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-1,\"message\":\"bad refusal\"}}'; exit 0 ;;\n",
        "esac\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ready\":true}}'\n",
        "IFS= read -r call2 || exit 4\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"auth required\"}}'\n",
        "IFS= read -r req3 || exit 5\n",
        "IFS= read -r req4 || exit 6\n",
        "IFS= read -r note || exit 7\n",
        "IFS= read -r resp || exit 8\n",
        "IFS= read -r deny || exit 9\n",
        "printf '%s\\n' \"$req3\"\n",
        "printf '%s\\n' \"$req4\"\n",
        "printf '%s\\n' \"$note\"\n",
        "printf '%s\\n' \"$resp\"\n",
        "printf '%s\\n' \"$deny\"\n",
        "exit 0\n",
    );
    let mut command = tokio::process::Command::new("sh");
    command.args(["-c", script]).stderr(Stdio::piped());
    let process = Process::from_command("mock-rpc", PathBuf::from("/bin/sh"), command).unwrap();

    let mut rpc: JsonRpc<&'static str> = JsonRpc::new();
    rpc.attach(process);
    assert!(rpc.is_alive());
    assert!(rpc.process().is_some());

    let run = async {
        let mut notifications = Vec::new();
        let ok = rpc
            .call_with("initialize", json!({"v": 1}), "Mock CLI", |msg| {
                notifications.push(msg.clone());
            })
            .await
            .unwrap();
        assert_eq!(ok, Ok(json!({"ready": true})));
        assert_eq!(
            notifications,
            vec![json!({"jsonrpc": "2.0", "method": "session/update", "params": {"n": 1}})]
        );

        let rpc_err = rpc
            .call_with("session/new", json!({}), "Mock CLI", |_| {})
            .await
            .unwrap();
        assert_eq!(
            rpc_err,
            Err(RpcError {
                code: -32000,
                message: "auth required".to_owned(),
            })
        );

        let id3 = rpc
            .request("prompt", json!({"p": 1}), "keep")
            .await
            .unwrap();
        let id4 = rpc.request("suggest", json!({}), "drop").await.unwrap();
        rpc.retain_sent(|_, tag| *tag != "drop");
        assert_eq!(rpc.take_sent(id4), None);
        assert_eq!(rpc.take_sent(id3), Some("keep"));

        rpc.notify("session/cancel", json!({"sessionId": "s1"}))
            .await
            .unwrap();
        rpc.respond(&json!(55), json!({"outcome": "approved"}))
            .await
            .unwrap();
        rpc.refuse_unsupported(&json!(56), "unsupported")
            .await
            .unwrap();

        let echoed_req3: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert_eq!(echoed_req3["id"], id3);
        assert_eq!(echoed_req3["method"], "prompt");

        let echoed_req4: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert_eq!(echoed_req4["id"], id4);
        assert_eq!(echoed_req4["method"], "suggest");

        let echoed_note: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert_eq!(echoed_note["method"], "session/cancel");
        assert!(echoed_note["id"].is_null());

        let echoed_resp: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert_eq!(echoed_resp["id"], 55);
        assert_eq!(echoed_resp["result"], json!({"outcome": "approved"}));

        let echoed_deny: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert_eq!(echoed_deny["id"], 56);
        assert_eq!(echoed_deny["error"]["code"], -32601);
        assert_eq!(echoed_deny["error"]["message"], "unsupported");

        assert!(rpc.next_line().await.is_none());
        let ended = rpc.take_process().unwrap().ended().await;
        assert!(ended.contains("0"), "unexpected exit status: {ended}");
        assert!(!rpc.is_alive());
    };
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("json rpc test timed out");

    rpc.reset();
    assert!(!rpc.is_alive());
}

#[cfg(unix)]
#[tokio::test]
async fn rpc_client_call_result_exposes_error_code_and_process_state() {
    use std::{path::PathBuf, process::Stdio, time::Duration};

    let script = concat!(
        "IFS= read -r req1 || exit 2\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000,\"message\":\"sign in required\"}}'\n",
        "IFS= read -r req2 || exit 3\n",
        "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"models\":[\"a\"]}}'\n",
        "IFS= read -r req3 || exit 4\n",
        "exit 1\n",
    );
    let mut command = tokio::process::Command::new("sh");
    command.args(["-c", script]).stderr(Stdio::piped());
    let process = Process::from_command("mock-cli", PathBuf::from("/bin/sh"), command).unwrap();
    let mut client = RpcClient::new(process, "Mock CLI");
    assert!(client.process().is_some());

    let run = async {
        let auth_err = client.call_result("session/new", json!({})).await.unwrap();
        assert_eq!(
            auth_err,
            Err(RpcError {
                code: -32000,
                message: "sign in required".to_owned(),
            })
        );

        let ok = client.call_result("session/new", json!({})).await.unwrap();
        assert_eq!(ok, Ok(json!({"models": ["a"]})));

        let eof = client.call_result("session/close", json!({})).await;
        assert!(eof.is_err());
        assert!(client.process().is_none());
    };
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("rpc client call_result test timed out");
}

#[test]
fn session_core_tracks_turn_lifecycle_replies_asks_and_stop_outcome() {
    let events: Rc<RefCell<Vec<Event>>> = Rc::new(RefCell::new(Vec::new()));
    let sink = Rc::clone(&events);
    let mut emit: Emit = Box::new(move |event| sink.borrow_mut().push(event));

    let mut core = SessionCore::new();
    let mut asks: HashMap<String, Value> = HashMap::new();
    assert!(!core.busy);
    assert!(!core.restart);
    assert!(!core.finish_idle(&mut emit, &mut asks));
    assert!(events.borrow().is_empty());

    core.stopping = true;
    core.retries = 3;
    core.outcome = Outcome::failed("stale");
    core.begin(&mut emit);
    assert!(core.busy);
    assert!(!core.stopping);
    assert_eq!(core.retries, 0);
    assert_eq!(core.outcome, Outcome::Completed);

    core.reply(&mut emit, "first");
    assert!(core.spoke);
    core.fresh = true;
    core.reply(&mut emit, "second");
    core.item(&mut emit, json!({"type": "tool"}));
    assert!(!core.spoke);
    core.fresh = true;
    core.reply(&mut emit, "third");

    core.stopping = true;
    assert_eq!(
        core.outcome_on_stop("Mock CLI", "exit 1"),
        Outcome::Canceled
    );
    core.stopping = false;
    assert_eq!(
        core.outcome_on_stop("Mock CLI", "exit 1").failure_message(),
        Some("Mock CLI stopped (exit 1)")
    );

    asks.insert("ask-1".to_owned(), json!({}));
    core.outcome = Outcome::Canceled;
    assert!(core.finish_idle(&mut emit, &mut asks));
    assert!(!core.busy);
    assert!(!core.spoke);
    assert!(asks.is_empty());
    assert_eq!(core.outcome, Outcome::Completed);

    let recorded = events.borrow();
    assert!(matches!(recorded[0], Event::Busy));
    assert!(matches!(&recorded[1], Event::Item(v) if v["text"] == "first"));
    assert!(matches!(&recorded[2], Event::Item(v) if v["text"] == "\n\nsecond"));
    assert!(matches!(&recorded[3], Event::Item(v) if v["type"] == "tool"));
    assert!(matches!(&recorded[4], Event::Item(v) if v["text"] == "third"));
    assert!(matches!(&recorded[5], Event::Settled(id) if id == "ask-1"));
    assert!(matches!(&recorded[6], Event::Idle(Outcome::Canceled)));
}
