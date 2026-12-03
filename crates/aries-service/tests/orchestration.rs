#![cfg(unix)]

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Service(tempfile::TempDir);

impl Service {
    fn start(&self) {
        let result = Command::new(env!("CARGO_BIN_EXE_aries-service"))
            .args(["daemon", "start", "--home"])
            .arg(self.0.path())
            .env("ARIES_SERVICE_LISTEN", "127.0.0.1:0")
            .env(
                "PATH",
                std::env::join_paths([
                    self.0.path(),
                    Path::new("/opt/homebrew/bin"),
                    Path::new("/usr/local/bin"),
                    Path::new("/usr/bin"),
                    Path::new("/bin"),
                ])
                .unwrap(),
            )
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    async fn connect(&self) -> Socket {
        let home = self.0.path();
        let pid: Value =
            serde_json::from_slice(&fs::read(home.join("aries.pid")).unwrap()).unwrap();
        let url = format!("ws://{}/ws", pid["listen"].as_str().unwrap());
        let (mut socket, _) = connect_async(url).await.unwrap();
        let token = fs::read_to_string(home.join("local-credential")).unwrap();
        socket
            .send(Message::text(
                json!({"type":"hello","protocolVersion":1,"auth":{"kind":"localCredential","token":token}})
                    .to_string(),
            ))
            .await
            .unwrap();
        let hello = read(&mut socket).await;
        assert_eq!(hello.pointer("/message/payload/status").unwrap(), "server_info");
        socket
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        let _ = Command::new(env!("CARGO_BIN_EXE_aries-service"))
            .args(["daemon", "stop", "--home"])
            .arg(self.0.path())
            .output();
    }
}

async fn read(socket: &mut Socket) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(20), socket.next())
        .await
        .expect("timed out waiting for ws frame")
        .expect("socket closed")
        .expect("ws frame");
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn ask(socket: &mut Socket, mut request: Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    request["requestId"] = json!(id);
    socket
        .send(Message::text(
            json!({"type":"session","message":request}).to_string(),
        ))
        .await
        .unwrap();
    loop {
        let frame = read(socket).await;
        if frame.pointer("/message/payload/requestId") == Some(&json!(id)) {
            return frame["message"].clone();
        }
    }
}

async fn wait_turn_done(socket: &mut Socket, agent_id: &str) {
    loop {
        let frame = read(socket).await;
        if frame.pointer("/message/type").and_then(Value::as_str) == Some("agent_stream")
            && frame.pointer("/message/payload/agentId").and_then(Value::as_str) == Some(agent_id)
        {
            match frame
                .pointer("/message/payload/event/type")
                .and_then(Value::as_str)
            {
                Some("turn_completed") => return,
                Some("turn_failed") => panic!("turn failed unexpectedly: {frame}"),
                _ => {}
            }
        }
    }
}

fn install(dir: &Path, name: &str, script: &str) {
    let cli = dir.join(name);
    fs::write(&cli, script).unwrap();
    fs::set_permissions(cli, fs::Permissions::from_mode(0o700)).unwrap();
}

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    run(&["init", "-b", "main"]);
    fs::write(dir.join("hello.txt"), "initial\n").unwrap();
    run(&["add", "."]);
    run(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "init",
    ]);
}

