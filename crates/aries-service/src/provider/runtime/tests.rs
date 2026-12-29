use super::{
    process::Process,
    rpc::RpcClient,
    turn::{earlier_conversation_handoff, resolved_extra_dirs},
};
use crate::{
    policy::{AccessPolicy, OrchestrationPolicy},
    provider::contract::Start,
};
use serde_json::{Value, json};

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