/// Mock `claude` CLI: speaks stream-json, logs received prompts to `$CLAUDE_LOG` if set,
/// and optionally invokes `aries delegate` when asked to delegate.
fn install_mock_claude(dir: &Path, log_path: &Path) {
    let script = format!(
        r#"#!/bin/sh
LOG="{}"
printf 'ARGS:%s\n' "$*" >> "$LOG.args"
SID="claude-sess-1"
case " $* " in *" --fork-session "*) SID="claude-fork-1" ;; esac
say() {{ printf '%s\n' "$1"; }}
say "{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"$SID\"}}"
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{}}}}}}"
            ;;
        *'"request_id":"ask-defer"'*)
            say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Permission granted and turn 1 finished."}}]}}}}'
            say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            ;;
        *'"type":"user"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q "DELEGATE_COHORT"; then
                aries delegate --to codex --group g1 --label w1 "Edit worker1" >/dev/null
                aries delegate --to codex --group g1 --label w2 "Edit worker2" >/dev/null
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Dispatched two codex workers."}}]}}}}'
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            elif printf '%s' "$line" | grep -q "DELEGATE_AND_ASK"; then
                aries delegate --to codex --label deferred "Edit worker1" >/dev/null
                say '{{"type":"control_request","request_id":"ask-defer","request":{{"subtype":"can_use_tool","tool_name":"Bash","input":{{"command":"echo ok"}},"tool_use_id":"tool-defer"}}}}'
            elif printf '%s' "$line" | grep -q "Aries Worker Results"; then
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Synthesized coalesced cohort results."}}]}}}}'
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            else
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Claude analyzed the goal."}}]}}}}'
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            fi
            ;;
    esac
done
"#,
        log_path.display()
    );
    install(dir, "claude", &script);
}

/// Mock `codex` CLI: speaks app-server JSON-RPC, logs prompts to `$CODEX_LOG`,
/// creates a file in its cwd when asked to edit (`Edit worker1` / `Edit worker2`),
/// and checks `REVERSE_CHAT_FORBIDDEN` if asked.
fn install_mock_codex(dir: &Path, log_path: &Path) {
    let script = format!(
        r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            printf '%s\n' "$line" >> "$LOG.rpc"
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-sess-1\"}}}}}}" ;;
            esac ;;
        *'"method":"thread/fork"'*)
            printf '%s\n' "$line" >> "$LOG.rpc"
            if [ -f "$LOG.fail_fork" ]; then
                say "{{\"id\":$id,\"error\":{{\"code\":-32000,\"message\":\"no rollout found\"}}}}"
            else
                say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-fork-1\"}}}}}}"
            fi ;;
        *'"method":"thread/name/set"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-sess-1\"}}}}}}" ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                reply="Mock Thread Title"
            else
                printf '%s\n' "$line" >> "$LOG"
                reply="Codex completed."
                if printf '%s' "$line" | grep -q "Edit worker1"; then
                    printf 'from-worker-1\n' > worker1.txt
                    reply="Created worker1.txt"
                elif printf '%s' "$line" | grep -q "Edit worker2"; then
                    printf 'from-worker-2\n' > worker2.txt
                    reply="Created worker2.txt"
                elif printf '%s' "$line" | grep -q "TRY_REVERSE"; then
                    parent_id=$(printf '%s' "$line" | sed -n 's/.*PARENT=\([a-zA-Z0-9-]*\).*/\1/p')
                    if aries worker send "$parent_id" "hello upstream" 2>>"$LOG.rev"; then
                        reply="REVERSE_ALLOWED"
                    else
                        reply="REVERSE_BLOCKED"
                    fi
                fi
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"turn-1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"turn-1"}}}}}}'
            say '{{"method":"item/started","params":{{"item":{{"type":"agentMessage","id":"m1","text":""}}}}}}'
            say "{{\"method\":\"item/agentMessage/delta\",\"params\":{{\"itemId\":\"m1\",\"delta\":\"$reply\"}}}}"
            say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"agentMessage\",\"id\":\"m1\",\"text\":\"$reply\"}}}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"turn-1","status":"completed"}}}}}}' ;;
    esac
done
"#,
        log_path.display()
    );
    install(dir, "codex", &script);
}

#[tokio::test]
async fn in_place_handoff_switches_provider_with_segment_and_clean_timeline() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let claude_log = service.0.path().join("claude.log");
    let codex_log = service.0.path().join("codex.log");
    install_mock_claude(service.0.path(), &claude_log);
    install_mock_codex(service.0.path(), &codex_log);
    service.start();

    let mut sock = service.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {
                "config": {"provider": "claude", "model": "claude-opus-4-6", "modeId": "auto"},
                "initialPrompt": "Design the cache layer"
            }
        }),
    )
    .await;
    let agent_id = created["payload"]["agent"]["id"].as_str().unwrap().to_owned();
    assert!(created["payload"]["agent"]["agentToken"].is_null());
    wait_turn_done(&mut sock, &agent_id).await;

    // 1. Prepare structured brief.
    let prep = ask(
        &mut sock,
        json!({"type": "agent.handoff.prepare.request", "agentId": agent_id}),
    )
    .await;
    let brief = prep["payload"]["brief"].as_str().unwrap();
    assert!(brief.contains("Design the cache layer"), "{brief}");

    // 2. Seamless in-place switch to Codex with edited brief.
    let handed = ask(
        &mut sock,
        json!({
            "type": "agent.handoff.request",
            "agentId": agent_id,
            "provider": "codex",
            "model": "gpt-5.4",
            "mode": "in_place",
            "brief": "Edited brief: implement LRU cache in Rust."
        }),
    )
    .await;
    assert_eq!(handed["payload"]["mode"], "in_place");
    assert_eq!(handed["payload"]["agent"]["provider"], "codex");
    assert_eq!(handed["payload"]["agent"]["segments"].as_array().unwrap().len(), 1);
    assert!(handed["payload"]["agent"]["pendingHandoff"].is_null());

    // 3. Next user message automatically delivers the handoff brief to Codex
    // while keeping the visible timeline user_message crisp.
    ask(
        &mut sock,
        json!({
            "type": "send_agent_message_request",
            "agentId": agent_id,
            "text": "Go ahead and implement it."
        }),
    )
    .await;
    wait_turn_done(&mut sock, &agent_id).await;

    let codex_received = fs::read_to_string(&codex_log).unwrap();
    assert!(
        codex_received.contains("Edited brief: implement LRU cache in Rust."),
        "{codex_received}"
    );
    assert!(
        codex_received.contains("Go ahead and implement it."),
        "{codex_received}"
    );

    let tl = ask(
        &mut sock,
        json!({"type": "fetch_agent_timeline_request", "agentId": agent_id}),
    )
    .await;
    let entries = tl["payload"]["entries"].as_array().unwrap();
    assert!(entries.iter().any(|e| e["item"]["type"] == "handoff"
        && e["item"]["fromProvider"] == "claude"
        && e["item"]["toProvider"] == "codex"));
    let second_user = entries
        .iter()
        .filter(|e| e["item"]["type"] == "user_message")
        .nth(1)
        .unwrap();
    assert_eq!(second_user["item"]["text"], "Go ahead and implement it.");
}

#[tokio::test]
async fn cross_provider_delegation_coalesces_cohort_applies_worktree_and_blocks_reverse_chat() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let claude_log = service.0.path().join("claude.log");
    let codex_log = service.0.path().join("codex.log");
    install_mock_claude(service.0.path(), &claude_log);
    install_mock_codex(service.0.path(), &codex_log);
    service.start();

    let mut sock = service.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "auto"},
                "initialPrompt": "DELEGATE_COHORT"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"].as_str().unwrap().to_owned();
    // Wait for parent turn 1 (dispatches 2 codex workers in group g1)
    wait_turn_done(&mut sock, &parent_id).await;
    // Wait for parent turn 2 (automatically triggered ONCE after BOTH workers finish!)
    wait_turn_done(&mut sock, &parent_id).await;

    let claude_received = fs::read_to_string(&claude_log).unwrap();
    assert!(
        claude_received.contains("Aries Worker Results"),
        "expected coalesced worker results: {claude_received}"
    );
    assert!(
        claude_received.contains("Created worker1.txt")
            && claude_received.contains("Created worker2.txt"),
        "expected BOTH cohort workers in one wakeup: {claude_received}"
    );

    // List workers and verify isolated worktrees + apply one back to parent repo!
    let listed = ask(
        &mut sock,
        json!({"type": "agent.worker.list.request", "parentAgentId": parent_id}),
    )
    .await;
    let workers = listed["payload"]["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 2);
    for w in workers {
        assert_eq!(w["provider"], "codex");
        assert_eq!(w["lineage"]["isolation"], "worktree");
        assert_eq!(w["lineage"]["visibility"], "supervised");
        assert_ne!(w["cwd"].as_str().unwrap(), repo.path().to_str().unwrap());
    }

    let w1_id = workers
        .iter()
        .find(|w| w["lineage"]["label"] == "w1")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let applied = ask(
        &mut sock,
        json!({"type": "agent.worker.apply.request", "workerId": w1_id, "removeWorktree": true}),
    )
    .await;
    assert_eq!(applied["payload"]["applied"], true);
    assert_eq!(
        fs::read_to_string(repo.path().join("worker1.txt")).unwrap(),
        "from-worker-1\n"
    );

    // Promote w2 to top-level sidebar visibility.
    let w2_id = workers
        .iter()
        .find(|w| w["lineage"]["label"] == "w2")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let promoted = ask(
        &mut sock,
        json!({"type": "agent.worker.promote.request", "workerId": w2_id}),
    )
    .await;
    assert_eq!(promoted["payload"]["agent"]["lineage"]["visibility"], "promoted");

    // Verify read-only reviewer shares parent cwd (sees worker1.txt!) & enforces read-only mode.
    let rev = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "reviewer",
            "prompt": format!("TRY_REVERSE PARENT={parent_id}")
        }),
    )
    .await;
    let rev_id = rev["payload"]["workerId"].as_str().unwrap().to_owned();
    assert_eq!(rev["payload"]["isolation"], "shared-readonly");
    assert_eq!(rev["payload"]["agent"]["currentModeId"], "read-only");
    assert_eq!(
        fs::canonicalize(rev["payload"]["agent"]["cwd"].as_str().unwrap()).unwrap(),
        fs::canonicalize(repo.path()).unwrap()
    );
    wait_turn_done(&mut sock, &rev_id).await;

    // Confirm REVERSE_CHAT_FORBIDDEN blocked the child from messaging its parent!
    let rev_stderr = fs::read_to_string(service.0.path().join("codex.log.rev")).unwrap();
    assert!(
        rev_stderr.contains("REVERSE_CHAT_FORBIDDEN"),
        "expected REVERSE_CHAT_FORBIDDEN, got: {rev_stderr}"
    );
}

#[test]
fn mcp_orch_stdio_exposes_single_compact_tool() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["mcp-orch", "--home"])
        .arg(dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}})
        )
        .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    let tools = lines[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "aries_orch");
    assert!(serde_json::to_string(&tools[0]).unwrap().len() < 800);
}

#[tokio::test]
async fn defer_not_skip_waits_for_permission_and_stop_barrier_resumes_cleanly() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let claude_log = service.0.path().join("claude.log");
    let codex_log = service.0.path().join("codex.log");
    install_mock_claude(service.0.path(), &claude_log);
    install_mock_codex(service.0.path(), &codex_log);
    service.start();

    let mut sock = service.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "auto"},
                "initialPrompt": "DELEGATE_AND_ASK"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"].as_str().unwrap().to_owned();

    // Wait until BOTH:
    // 1. Parent emits `permission_requested` (pending human decision)
    // 2. The delegated Codex worker completes while parent is still waiting!
    let mut perm_id: Option<String> = None;
    let mut worker_done = false;
    while perm_id.is_none() || !worker_done {
        let frame = read(&mut sock).await;
        if frame.pointer("/message/type").and_then(Value::as_str) != Some("agent_stream") {
            continue;
        }
        let aid = frame
            .pointer("/message/payload/agentId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let ev = frame
            .pointer("/message/payload/event/type")
            .and_then(Value::as_str);
        if aid == parent_id && ev == Some("permission_requested") {
            perm_id = frame
                .pointer("/message/payload/event/request/id")
                .and_then(Value::as_str)
                .map(str::to_owned);
        } else if aid != parent_id && ev == Some("turn_completed") {
            worker_done = true;
        }
    }
    // Give the async diff_summary settlement a brief moment to enqueue into inbox.
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Defer-not-Skip: parent MUST NOT have been woken with worker results while blocked on permission!
    let log_before = fs::read_to_string(&claude_log).unwrap();
    assert!(
        !log_before.contains("Aries Worker Results"),
        "inbox should defer while parent awaits human permission: {log_before}"
    );

    // Approve the pending permission -> parent finishes turn 1 -> inbox flushes automatically on turn 2!
    sock.send(Message::text(
        json!({
            "type": "session",
            "message": {
                "type": "agent_permission_response",
                "agentId": parent_id,
                "requestId": perm_id.unwrap(),
                "response": {"behavior": "allow"}
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    wait_turn_done(&mut sock, &parent_id).await; // turn 1 completes
    wait_turn_done(&mut sock, &parent_id).await; // turn 2 (deferred inbox delivery) completes!

    let log_after = fs::read_to_string(&claude_log).unwrap();
    assert!(
        log_after.contains("Aries Worker Results") && log_after.contains("Created worker1.txt"),
        "expected deferred inbox result after permission settled: {log_after}"
    );

    // Now test Whole-Tree Stop Barrier + 1-click `agent.inbox.resume.request`:
    ask(
        &mut sock,
        json!({"type": "cancel_agent_request", "agentId": parent_id}),
    )
    .await;

    // Spawn a notifying worker directly while stop barrier is active -> its result should queue, NOT wake parent.
    let w2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "notifyParent": true,
            "label": "held-until-resume",
            "prompt": "Edit worker2"
        }),
    )
    .await;
    let w2_id = w2["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &w2_id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    let log_stopped = fs::read_to_string(&claude_log).unwrap();
    assert!(
        !log_stopped.contains("Created worker2.txt"),
        "stop barrier should hold worker2 delivery until resumed: {log_stopped}"
    );

    // 1-click resume clears stop barrier AND flushes the queued worker2 result!
    let resumed = ask(
        &mut sock,
        json!({"type": "agent.inbox.resume.request", "agentId": parent_id}),
    )
    .await;
    assert_eq!(resumed["payload"]["remainingInbox"], 0);
    wait_turn_done(&mut sock, &parent_id).await;

    let log_resumed = fs::read_to_string(&claude_log).unwrap();
    assert!(
        log_resumed.contains("Created worker2.txt"),
        "expected worker2 delivery after resume: {log_resumed}"
    );
}

#[tokio::test]
async fn side_chat_uses_native_fork_and_readonly_isolation_with_portable_fallback() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    let repo_dir = repo.path().canonicalize().unwrap();
    init_git_repo(&repo_dir);

    let claude_log = svc.0.path().join("claude.log");
    let codex_log = svc.0.path().join("codex.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);

    svc.start();
    let mut sock = svc.connect().await;

    // 1. Start a Codex parent conversation so it acquires a native thread ID.
    let codex_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "codex", "modeId": "auto" },
                "initialPrompt": "Refactor auth module"
            }
        }),
    )
    .await;
    let codex_parent_id = codex_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &codex_parent_id).await;

    // 2. Same-provider Codex /btw side chat -> native `thread/fork` + kernel read-only sandbox with approvalPolicy=never.
    let codex_side = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": codex_parent_id,
            "to": "codex",
            "role": "side",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "label": "Progress?",
            "prompt": "How is progress?"
        }),
    )
    .await;
    assert!(codex_side["payload"]["agent"].get("forkFrom").is_none());
    assert!(codex_side["payload"]["agent"].get("forkFallbackContext").is_none());
    let codex_side_id = codex_side["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &codex_side_id).await;

    let codex_rpc = fs::read_to_string(codex_log.with_extension("log.rpc")).unwrap();
    assert!(
        codex_rpc.contains("\"method\":\"thread/fork\"")
            && codex_rpc.contains("\"threadId\":\"codex-sess-1\"")
            && codex_rpc.contains("\"sandbox\":\"read-only\"")
            && codex_rpc.contains("\"approvalPolicy\":\"never\""),
        "expected native thread/fork + readonly never-ask sandbox: {codex_rpc}"
    );
    let listed = ask(&mut sock, json!({"type": "fetch_agents_request"})).await;
    let codex_side_rec = listed["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == codex_side_id)
        .unwrap();
    assert_eq!(codex_side_rec["lineage"]["contextMode"], "fork");

    // 3. Simulated Codex fork failure -> seamlessly falls back to `thread/start` with portable parent context + git snapshot.
    fs::write(codex_log.with_extension("log.fail_fork"), "1").unwrap();
    let codex_fallback = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": codex_parent_id,
            "to": "codex",
            "role": "side",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "label": "Fallback?",
            "prompt": "What branch are we on?"
        }),
    )
    .await;
    let codex_fb_id = codex_fallback["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &codex_fb_id).await;

    let codex_rpc_after = fs::read_to_string(codex_log.with_extension("log.rpc")).unwrap();
    assert!(
        codex_rpc_after.contains("Refactor auth module") && codex_rpc_after.contains("Branch: main"),
        "expected portable brief + git snapshot in fallback thread/start: {codex_rpc_after}"
    );
    let listed2 = ask(&mut sock, json!({"type": "fetch_agents_request"})).await;
    let codex_fb_rec = listed2["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == codex_fb_id)
        .unwrap();
    assert_eq!(codex_fb_rec["lineage"]["contextMode"], "brief");

    // 4. Cross-provider /btw (Codex parent -> Claude side chat): strips write/Bash tools and passes portable brief via --append-system-prompt.
    let cross_side = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": codex_parent_id,
            "to": "claude",
            "role": "side",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "label": "Cross Claude",
            "prompt": "Summarize progress"
        }),
    )
    .await;
    let cross_side_id = cross_side["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &cross_side_id).await;

    let claude_args = fs::read_to_string(claude_log.with_extension("log.args")).unwrap();
    assert!(
        claude_args.contains("--disallowedTools Edit")
            && claude_args.contains("--disallowedTools Bash")
            && claude_args.contains("--disallowedTools ExitPlanMode")
            && claude_args.contains("--append-system-prompt")
            && claude_args.contains("Refactor auth module")
            && claude_args.contains("Branch: main"),
        "expected cross-provider Claude side chat with disallowedTools + portable brief: {claude_args}"
    );
    let listed3 = ask(&mut sock, json!({"type": "fetch_agents_request"})).await;
    let cross_rec = listed3["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == cross_side_id)
        .unwrap();
    assert_eq!(cross_rec["lineage"]["contextMode"], "brief");

    // 5. Same-provider Claude /btw -> uses native `--resume <parent> --fork-session` without mutating system prompt.
    let claude_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Ship feature X"
            }
        }),
    )
    .await;
    let claude_parent_id = claude_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &claude_parent_id).await;

    let claude_side = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": claude_parent_id,
            "to": "claude",
            "role": "side",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "label": "Claude Fork",
            "prompt": "Status?"
        }),
    )
    .await;
    let claude_side_id = claude_side["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &claude_side_id).await;

    let claude_args_after = fs::read_to_string(claude_log.with_extension("log.args")).unwrap();
    let fork_line = claude_args_after
        .lines()
        .find(|l| l.contains("--fork-session"))
        .expect("expected --fork-session invocation");
    assert!(
        fork_line.contains("--resume claude-sess-1")
            && fork_line.contains("--disallowedTools Bash")
            && !fork_line.contains("--append-system-prompt"),
        "expected native Claude fork keeping prompt cache untouched: {fork_line}"
    );
    let listed4 = ask(&mut sock, json!({"type": "fetch_agents_request"})).await;
    let claude_side_rec = listed4["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == claude_side_id)
        .unwrap();
    assert_eq!(claude_side_rec["lineage"]["contextMode"], "fork");
}
