use crate::harness::{Service, Socket, ask_with_timeout, connect_ws, install, read_timeout, send};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

trait OrchestrationService {
    fn start(&self);
    async fn connect(&self) -> Socket;
}

impl OrchestrationService for Service {
    fn start(&self) {
        let result = self
            .daemon_cmd(
                "start",
                &[
                    Path::new("/opt/homebrew/bin"),
                    Path::new("/usr/local/bin"),
                    Path::new("/usr/bin"),
                    Path::new("/bin"),
                ],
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
        let mut socket = connect_ws(self.0.path()).await;
        let token = self.local_credential();
        send(
            &mut socket,
            json!({"type":"hello","protocolVersion":1,"auth":{"kind":"localCredential","token":token}}),
        )
        .await;
        let hello = read(&mut socket).await;
        assert_eq!(
            hello.pointer("/message/payload/status").unwrap(),
            "server_info"
        );
        socket
    }
}

async fn read(socket: &mut Socket) -> Value {
    read_timeout(socket, Duration::from_secs(30)).await
}

async fn ask(socket: &mut Socket, request: Value) -> Value {
    ask_with_timeout(socket, request, Duration::from_secs(30)).await
}

async fn wait_turn_done(socket: &mut Socket, agent_id: &str) {
    loop {
        let frame = read(socket).await;
        if frame.pointer("/message/type").and_then(Value::as_str) == Some("agent_stream")
            && frame
                .pointer("/message/payload/agentId")
                .and_then(Value::as_str)
                == Some(agent_id)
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

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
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
            elif printf '%s' "$line" | grep -q "Saved Aries role references: @auditor" && printf '%s' "$line" | grep -q "check it"; then
                pr=$(sed -n 's/.*We are working on PR \([0-9]*\).*/\1/p' "$LOG" | head -1)
                aries delegate --to @auditor "Inspect the changes in PR $pr. LONG_REPLY" >/dev/null
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Requested a review."}}]}}}}'
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            elif printf '%s' "$line" | grep -q "DELEGATE_REVIEWER"; then
                aries delegate --to codex --role reviewer --label rev "LONG_REPLY" >/dev/null
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Dispatched read-only reviewer."}}]}}}}'
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            elif printf '%s' "$line" | grep -q "DELEGATE_CANCEL_COHORT"; then
                aries delegate --to codex --group g-cancel --label fast "Edit worker1" >/dev/null
                aries delegate --to codex --group g-cancel --label slow "SLOW_WORKER" >/dev/null
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Dispatched fast and slow workers."}}]}}}}'
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
            elif printf '%s' "$line" | grep -q "DELEGATE_AND_ASK"; then
                aries delegate --to codex --label deferred "Edit worker1" >/dev/null
                say '{{"type":"control_request","request_id":"ask-defer","request":{{"subtype":"can_use_tool","tool_name":"Bash","input":{{"command":"echo ok"}},"tool_use_id":"tool-defer"}}}}'
            elif printf '%s' "$line" | grep -q "PEER_SEND_TO="; then
                peer=$(printf '%s' "$line" | sed -n 's/.*PEER_SEND_TO=\([a-zA-Z0-9-]*\).*/\1/p')
                if aries worker send "$peer" "PEER_NOTE: tighten the opening" 2>>"$LOG.peer"; then
                    aries worker send "$peer" "PEER_SECOND" 2>>"$LOG.peer" || true
                    reply="Sent it over."
                else
                    reply="PEER_REFUSED"
                fi
                say "{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"$reply\"}}]}}}}"
                say "{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"$SID\"}}"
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
        *'"method":"turn/interrupt"'*)
            say "{{\"id\":$id,\"result\":{{}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"turn-1","status":"interrupted"}}}}}}' ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                reply="Mock Thread Title"
            else
                printf '%s\n' "$line" >> "$LOG"
                if printf '%s' "$line" | grep -q "SLOW_WORKER"; then
                    say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"turn-1\"}}}}}}"
                    say '{{"method":"turn/started","params":{{"turn":{{"id":"turn-1"}}}}}}'
                    continue
                fi
                reply="Codex completed."
                if printf '%s' "$line" | grep -q "Edit worker1"; then
                    printf 'from-worker-1\n' > worker1.txt
                    reply="Created worker1.txt"
                elif printf '%s' "$line" | grep -q "Edit worker2"; then
                    printf 'from-worker-2\n' > worker2.txt
                    reply="Created worker2.txt"
                elif printf '%s' "$line" | grep -q "LONG_REPLY"; then
                    pad=$(printf 'R%.0s' $(seq 1 4500))
                    reply="REVIEW_HEAD_${{pad}}_REVIEW_TAIL"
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
    let agent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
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
    assert_eq!(
        handed["payload"]["agent"]["segments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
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

/// Mock `claude` CLI that names its session on every turn: "Cache Layer"
/// when asked about the cache layer, else "Eviction Policy".
fn install_titling_claude(dir: &Path) {
    install(
        dir,
        "claude",
        r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
say '{"type":"system","subtype":"init","session_id":"claude-sess-1"}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{}}}"
            ;;
        *'"type":"user"'*)
            case "$line" in
                *'cache layer'*) title="Cache Layer" ;;
                *) title="Eviction Policy" ;;
            esac
            say "{\"type\":\"system\",\"subtype\":\"session_title_changed\",\"title\":\"$title\"}"
            say '{"type":"assistant","message":{"content":[{"type":"text","text":"Done."}]}}'
            say '{"type":"result","subtype":"success","session_id":"claude-sess-1"}'
            ;;
    esac
done
"#,
    );
}

async fn agent_title(sock: &mut Socket, agent_id: &str) -> String {
    let fetched = ask(
        sock,
        json!({"type": "fetch_agent_request", "agentId": agent_id}),
    )
    .await;
    fetched["payload"]["agent"]["title"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

#[tokio::test]
async fn in_place_handoff_keeps_the_name_the_conversation_already_has() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let codex_log = service.0.path().join("codex.log");
    install_titling_claude(service.0.path());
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
                "initialPrompt": "Design the cache layer"
            }
        }),
    )
    .await;
    let agent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &agent_id).await;
    assert_eq!(agent_title(&mut sock, &agent_id).await, "Cache Layer");

    // To Codex and back: Claude starts a session of its own, and names it
    // by what it is asked now.
    for provider in ["codex", "claude"] {
        let handed = ask(
            &mut sock,
            json!({
                "type": "agent.handoff.request",
                "agentId": agent_id,
                "provider": provider,
                "mode": "in_place",
                "brief": "Continue with the eviction policy."
            }),
        )
        .await;
        assert_eq!(handed["payload"]["agent"]["provider"], provider, "{handed}");
        ask(
            &mut sock,
            json!({
                "type": "send_agent_message_request",
                "agentId": agent_id,
                "text": "Now write the eviction policy."
            }),
        )
        .await;
        wait_turn_done(&mut sock, &agent_id).await;
    }

    assert_eq!(agent_title(&mut sock, &agent_id).await, "Cache Layer");
}

#[tokio::test]
async fn handoff_to_a_new_conversation_keeps_a_name_the_user_chose() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let codex_log = service.0.path().join("codex.log");
    install_titling_claude(service.0.path());
    install_mock_codex(service.0.path(), &codex_log);
    service.start();

    let mut sock = service.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {
                "config": {"provider": "codex", "model": "gpt-5.4"},
                "initialPrompt": "Design the cache layer"
            }
        }),
    )
    .await;
    let agent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &agent_id).await;
    ask(
        &mut sock,
        json!({"type": "update_agent_request", "agentId": agent_id, "name": "My cache work"}),
    )
    .await;

    let handed = ask(
        &mut sock,
        json!({
            "type": "agent.handoff.request",
            "agentId": agent_id,
            "provider": "claude",
            "mode": "new_conversation",
            "brief": "Continue with the eviction policy.",
            "initialPrompt": "Now write the eviction policy."
        }),
    )
    .await;
    assert_eq!(handed["payload"]["mode"], "new_conversation", "{handed}");
    let new_id = handed["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(handed["payload"]["agent"]["title"], "My cache work");
    // Claude names its session during the turn.
    wait_turn_done(&mut sock, &new_id).await;
    assert_eq!(agent_title(&mut sock, &new_id).await, "My cache work");
}

#[tokio::test]
async fn role_references_reach_the_lead_and_each_delegation_owns_its_reply() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let home = service.0.path();
    let parent_log = home.join("claude.log");
    let child_log = home.join("codex.log");
    install_mock_claude(home, &parent_log);
    install_mock_codex(home, &child_log);
    let role = json!({
        "id":"r1","name":"auditor","provider":"codex","modeId":"read-only",
        "context":"clean","instructions":"Check the edge cases","notifyParent":false
    });
    fs::write(
        home.join("config.json"),
        json!({"orchestration":{"roles":[role]}}).to_string(),
    )
    .unwrap();
    service.start();
    let mut sock = service.connect().await;
    let created = ask(&mut sock, json!({
        "type":"workspace.create.request", "source":{"kind":"directory","path":repo.path()},
        "agent":{"config":{"provider":"claude","modeId":"default"},"initialPrompt":"We are working on PR 42"}
    })).await;
    let parent = created["payload"]["agent"]["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent).await;
    fs::create_dir_all(home.join("uploads")).unwrap();
    let upload = home.join("uploads/review-input");
    fs::write(&upload, "notes").unwrap();
    let request = json!({
        "type":"send_agent_message_request", "agentId":parent, "messageId":"review-request",
        "attachments":[{"path":upload, "fileName":"@auditor notes"}],
        "text":"@auditor check it", "roleMentions":[{"id":"r1","name":"auditor"}]
    });
    let mut stale = request.clone();
    stale["roleMentions"][0]["id"] = json!("deleted");
    assert_eq!(ask(&mut sock, stale).await["type"], "rpc_error");
    let sent = ask(&mut sock, request.clone()).await;
    assert_ne!(sent["type"], "rpc_error", "{sent}");
    wait_turn_done(&mut sock, parent).await;
    wait_turn_done(&mut sock, parent).await;
    assert_eq!(
        ask(&mut sock, request).await["payload"]["seq"],
        sent["payload"]["seq"]
    );
    let list = json!({"type":"agent.worker.list.request","parentAgentId":parent});
    let workers = ask(&mut sock, list.clone()).await;
    let children = workers["payload"]["workers"].as_array().unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0]["agentRoleId"], "r1");
    assert_eq!(children[0]["lineage"]["managedBy"], "agent");
    assert_eq!(children[0]["lineage"]["notifyParent"], true);
    assert!(children[0]["lineage"].get("userMention").is_none());
    let prompts = fs::read_to_string(&parent_log).unwrap();
    assert!(prompts.contains("@auditor check it") && prompts.contains("_REVIEW_TAIL"));
    assert!(!prompts.contains("Check the edge cases"));
    let setup = fs::read_to_string(child_log.with_extension("log.rpc")).unwrap();
    assert!(setup.contains("Check the edge cases"));
    let child = fs::read_to_string(&child_log).unwrap();
    assert!(child.contains("Inspect the changes in PR 42"));
    assert!(!child.contains("@auditor check it"));
    let timeline = ask(
        &mut sock,
        json!({"type":"fetch_agent_timeline_request","agentId":parent}),
    )
    .await;
    let seen = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["item"]["messageId"] == "review-request")
        .unwrap();
    assert_eq!(seen["item"]["text"], "@auditor check it");
    assert_eq!(seen["item"]["files"], json!(["@auditor notes"]));
    assert!(!seen["item"].to_string().contains("review-input"));

    let independent = ask(
        &mut sock,
        json!({
            "type":"agent.worker.spawn.request","parentAgentId":parent,"to":"@auditor",
            "notifyParent":false,"prompt":"Separate check"
        }),
    )
    .await;
    assert_eq!(
        independent["payload"]["notifyParent"], false,
        "{independent}"
    );
    let worker = independent["payload"]["workerId"].as_str().unwrap();
    wait_turn_done(&mut sock, worker).await;
    let workers = ask(&mut sock, list).await;
    assert_eq!(workers["payload"]["workers"].as_array().unwrap().len(), 2);
    assert_eq!(fs::read_to_string(parent_log).unwrap(), prompts);
    let slow = ask(
        &mut sock,
        json!({
            "type":"agent.worker.spawn.request","parentAgentId":parent,"to":"@auditor",
            "notifyParent":false,"prompt":"SLOW_WORKER"
        }),
    )
    .await;
    let waited = ask(
        &mut sock,
        json!({
            "type":"agent.worker.wait.request","parentAgentId":parent,
            "workerId":slow["payload"]["workerId"],"timeoutSecs":1
        }),
    )
    .await;
    let result = &waited["payload"];
    assert_eq!(result["timedOut"], true, "{waited}");
    assert_eq!(result["stillRunning"][0]["notifyParent"], false);
    assert!(
        result["stillRunning"][0]["next"]
            .as_str()
            .unwrap()
            .contains("independently")
    );
    assert!(result["next"].as_str().unwrap().contains("independent"));
    let read = ask(
        &mut sock,
        json!({
            "type":"agent.worker.read.request","workerId":slow["payload"]["workerId"]
        }),
    )
    .await;
    assert_eq!(read["payload"]["next"], result["stillRunning"][0]["next"]);
}

#[tokio::test]
async fn saved_agent_roles_pin_the_account_and_reuse_its_mode_in_new_chats_and_workers() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let home = service.0.path();
    let codex_log = home.join("codex.log");
    install_mock_codex(home, &codex_log);
    install_mock_claude(home, &home.join("claude.log"));
    service.start();
    let mut sock = service.connect().await;
    let role = json!({
        "id":"test-role", "name":"审查员", "icon":"🪼", "description":"Review changes",
        "provider":"review-account", "model":"chosen-model", "modeId":"auto-review",
        "thinkingOptionId":"high", "instructions":"Use the team review checklist"
    });
    let saved = ask(
        &mut sock,
        json!({
            "type":"set_daemon_config_request", "config":{
                "providers":{"review-account":{"extends":"codex","command":[home.join("codex")]}},
                "orchestration":{"roles":[role], "peerMessageLimit":9}
            }
        }),
    )
    .await;
    assert_eq!(
        saved["payload"]["config"]["orchestration"]["roles"][0], role,
        "{saved}"
    );
    let targets = ask(
        &mut sock,
        json!({"type":"agent.orchestration.targets.request"}),
    )
    .await;
    let account = targets["payload"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "review-account")
        .unwrap();
    assert_eq!(account["roles"][0]["name"], "审查员");
    assert!(account["roles"][0].get("instructions").is_none());
    let route = ask(
        &mut sock,
        json!({
            "type":"agent.orchestration.route.request", "to":"@审查员"
        }),
    )
    .await;
    assert_eq!(route["payload"]["provider"], "review-account", "{route}");
    assert_eq!(route["payload"]["model"], "chosen-model");
    assert_eq!(route["payload"]["usedFallback"], false);
    let config = json!({
        "agentRoleId":"test-role", "provider":"review-account",
        "modeId":"full-access", "thinkingOptionId":"low", "model":"wrong"
    });
    let created = ask(
        &mut sock,
        json!({
            "type":"workspace.create.request",
            "source":{"kind":"directory","path":repo.path()},
            "agent":{"config":config, "initialPrompt":"Review the module"}
        }),
    )
    .await;
    let parent = &created["payload"]["agent"];
    let parent_id = parent["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent_id).await;
    let mention = json!({
        "type":"agent.worker.mention.request", "parentAgentId":parent_id,
        "to":"review-account", "agentRoleId":"test-role","model":"wrong", "modeId":"full-access",
        "isolation":"isolated", "task":"check", "prompt":"Check the diff"
    });
    let mut stale = mention.clone();
    stale["to"] = json!("claude");
    assert_eq!(ask(&mut sock, stale).await["type"], "rpc_error");
    let worker = ask(&mut sock, mention.clone()).await;
    assert_eq!(worker["type"], "agent.worker.mention.response", "{worker}");
    wait_turn_done(&mut sock, parent_id).await;
    let delegated = ask(
        &mut sock,
        json!({
            "type":"agent.worker.spawn.request", "parentAgentId":parent_id, "to":"@审查员",
            "notifyParent":false,"prompt":"Check an isolated change", "isolation":"worktree"
        }),
    )
    .await;
    assert_eq!(
        delegated["type"], "agent.worker.spawn.response",
        "{delegated}"
    );
    let child = &delegated["payload"]["agent"];
    wait_turn_done(&mut sock, child["id"].as_str().unwrap()).await;
    for agent in [parent, &worker["payload"]["agent"], child] {
        assert_eq!(agent["agentRoleId"], "test-role");
        assert_eq!(agent["agentRoleName"], "审查员");
        assert_eq!(agent["provider"], "review-account");
        assert_eq!(agent["model"], "chosen-model");
        assert_eq!(agent["currentModeId"], "auto-review");
        assert_eq!(agent["thinkingOptionId"], "high");
        assert!(agent.get("workerInstructions").is_none());
    }
    let calls = fs::read_to_string(codex_log.with_extension("log.rpc")).unwrap();
    let starts: Vec<Value> = calls
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|msg| msg["method"] == "thread/start" && msg["params"]["ephemeral"] != true)
        .collect();
    assert!(starts.len() >= 3, "{calls}");
    for start in starts {
        let params = &start["params"];
        assert_eq!(params["model"], "chosen-model");
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["approvalsReviewer"], "auto_review");
        assert!(
            params["developerInstructions"]
                .as_str()
                .unwrap()
                .contains("Use the team review checklist")
        );
    }
    let turns = fs::read_to_string(&codex_log).unwrap();
    let calls: Vec<Value> = turns
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|call| call["method"] == "turn/start")
        .collect();
    assert!(calls.len() >= 3, "{turns}");
    for call in calls {
        let params = &call["params"];
        assert_eq!(params["model"], "chosen-model");
        assert_eq!(params["effort"], "high");
        assert_eq!(
            params["collaborationMode"]["settings"]["reasoning_effort"],
            "high"
        );
    }
    let removed = ask(
        &mut sock,
        json!({
            "type":"set_daemon_config_request", "config":{"orchestration":{"roles":[]}}
        }),
    )
    .await;
    assert_eq!(
        removed["payload"]["config"]["orchestration"]["peerMessageLimit"],
        9
    );
    assert_eq!(ask(&mut sock, mention).await["type"], "rpc_error");
    let git_state = || {
        [
            ["worktree", "list", "--porcelain"],
            ["branch", "--list", "--format=%(refname)"],
        ]
        .map(|args| {
            let output = Command::new("git")
                .current_dir(repo.path())
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success());
            output.stdout
        })
    };
    let before = git_state();
    let stale = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {
                "kind": "worktree", "cwd": repo.path(), "branchName": "stale-role", "baseBranch": "main"
            },
            "agent": {"config": config}
        }),
    ).await;
    assert_eq!(stale["type"], "rpc_error", "{stale}");
    assert_eq!(stale["payload"]["error"], "This role no longer exists");
    assert_eq!(git_state(), before);
    let sparse = json!({"id":"test-role","name":"默认","provider":"review-account"});
    let model = json!({
        "id": "default-model",
        "isDefault": true,
        "defaultThinkingOptionId": "medium",
        "thinkingOptions": [{"id":"medium"},{"id":"high"}]
    });
    let saved = ask(
        &mut sock,
        json!({
            "type": "set_daemon_config_request",
            "config": {
                "providers": {"review-account": {"defaultThinking": "high", "models": [model]}},
                "orchestration": {"roles": [sparse]}
            }
        }),
    )
    .await;
    assert_ne!(saved["type"], "rpc_error", "{saved}");
    let defaults = ask(
        &mut sock,
        json!({
            "type":"create_agent_request","workspaceId":parent["workspaceId"],"config":config
        }),
    )
    .await;
    let default_agent = &defaults["payload"]["agent"];
    assert_eq!(default_agent["model"], "default-model", "{defaults}");
    assert_eq!(default_agent["currentModeId"], "auto");
    assert_eq!(default_agent["thinkingOptionId"], "high");
    let delegated = ask(
        &mut sock,
        json!({
            "type":"agent.worker.spawn.request", "parentAgentId":parent_id, "to":"@默认",
            "notifyParent":false,"prompt":"Check the default effort", "isolation":"worktree"
        }),
    )
    .await;
    let child = &delegated["payload"]["agent"];
    assert_eq!(child["model"], "default-model", "{delegated}");
    assert_eq!(child["thinkingOptionId"], "high");
    wait_turn_done(&mut sock, child["id"].as_str().unwrap()).await;
    let fetched = ask(
        &mut sock,
        json!({"type":"fetch_agent_request","agentId":parent_id}),
    )
    .await;
    assert_eq!(fetched["payload"]["agent"]["agentRoleName"], "审查员");
    assert_eq!(fetched["payload"]["agent"]["currentModeId"], "auto-review");
}

#[tokio::test]
async fn editable_presets_drive_shortcuts_permissions_and_context_but_tasks_choose_delivery() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("hello.txt"), "review-context-marker\n").unwrap();
    let home = service.0.path();
    install_mock_codex(home, &home.join("codex.log"));
    install_mock_claude(home, &home.join("claude.log"));
    fs::write(
        home.join("config.json"),
        json!({"providers":{"codex":{"command":[home.join("codex")]}}}).to_string(),
    )
    .unwrap();
    service.start();
    let mut sock = service.connect().await;
    let config = ask(&mut sock, json!({"type":"get_daemon_config_request"})).await;
    let initial = config["payload"]["config"]["orchestration"]["roles"]
        .as_array()
        .unwrap();
    assert_eq!(initial.len(), 4);
    let mut review = initial
        .iter()
        .find(|r| r["shortcut"] == "review")
        .unwrap()
        .clone();
    assert_eq!(review["provider"], "codex");
    let created = ask(
        &mut sock,
        json!({
            "type":"workspace.create.request", "source":{"kind":"directory","path":repo.path()},
            "agent":{"config":{"provider":"claude","modeId":"plan"},"initialPrompt":"Start"}
        }),
    )
    .await;
    let parent = created["payload"]["agent"]["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent).await;
    let shortcut = json!({"type":"agent.worker.spawn.request","parentAgentId":parent,
        "to":"codex","agentRoleId":review["id"],"roleShortcut":"review","prompt":"Check the changes"});
    let first = ask(&mut sock, shortcut.clone()).await;
    let reader = &first["payload"]["agent"];
    assert_eq!(reader["lineage"]["isolation"], "shared-readonly", "{first}");
    assert_eq!(reader["currentModeId"], "read-only");
    assert_eq!(reader["lineage"]["notifyParent"], false);
    wait_turn_done(&mut sock, reader["id"].as_str().unwrap()).await;
    let log = home.join("codex.log.rpc");
    assert!(
        fs::read_to_string(&log)
            .unwrap()
            .contains("review-context-marker")
    );
    let replace = |roles: Value| json!({"type":"set_daemon_config_request","config":{"orchestration":{"roles":roles}}});
    review["modeId"] = json!("full-access");
    review["context"] = json!("clean");
    review["instructions"] = json!("use-custom-checklist");
    let saved = ask(&mut sock, replace(json!([review]))).await;
    assert_ne!(saved["type"], "rpc_error", "{saved}");
    let changed = ask(&mut sock, shortcut.clone()).await;
    let editor = &changed["payload"]["agent"];
    assert_eq!(editor["lineage"]["isolation"], "shared-rw", "{changed}");
    assert_eq!(editor["currentModeId"], "full-access");
    wait_turn_done(&mut sock, editor["id"].as_str().unwrap()).await;
    let messages = fs::read_to_string(&log).unwrap();
    let last = messages
        .lines()
        .rfind(|line| line.contains("use-custom-checklist"))
        .unwrap();
    assert!(!last.contains("review-context-marker"));
    assert!(!last.contains("READ-ONLY workspace"));
    let mut readonly = shortcut.clone();
    readonly["isolation"] = json!("shared-readonly");
    readonly["notifyParent"] = json!(true);
    let guarded = ask(&mut sock, readonly).await;
    let child = &guarded["payload"]["agent"];
    assert_eq!(child["currentModeId"], "read-only", "{guarded}");
    assert_eq!(child["lineage"]["notifyParent"], true, "{guarded}");
    wait_turn_done(&mut sock, child["id"].as_str().unwrap()).await;
    review["name"] = json!("checker");
    review["shortcut"] = json!("btw");
    let result = ask(&mut sock, replace(json!([review]))).await;
    assert_ne!(result["type"], "rpc_error");
    assert_eq!(ask(&mut sock, shortcut.clone()).await["type"], "rpc_error");
    let mention = ask(&mut sock,json!({"type":"agent.worker.mention.request","parentAgentId":parent,"agentRoleId":review["id"],
        "to":"codex","isolation":"isolated","task":"check","prompt":"Check the new role","notifyParent":true})).await;
    let child = &mention["payload"]["agent"];
    assert_eq!(child["agentRoleName"], "checker", "{mention}");
    assert_eq!(child["currentModeId"], "read-only");
    assert_eq!(child["lineage"]["notifyParent"], true);
    wait_turn_done(&mut sock, child["id"].as_str().unwrap()).await;
    let cleared = ask(&mut sock, replace(json!([]))).await;
    assert_eq!(
        cleared["payload"]["config"]["orchestration"]["roles"],
        json!([])
    );
    assert_eq!(ask(&mut sock, shortcut).await["type"], "rpc_error");
    let missing = ask(
        &mut sock,
        json!({"type":"agent.worker.spawn.request","parentAgentId":parent,
        "to":"codex","role":"reviewer","prompt":"must not return"}),
    )
    .await;
    assert_eq!(missing["type"], "rpc_error");
    let direct = ask(
        &mut sock,
        json!({"type":"agent.worker.spawn.request","parentAgentId":parent,
        "to":"codex","isolation":"readonly","notifyParent":false,"prompt":"direct account"}),
    )
    .await;
    assert_eq!(direct["type"], "agent.worker.spawn.response", "{direct}");
    wait_turn_done(&mut sock, direct["payload"]["workerId"].as_str().unwrap()).await;
}

#[tokio::test]
async fn worker_thinking_follows_the_selected_model_and_respects_explicit_effort() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    let home = service.0.path();
    let log = home.join("codex.log");
    install_mock_codex(home, &log);
    install_mock_claude(home, &home.join("claude.log"));
    let models = json!([
        {"id":"small","defaultThinkingOptionId":"low","thinkingOptions":[{"id":"low"},{"id":"high"}]},
        {"id":"main","isDefault":true,"defaultThinkingOptionId":"medium","thinkingOptions":[{"id":"medium"},{"id":"high"}]},
        {"id":"fast","thinkingOptions":[]}
    ]);
    let config = json!({"providers":{
        "codex":{"command":[home.join("codex")],"models":models,"defaultThinking":"high"},
        "stale":{"extends":"codex","command":[home.join("codex")],"models":models,"defaultThinking":"retired"},
        "basic":{"extends":"codex","command":[home.join("codex")],"models":models,"defaultModel":"fast","defaultThinking":"high"}
    }});
    fs::write(home.join("config.json"), config.to_string()).unwrap();
    service.start();
    let mut sock = service.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type":"workspace.create.request", "source":{"kind":"directory","path":repo.path()},
            "agent":{"config":{"provider":"claude"},"initialPrompt":"Start"}
        }),
    )
    .await;
    let parent = created["payload"]["agent"]["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent).await;
    let mention = "agent.worker.mention.request";
    let spawn = "agent.worker.spawn.request";
    for (kind, target, model, effort, expected) in [
        (mention, "codex", Some("small"), None, Some("low")),
        (spawn, "codex:fast", None, None, None),
        (spawn, "codex:unlisted", None, None, None),
        (spawn, "codex", None, None, Some("high")),
        (spawn, "codex:small", None, Some("high"), Some("high")),
        (spawn, "stale", None, None, Some("medium")),
        (spawn, "basic", None, None, None),
    ] {
        let response = ask(&mut sock, json!({
            "type":kind, "parentAgentId":parent, "to":target, "model":model, "thinkingOptionId":effort,
            "isolation":"shared-readonly", "notifyParent":kind == mention, "task":"Check", "prompt":"Check"
        })).await;
        let child = &response["payload"]["agent"];
        assert_eq!(
            child["thinkingOptionId"].as_str(),
            expected,
            "{target} {model:?}: {response}"
        );
        wait_turn_done(
            &mut sock,
            if kind == mention {
                parent
            } else {
                child["id"].as_str().unwrap()
            },
        )
        .await;
        let calls = fs::read_to_string(&log).unwrap();
        let turn: Value = serde_json::from_str(calls.lines().last().unwrap()).unwrap();
        assert_eq!(turn["params"]["model"], child["model"]);
        assert_eq!(
            turn["params"]["effort"].as_str(),
            expected,
            "{target} {model:?}"
        );
    }
}

#[tokio::test]
async fn user_mentions_pin_the_target_preserve_attachments_and_return_to_the_lead() {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let home = service.0.path();
    let claude_log = home.join("claude.log");
    let codex_log = home.join("codex.log");
    install_mock_claude(home, &claude_log);
    install_mock_codex(home, &codex_log);
    fs::create_dir_all(home.join("uploads")).unwrap();
    let upload = home.join("uploads").join("report.txt");
    fs::write(&upload, "findings").unwrap();
    let config = json!({
        "providers": {
            "manual-codex": {
                "extends": "codex",
                "command": [home.join("codex")],
                "allowAutoRoute": false
            }
        }
    });
    fs::write(home.join("config.json"), config.to_string()).unwrap();
    service.start();
    let mut sock = service.connect().await;
    let created = ask(&mut sock, json!({
        "type": "workspace.create.request",
        "source": {"kind": "directory", "path": repo.path()},
        "agent": {"config": {"provider": "claude", "modeId": "acceptEdits"}, "initialPrompt": "Start"}
    })).await;
    let parent_id = created["payload"]["agent"]["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent_id).await;
    let mention = json!({
        "type": "agent.worker.mention.request", "parentAgentId": parent_id,
        "to": "manual-codex", "model": "exact-model-id", "isolation": "shared-readonly",
        "task": "Check it", "prompt": "Referenced context: do not edit\nCheck it [example.png]",
        "images": [{"name":"example.png","mimeType":"image/png","data":"aW1hZ2U="}],
        "attachments": [{"path": upload, "fileName":"report.txt"}]
    });
    for (key, value) in [
        ("token", json!("not-a-human")),
        ("isolation", json!("shared-rw")),
        ("notifyParent", json!(false)),
        ("route", json!({"strategy":"any"})),
        ("images", json!(vec![json!({}); 17])),
        (
            "attachments",
            json!([{"path": claude_log, "fileName": "report.txt"}]),
        ),
    ] {
        let mut invalid = mention.clone();
        invalid[key] = value;
        let rejected = ask(&mut sock, invalid).await;
        assert_eq!(rejected["type"], "rpc_error", "{rejected}");
    }
    let read = ask(&mut sock, mention.clone()).await;
    let worker = &read["payload"]["agent"];
    assert_eq!(worker["provider"], "manual-codex", "{read}");
    assert_eq!(worker["model"], "exact-model-id");
    assert_eq!(worker["currentModeId"], "read-only");
    assert_eq!(worker["lineage"]["userMention"], true);
    assert_eq!(worker["lineage"]["notifyParent"], true);
    assert_eq!(worker["lineage"]["managedBy"], "user");
    wait_turn_done(&mut sock, parent_id).await;
    let received = fs::read_to_string(&codex_log).unwrap();
    assert!(
        received.contains("localImage") && received.contains("Attached file report.txt"),
        "{received}"
    );
    assert!(received.contains("Referenced context: do not edit"));
    let rpc = fs::read_to_string(home.join("codex.log.rpc")).unwrap();
    assert!(rpc.contains("\"sandbox\":\"read-only\""), "{rpc}");
    for kind in ["agent.worker.mention.request", "agent.worker.spawn.request"] {
        let mut from_reader = mention.clone();
        from_reader["type"] = json!(kind);
        from_reader["parentAgentId"] = worker["id"].clone();
        from_reader["modeId"] = json!("read-only");
        from_reader["isolation"] = json!("isolated");
        let denied = ask(&mut sock, from_reader).await;
        assert_eq!(
            denied["payload"]["error"], "The current conversation is read-only",
            "{denied}"
        );
    }
    let mut write = mention.clone();
    write["task"] = json!("Check and fix the regression");
    write["prompt"] = json!("Edit worker1");
    write["isolation"] = json!("isolated");
    let mut preferred = write.clone();
    preferred["modeId"] = json!("auto-review");
    preferred["prompt"] = json!("Check the preferred mode");
    let chosen = ask(&mut sock, preferred).await;
    assert_eq!(
        chosen["payload"]["agent"]["currentModeId"], "auto-review",
        "{chosen}"
    );
    wait_turn_done(&mut sock, parent_id).await;
    write["modeId"] = json!("full-access");
    let managed = ask(&mut sock, write.clone()).await;
    let writer = &managed["payload"]["agent"];
    assert_eq!(writer["currentModeId"], "auto", "{managed}");
    assert_eq!(writer["lineage"]["managedBy"], "agent");
    assert_eq!(writer["lineage"]["isolation"], "worktree");
    wait_turn_done(&mut sock, parent_id).await;
    let receipt = fs::read_to_string(&claude_log).unwrap();
    assert!(
        receipt.contains("The user named this worker directly")
            && receipt.contains("Check and fix the regression")
    );
    assert!(
        receipt.contains("Created worker1.txt")
            && receipt.contains("existing permissions and approvals")
    );
    assert!(
        !receipt.contains("localImage") && !receipt.contains("Referenced context: do not edit")
    );
    assert!(!repo.path().join("worker1.txt").exists());
    let mut slow = mention.clone();
    slow["prompt"] = json!("SLOW_WORKER");
    slow["wakeGroupId"] = json!("mention-group");
    let delayed = ask(&mut sock, slow).await;
    let mut grouped = write.clone();
    grouped["wakeGroupId"] = json!("mention-group");
    let started = ask(&mut sock, grouped).await;
    assert_eq!(started["payload"]["agent"]["lineage"]["managedBy"], "agent");
    let started_id = started["payload"]["workerId"].as_str().unwrap();
    wait_turn_done(&mut sock, started_id).await;
    let mut disabled = config.clone();
    disabled["orchestration"] = json!({"enabled": false});
    fs::write(home.join("config.json"), disabled.to_string()).unwrap();
    ask(
        &mut sock,
        json!({
            "type": "cancel_agent_request", "agentId": delayed["payload"]["workerId"]
        }),
    )
    .await;
    wait_turn_done(&mut sock, parent_id).await;
    let returned = ask(
        &mut sock,
        json!({"type":"fetch_agent_request", "agentId":started_id}),
    )
    .await;
    assert_eq!(returned["payload"]["agent"]["lineage"]["managedBy"], "user");
    assert!(!repo.path().join("worker1.txt").exists());
    let manual = ask(&mut sock, write.clone()).await;
    assert_eq!(
        manual["payload"]["agent"]["lineage"]["managedBy"], "user",
        "{manual}"
    );
    wait_turn_done(&mut sock, parent_id).await;
    let mut change = json!({
        "type": "set_agent_mode_request", "agentId": parent_id, "modeId": "default"
    });
    let changed = ask(&mut sock, change.clone()).await;
    assert_ne!(changed["type"], "rpc_error", "{changed}");
    let delegated = ask(&mut sock, write.clone()).await;
    assert_eq!(
        delegated["payload"]["agent"]["currentModeId"], "auto",
        "{delegated}"
    );
    wait_turn_done(&mut sock, parent_id).await;
    change["modeId"] = json!("plan");
    let changed = ask(&mut sock, change).await;
    assert_ne!(changed["type"], "rpc_error", "{changed}");
    let reader = json!({
        "id": "reader", "name": "reader", "provider": "manual-codex",
        "modeId": "auto-review", "model": "reader-model"
    });
    let saved = ask(
        &mut sock,
        json!({"type":"set_daemon_config_request","config":{"orchestration":{"roles":[reader]}}}),
    )
    .await;
    assert_ne!(saved["type"], "rpc_error", "{saved}");
    write["prompt"] = json!("Inspect the current plan");
    write["task"] = json!("Inspect the current plan");
    let mut ordinary = write.clone();
    ordinary["modeId"] = Value::Null;
    let mut role_request = ordinary.clone();
    role_request["agentRoleId"] = json!("reader");
    for request in [ordinary, write, role_request] {
        let reading = ask(&mut sock, request.clone()).await;
        let child = &reading["payload"]["agent"];
        assert_eq!(child["currentModeId"], "read-only", "{reading}");
        assert_eq!(child["agentRoleId"], request["agentRoleId"]);
        if request["agentRoleId"] == "reader" {
            assert_eq!(child["model"], "reader-model");
        }
        wait_turn_done(&mut sock, parent_id).await;
        let log = fs::read_to_string(home.join("codex.log.rpc")).unwrap();
        let start = log
            .lines()
            .rev()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|msg| msg["method"] == "thread/start" && msg["params"]["ephemeral"] != true)
            .unwrap();
        assert_eq!(start["params"]["sandbox"], "read-only", "{start}");
    }
    let parent = ask(
        &mut sock,
        json!({"type":"fetch_agent_request", "agentId":parent_id}),
    )
    .await;
    assert_eq!(parent["payload"]["agent"]["provider"], "claude");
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
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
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
    assert_eq!(
        promoted["payload"]["agent"]["lineage"]["visibility"],
        "promoted"
    );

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
fn mcp_orch_stdio_exposes_dedicated_compact_tools() {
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
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2099-01-01"}})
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
    assert_eq!(lines[0]["result"]["protocolVersion"], "2024-11-05");
    assert!(lines[0]["result"]["instructions"].is_string());
    let tools = lines[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 14);
    assert!(tools.iter().any(|t| t["name"] == "orch_delegate"));
    assert!(tools.iter().any(|t| t["name"] == "orch_send"));
    for tool in tools {
        assert!(serde_json::to_string(tool).unwrap().len() < 850);
    }

    let mut msg_child = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["mcp-orch", "--home"])
        .arg(dir.path())
        .arg("--messages-only")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let stdin = msg_child.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"orch_delegate","arguments":{"prompt":"nope"}}})
        )
        .unwrap();
    }
    let msg_out = msg_child.wait_with_output().unwrap();
    assert!(msg_out.status.success());
    let msg_lines: Vec<Value> = String::from_utf8(msg_out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(msg_lines.len(), 2);
    let msg_tools = msg_lines[0]["result"]["tools"].as_array().unwrap();
    assert_eq!(msg_tools.len(), 1);
    assert_eq!(msg_tools[0]["name"], "orch_send");
    assert_eq!(msg_lines[1]["result"]["isError"], true);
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
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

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
    send(
        &mut sock,
        json!({
            "type": "session",
            "message": {
                "type": "agent_permission_response",
                "agentId": parent_id,
                "requestId": perm_id.unwrap(),
                "response": {"behavior": "allow"}
            }
        }),
    )
    .await;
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
async fn read_only_roles_fork_in_place_unless_an_isolated_workspace_was_selected() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    let root = repo.path().canonicalize().unwrap();
    init_git_repo(&root);
    let log = svc.0.path().join("codex.log");
    install_mock_codex(svc.0.path(), &log);
    let mut role = json!({
        "id":"notes", "name":"notes", "provider":"codex", "modeId":"read-only",
        "shortcut":"btw", "context":"fork", "notifyParent":false
    });
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "orchestration":{"roles":[role]}
        })
        .to_string(),
    )
    .unwrap();
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type":"workspace.create.request","source":{"kind":"directory","path":root},
            "agent":{"config":{"provider":"codex","modeId":"auto"},"initialPrompt":"Start"}
        }),
    )
    .await;
    let parent = created["payload"]["agent"]["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent).await;
    let request = json!({"type":"agent.worker.spawn.request","parentAgentId":parent,
        "to":"@notes", "prompt":"Summarize progress"});
    let mut shortcut = request.clone();
    shortcut["to"] = json!("codex");
    shortcut["roleShortcut"] = json!("btw");
    shortcut["agentRoleId"] = json!("notes");
    for (call, notify) in [(shortcut, false), (request.clone(), true)] {
        let response = ask(&mut sock, call).await;
        let child = &response["payload"]["agent"];
        assert_eq!(child["lineage"]["notifyParent"], notify, "{response}");
        assert_eq!(
            child["lineage"]["isolation"], "shared-readonly",
            "{response}"
        );
        assert_eq!(child["cwd"], created["payload"]["agent"]["cwd"]);
        wait_turn_done(&mut sock, child["id"].as_str().unwrap()).await;
    }
    let calls = fs::read_to_string(log.with_extension("log.rpc")).unwrap();
    let forks: Vec<Value> = calls
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|call| call["method"] == "thread/fork")
        .collect();
    assert_eq!(forks.len(), 2, "{calls}");
    for fork in forks {
        assert_eq!(fork["params"]["sandbox"], "read-only");
        assert_eq!(fork["params"]["approvalPolicy"], "never");
    }

    let mut explicit = request.clone();
    explicit["isolation"] = json!("isolated");
    let isolated = ask(&mut sock, explicit).await;
    assert_eq!(isolated["payload"]["isolation"], "worktree", "{isolated}");
    wait_turn_done(&mut sock, isolated["payload"]["workerId"].as_str().unwrap()).await;

    role["workspace"] = json!("isolated");
    let saved = ask(
        &mut sock,
        json!({"type":"set_daemon_config_request","config":{"orchestration":{"roles":[role]}}}),
    )
    .await;
    assert_ne!(saved["type"], "rpc_error", "{saved}");
    let isolated = ask(&mut sock, request).await;
    assert_eq!(isolated["payload"]["isolation"], "worktree", "{isolated}");
    wait_turn_done(&mut sock, isolated["payload"]["workerId"].as_str().unwrap()).await;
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
    assert!(
        codex_side["payload"]["agent"]
            .get("forkFallbackContext")
            .is_none()
    );
    let codex_side_id = codex_side["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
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
    let codex_fb_id = codex_fallback["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &codex_fb_id).await;

    let codex_rpc_after = fs::read_to_string(codex_log.with_extension("log.rpc")).unwrap();
    assert!(
        codex_rpc_after.contains("Refactor auth module")
            && codex_rpc_after.contains("Branch: main"),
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
    let cross_side_id = cross_side["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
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
    let claude_side_id = claude_side["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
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

/// Waits for `agent_id`'s turn to finish, panicking immediately if ANY
/// `permission_requested` event is surfaced for `agent_id` during the turn.
async fn wait_turn_done_zero_popups(socket: &mut Socket, agent_id: &str) {
    loop {
        let frame = read(socket).await;
        if frame.pointer("/message/type").and_then(Value::as_str) == Some("agent_stream")
            && frame
                .pointer("/message/payload/agentId")
                .and_then(Value::as_str)
                == Some(agent_id)
        {
            match frame
                .pointer("/message/payload/event/type")
                .and_then(Value::as_str)
            {
                Some("permission_requested") => {
                    panic!("unexpected permission popup for {agent_id}: {frame}");
                }
                Some("turn_completed") => return,
                Some("turn_failed") => panic!("turn failed unexpectedly: {frame}"),
                _ => {}
            }
        }
    }
}

#[tokio::test]
async fn readonly_reviews_stay_scoped_and_worktree_agents_use_provider_permissions() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    let repo_dir = repo.path().canonicalize().unwrap();
    init_git_repo(&repo_dir);

    let agy_log = svc.0.path().join("agy.log");
    let grok_log = svc.0.path().join("grok.log");
    let gemini_log = svc.0.path().join("gemini.log");
    let claude_log = svc.0.path().join("claude_perm.log");
    let codex_log = svc.0.path().join("codex_perm.log");

    // 1. Mock Antigravity CLI (`agy`):
    //    - On `READONLY_PROBE`: requests read, safe git log, Edit, and destructive rm -rf
    //    - On `DELEGATE_FROM_AGY`: spawns a Codex worktree worker via `aries-service delegate`
    install(
        svc.0.path(),
        "agy",
        &format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.22"; exit 0; fi
LOG="{log}"
say() {{ printf '%s\n' "$1"; }}
prompt_id=""
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"protocolVersion\":1,\"agentInfo\":{{\"name\":\"agy\",\"version\":\"1.5.22\"}},\"agentCapabilities\":{{\"sessionCapabilities\":{{\"resume\":{{}}}}}}}}}}" ;;
    *'"method":"authenticate"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}" ;;
    *'"method":"session/new"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"sessionId\":\"agy-s1\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[{{\"id\":\"default\"}},{{\"id\":\"plan\"}}]}}}}}}" ;;
    *'"method":"session/set_mode"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}" ;;
    *'"method":"session/prompt"'*)
      prompt_id="$id"
      if printf '%s' "$line" | grep -q "READONLY_PROBE"; then
        say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"t1","title":"read_file","kind":"read","status":"pending","rawInput":{{"path":"hello.txt"}}}}}}}}'
        say '{{"jsonrpc":"2.0","id":101,"method":"session/request_permission","params":{{"sessionId":"agy-s1","toolCall":{{"toolCallId":"t1"}},"options":[{{"optionId":"allow","kind":"allow_once"}},{{"optionId":"reject","kind":"reject_once"}}]}}}}'
      elif printf '%s' "$line" | grep -q "DELEGATE_FROM_AGY"; then
        aries delegate --to codex --label agy-to-codex "Edit in worktree" >> "$LOG" 2>&1
        say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{{"type":"text","text":"Delegated from Antigravity."}}}}}}}}'
        say "{{\"jsonrpc\":\"2.0\",\"id\":$prompt_id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      else
        say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"agent_message_chunk","messageId":"m0","content":{{"type":"text","text":"Antigravity ready."}}}}}}}}'
        say "{{\"jsonrpc\":\"2.0\",\"id\":$prompt_id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      fi ;;
    *'"id":101'*'"result"'*)
      printf 'agy-read=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"t2","title":"git log","kind":"execute","status":"pending","rawInput":{{"CommandLine":"git log -n 5"}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":102,"method":"session/request_permission","params":{{"sessionId":"agy-s1","toolCall":{{"toolCallId":"t2"}},"options":[{{"optionId":"allow","kind":"allow_once"}},{{"optionId":"reject","kind":"reject_once"}}]}}}}' ;;
    *'"id":102'*'"result"'*)
      printf 'agy-gitlog=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"t3","title":"edit_file","kind":"edit","status":"pending","rawInput":{{"Path":"hello.txt"}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":103,"method":"session/request_permission","params":{{"sessionId":"agy-s1","toolCall":{{"toolCallId":"t3"}},"options":[{{"optionId":"allow","kind":"allow_once"}},{{"optionId":"reject","kind":"reject_once"}}]}}}}' ;;
    *'"id":103'*'"result"'*)
      printf 'agy-edit=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"t4","title":"rm","kind":"execute","status":"pending","rawInput":{{"CommandLine":"rm -rf src"}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":104,"method":"session/request_permission","params":{{"sessionId":"agy-s1","toolCall":{{"toolCallId":"t4"}},"options":[{{"optionId":"allow","kind":"allow_once"}},{{"optionId":"reject","kind":"reject_once"}}]}}}}' ;;
    *'"id":104'*'"result"'*)
      printf 'agy-rm=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"agy-s1","update":{{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{{"type":"text","text":"Antigravity readonly done."}}}}}}}}'
      say "{{\"jsonrpc\":\"2.0\",\"id\":$prompt_id,\"result\":{{\"stopReason\":\"end_turn\"}}}}" ;;
  esac
done
"#,
            log = agy_log.display()
        ),
    );

    // 2. Mock Grok Build CLI (`grok`):
    //    Tests `glob` (`kind: "other"`, tidied to `search`), `_x.ai/exit_plan_mode`, and mutating shell in ReadOnly.
    install(
        svc.0.path(),
        "grok",
        &format!(
            r##"#!/bin/sh
if [ "$1" = "--version" ]; then echo "grok 2.1.0"; exit 0; fi
LOG="{log}"
say() {{ printf '%s\n' "$1"; }}
prompt_id=""
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"protocolVersion\":1,\"agentCapabilities\":{{}}}}}}" ;;
    *'"method":"session/new"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"sessionId\":\"grok-s1\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[{{\"id\":\"default\"}},{{\"id\":\"plan\"}}]}}}}}}" ;;
    *'"method":"session/set_mode"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}" ;;
    *'"method":"session/prompt"'*)
      prompt_id="$id"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"grok-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"g1","title":"glob","kind":"other","status":"pending","_meta":{{"x.ai/tool":{{"name":"glob"}}}},"rawInput":{{"glob_pattern":"*.rs"}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":201,"method":"session/request_permission","params":{{"sessionId":"grok-s1","toolCall":{{"toolCallId":"g1"}},"options":[{{"optionId":"allow","kind":"allow_once"}},{{"optionId":"reject","kind":"reject_once"}}]}}}}' ;;
    *'"id":201'*'"result"'*)
      printf 'grok-glob=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","id":202,"method":"_x.ai/exit_plan_mode","params":{{"planContent":"# Plan"}}}}' ;;
    *'"id":202'*'"result"'*)
      printf 'grok-exitplan=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"grok-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"g2","title":"shell","kind":"execute","status":"pending","rawInput":{{"command":"rm -rf ."}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":203,"method":"session/request_permission","params":{{"sessionId":"grok-s1","toolCall":{{"toolCallId":"g2"}},"options":[{{"optionId":"allow","kind":"allow_once"}},{{"optionId":"reject","kind":"reject_once"}}]}}}}' ;;
    *'"id":203'*'"result"'*)
      printf 'grok-rm=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"grok-s1","update":{{"sessionUpdate":"agent_message_chunk","messageId":"gm1","content":{{"type":"text","text":"Grok review done."}}}}}}}}'
      say "{{\"jsonrpc\":\"2.0\",\"id\":$prompt_id,\"result\":{{\"stopReason\":\"end_turn\"}}}}" ;;
  esac
done
"##,
            log = grok_log.display()
        ),
    );

    // 3. Mock Gemini CLI (`gemini`):
    //    Tests ReadOnly policy enforcement on Gemini ACP (`read` -> allow, `edit` -> reject, zero popups).
    install(
        svc.0.path(),
        "gemini",
        &format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.24.0"; exit 0; fi
LOG="{log}"
say() {{ printf '%s\n' "$1"; }}
prompt_id=""
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"protocolVersion\":1,\"authMethods\":[],\"agentCapabilities\":{{}}}}}}" ;;
    *'"method":"session/new"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"sessionId\":\"gem-s1\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[{{\"id\":\"default\"}},{{\"id\":\"plan\"}},{{\"id\":\"autoEdit\"}},{{\"id\":\"yolo\"}}]}}}}}}" ;;
    *'"method":"session/set_mode"'*)
      say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}" ;;
    *'"method":"session/prompt"'*)
      prompt_id="$id"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"gem-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"gm1","title":"read_file","kind":"read","status":"pending","rawInput":{{"path":"hello.txt"}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":301,"method":"session/request_permission","params":{{"sessionId":"gem-s1","toolCall":{{"toolCallId":"gm1"}},"options":[{{"optionId":"proceed_once","kind":"allow_once"}},{{"optionId":"cancel","kind":"reject_once"}}]}}}}' ;;
    *'"id":301'*'"result"'*)
      printf 'gem-read=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"gem-s1","update":{{"sessionUpdate":"tool_call","toolCallId":"gm2","title":"write_file","kind":"edit","status":"pending","rawInput":{{"path":"hello.txt"}}}}}}}}'
      say '{{"jsonrpc":"2.0","id":302,"method":"session/request_permission","params":{{"sessionId":"gem-s1","toolCall":{{"toolCallId":"gm2"}},"options":[{{"optionId":"proceed_once","kind":"allow_once"}},{{"optionId":"cancel","kind":"reject_once"}}]}}}}' ;;
    *'"id":302'*'"result"'*)
      printf 'gem-edit=%s\n' "$line" >> "$LOG"
      say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"gem-s1","update":{{"sessionUpdate":"agent_message_chunk","messageId":"gmsg","content":{{"type":"text","text":"Gemini review done."}}}}}}}}'
      say "{{\"jsonrpc\":\"2.0\",\"id\":$prompt_id,\"result\":{{\"stopReason\":\"end_turn\"}}}}" ;;
  esac
done
"#,
            log = gemini_log.display()
        ),
    );

    // 4. Mock Claude CLI (`claude`):
    //    On `WT_PROBE`: requests Edit in cwd, Bash `cargo test`, then risky Bash `git push origin main`.
    install(
        svc.0.path(),
        "claude",
        &format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi
LOG="{log}"
printf 'ARGS=%s\n' "$*" >> "$LOG"
say() {{ printf '%s\n' "$1"; }}
say '{{"type":"system","subtype":"init","session_id":"claude-perm-1"}}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"control_request"'*)
      rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{\"commands\":[]}}}}}}" ;;
    *'"request_id":"req-edit"'*)
      printf 'claude-edit=%s\n' "$line" >> "$LOG"
      say '{{"type":"control_request","request_id":"req-test","request":{{"subtype":"can_use_tool","tool_name":"Bash","input":{{"command":"cargo test --workspace"}}}}}}' ;;
    *'"request_id":"req-test"'*)
      printf 'claude-test=%s\n' "$line" >> "$LOG"
      say '{{"type":"control_request","request_id":"req-push","request":{{"subtype":"can_use_tool","tool_name":"Bash","input":{{"command":"git push origin main"}}}}}}' ;;
    *'"request_id":"req-push"'*)
      printf 'claude-push=%s\n' "$line" >> "$LOG"
      say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Claude worktree finished."}}]}}}}'
      say '{{"type":"result","subtype":"success","session_id":"claude-perm-1"}}' ;;
    *'"type":"user"'*)
      if printf '%s' "$line" | grep -q "WT_PROBE"; then
        CWD=$(pwd)
        say "{{\"type\":\"control_request\",\"request_id\":\"req-edit\",\"request\":{{\"subtype\":\"can_use_tool\",\"tool_name\":\"Edit\",\"input\":{{\"file_path\":\"$CWD/hello.txt\"}}}}}}"
      else
        say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Claude ok."}}]}}}}'
        say '{{"type":"result","subtype":"success","session_id":"claude-perm-1"}}'
      fi ;;
  esac
done
"#,
            log = claude_log.display()
        ),
    );

    // 5. Mock Codex CLI (`codex`):
    //    Logs all RPCs (including `thread/start` and `turn/start` sandboxPolicy);
    //    On `ESCALATE_DELEGATE`: sends `item/commandExecution/requestApproval` with `/bin/zsh -lc "aries delegate ..."`.
    install(
        svc.0.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi
case " $* " in *" app-server "*) ;; *) exit 0 ;; esac
LOG="{log}"
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
    *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-perm-1\"}}}}}}" ;;
    *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-perm-1\"}}}}}}" ;;
    *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
    *'"method":"thread/name/set"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
    *'"id":401'*'"result"'*)
      say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"cm1","text":"Codex escalated delegate approved."}}}}}}'
      say '{{"method":"turn/completed","params":{{"turn":{{"id":"ct1","status":"completed"}}}}}}' ;;
    *'"method":"turn/start"'*)
      say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"ct1\"}}}}}}"
      say '{{"method":"turn/started","params":{{"turn":{{"id":"ct1"}}}}}}'
      if printf '%s' "$line" | grep -q "ESCALATE_DELEGATE"; then
        say '{{"id":401,"method":"item/commandExecution/requestApproval","params":{{"command":["/bin/zsh","-lc","aries delegate --to claude \"Check a > b && c | d\""],"cwd":"."}}}}'
      else
        say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"cm2","text":"Codex worker done."}}}}}}'
        say '{{"method":"turn/completed","params":{{"turn":{{"id":"ct1","status":"completed"}}}}}}'
      fi ;;
  esac
done
"#,
            log = codex_log.display()
        ),
    );

    svc.start();
    let mut sock = svc.connect().await;

    // Step A: Create an Antigravity parent in default (`default`, rank 1) mode.
    let agy_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "antigravity", "modeId": "default"},
                "initialPrompt": "Hello Antigravity"
            }
        }),
    )
    .await;
    let agy_parent_id = agy_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done_zero_popups(&mut sock, &agy_parent_id).await;

    // Step B: Antigravity ReadOnly side chat -> read + git log auto-allow; edit + rm auto-deny; ZERO popups!
    let agy_side = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": agy_parent_id,
            "to": "antigravity",
            "role": "side",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "prompt": "READONLY_PROBE"
        }),
    )
    .await;
    let agy_side_id = agy_side["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done_zero_popups(&mut sock, &agy_side_id).await;
    let agy_recorded = fs::read_to_string(&agy_log).unwrap();
    assert!(
        agy_recorded.contains("agy-read=") && agy_recorded.contains("\"optionId\":\"allow\""),
        "{agy_recorded}"
    );
    assert!(
        agy_recorded.contains("agy-gitlog=") && agy_recorded.contains("\"optionId\":\"allow\""),
        "{agy_recorded}"
    );
    assert!(
        agy_recorded.contains("agy-edit=") && agy_recorded.contains("\"optionId\":\"reject\""),
        "{agy_recorded}"
    );
    assert!(
        agy_recorded.contains("agy-rm=") && agy_recorded.contains("\"optionId\":\"reject\""),
        "{agy_recorded}"
    );

    // Step C: Grok ReadOnly reviewer -> `glob` (kind=other tidied to search) auto-allows;
    // `_x.ai/exit_plan_mode` auto-cancels; `rm -rf .` auto-denies; ZERO popups!
    let grok_rev = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": agy_parent_id,
            "to": "grok",
            "role": "reviewer",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "prompt": "Review with Grok"
        }),
    )
    .await;
    let grok_rev_id = grok_rev["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done_zero_popups(&mut sock, &grok_rev_id).await;
    let grok_recorded = fs::read_to_string(&grok_log).unwrap();
    assert!(
        grok_recorded.contains("grok-glob=") && grok_recorded.contains("\"optionId\":\"allow\""),
        "{grok_recorded}"
    );
    assert!(
        grok_recorded.contains("grok-exitplan=")
            && grok_recorded.contains("\"outcome\":\"cancelled\""),
        "{grok_recorded}"
    );
    assert!(
        grok_recorded.contains("grok-rm=") && grok_recorded.contains("\"optionId\":\"reject\""),
        "{grok_recorded}"
    );

    // Step D: Gemini ReadOnly reviewer -> `read_file` auto-allows; `write_file` auto-denies; ZERO popups!
    let gem_rev = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": agy_parent_id,
            "to": "gemini",
            "role": "reviewer",
            "isolation": "shared-readonly",
            "notifyParent": false,
            "prompt": "Review with Gemini"
        }),
    )
    .await;
    let gem_rev_id = gem_rev["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done_zero_popups(&mut sock, &gem_rev_id).await;
    let gem_recorded = fs::read_to_string(&gemini_log).unwrap();
    assert!(
        gem_recorded.contains("gem-read=")
            && gem_recorded.contains("\"optionId\":\"proceed_once\""),
        "{gem_recorded}"
    );
    assert!(
        gem_recorded.contains("gem-edit=") && gem_recorded.contains("\"optionId\":\"cancel\""),
        "{gem_recorded}"
    );

    ask(
        &mut sock,
        json!({
            "type": "send_agent_message_request",
            "agentId": agy_parent_id,
            "text": "DELEGATE_FROM_AGY"
        }),
    )
    .await;
    wait_turn_done_zero_popups(&mut sock, &agy_parent_id).await;
    // Wait for delegated Codex worker to finish and deliver back to Antigravity parent.
    wait_turn_done_zero_popups(&mut sock, &agy_parent_id).await;
    let codex_recorded = fs::read_to_string(&codex_log).unwrap();
    let delegated = codex_recorded
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|msg| msg["method"] == "thread/start" && msg["params"]["ephemeral"] != true)
        .expect("Codex started");
    assert_eq!(delegated["params"]["sandbox"], "read-only");
    assert_eq!(delegated["params"]["approvalPolicy"], "on-request");
    assert!(
        delegated["params"]["cwd"]
            .as_str()
            .unwrap()
            .contains("worktrees")
    );
    assert!(!codex_recorded.contains("\"writableRoots\""));
    let workers = ask(
        &mut sock,
        json!({"type": "agent.worker.list.request", "parentAgentId": agy_parent_id}),
    )
    .await;
    let codex_worker = workers["payload"]["workers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["provider"] == "codex")
        .expect("codex worker");
    assert_eq!(codex_worker["currentModeId"], "read-only");

    let claude_wt = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": agy_parent_id,
            "to": "claude",
            "role": "worker",
            "isolation": "worktree",
            "notifyParent": false,
            "modeId": "default",
            "prompt": "WT_PROBE"
        }),
    )
    .await;
    assert_eq!(claude_wt["payload"]["agent"]["currentModeId"], "default");
    let claude_wt_id = claude_wt["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
    for (command, behavior) in [
        (None, "allow"),
        (Some("cargo test --workspace"), "allow"),
        (Some("git push origin main"), "deny"),
    ] {
        let request = loop {
            let frame = read(&mut sock).await;
            let event = &frame["message"]["payload"];
            if event["agentId"] == claude_wt_id && event["event"]["type"] == "permission_requested"
            {
                break event["event"]["request"].clone();
            }
        };
        assert_eq!(request["detail"]["command"].as_str(), command, "{request}");
        if command.is_none() {
            assert!(request.to_string().contains("hello.txt"), "{request}");
        }
        send(
            &mut sock,
            json!({
                "type": "session",
                "message": {
                    "type": "agent_permission_response",
                    "agentId": claude_wt_id,
                    "requestId": request["id"],
                    "response": {"behavior": behavior}
                }
            }),
        )
        .await;
    }
    wait_turn_done(&mut sock, &claude_wt_id).await;
    let claude_recorded = fs::read_to_string(&claude_log).unwrap();
    assert!(
        claude_recorded.contains("claude-edit=")
            && claude_recorded.contains("\"behavior\":\"allow\""),
        "{claude_recorded}"
    );
    assert!(
        claude_recorded.contains("claude-test=")
            && claude_recorded.contains("\"behavior\":\"allow\""),
        "{claude_recorded}"
    );
    assert!(
        claude_recorded.contains("claude-push=")
            && claude_recorded.contains("\"behavior\":\"deny\""),
        "{claude_recorded}"
    );

    // Step G: Codex parent running `/bin/zsh -lc "aries delegate ..."` (array command) auto-approves with ZERO popups!
    let codex_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "codex", "modeId": "auto"},
                "initialPrompt": "ESCALATE_DELEGATE"
            }
        }),
    )
    .await;
    let codex_parent_id = codex_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done_zero_popups(&mut sock, &codex_parent_id).await;
    let codex_after = fs::read_to_string(&codex_log).unwrap();
    assert!(
        codex_after.contains("\"id\":401") && codex_after.contains("\"decision\":\"accept\""),
        "expected Codex wrapped aries delegate to auto-accept: {codex_after}"
    );

    // Step H: Handoff from Claude (`bypassPermissions`) to Antigravity preserves `bypassPermissions`
    // (instead of resetting to Antigravity's `default` Always Ask).
    let claude_bypass = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "bypassPermissions"},
                "initialPrompt": "Init"
            }
        }),
    )
    .await;
    let cb_id = claude_bypass["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done_zero_popups(&mut sock, &cb_id).await;
    let handed = ask(
        &mut sock,
        json!({
            "type": "agent.handoff.request",
            "agentId": cb_id,
            "provider": "antigravity",
            "mode": "in_place",
            "brief": "Continue"
        }),
    )
    .await;
    assert_eq!(
        handed["payload"]["agent"]["currentModeId"],
        "bypassPermissions"
    );
}

#[tokio::test]
async fn delegated_reviewer_wakes_parent_and_single_worker_cancel_unblocks_cohort() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install_mock_codex(dir.path(), &codex_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    // 1. Default-mode Claude parent delegates a read-only reviewer via CLI (`aries delegate --role reviewer`).
    // Reviewer MUST default `notifyParent: true`, deliver full >3000-char review output, and wake parent automatically.
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "default" },
                "initialPrompt": "DELEGATE_REVIEWER"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Turn 1 (dispatch) + Turn 2 (automatic wakeup from reviewer).
    wait_turn_done(&mut sock, &parent_id).await;
    wait_turn_done(&mut sock, &parent_id).await;

    let claude_prompts = fs::read_to_string(&claude_log).unwrap();
    assert!(
        claude_prompts.contains("Aries Worker Results")
            && claude_prompts.contains("REVIEW_HEAD_")
            && claude_prompts.contains("_REVIEW_TAIL"),
        "expected reviewer findings delivered automatically to parent: {claude_prompts}"
    );

    let listed = ask(
        &mut sock,
        json!({"type": "agent.worker.list.request", "parentAgentId": parent_id}),
    )
    .await;
    let workers = listed["payload"]["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 1);
    let rev_id = workers[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(workers[0]["lineage"]["role"], "reviewer");
    assert_eq!(workers[0]["lineage"]["notifyParent"], true);

    // `agent.worker.read.request` must not truncate a 4500-char reply at 3000 chars.
    let read_res = ask(
        &mut sock,
        json!({"type": "agent.worker.read.request", "workerId": rev_id, "tail": 10}),
    )
    .await;
    let last_reply = read_res["payload"]["lastReply"].as_str().unwrap();
    assert!(
        last_reply.contains("REVIEW_HEAD_") && last_reply.contains("_REVIEW_TAIL"),
        "expected untruncated 4500-char review reply, got len {}",
        last_reply.len()
    );

    // 2. Cohort with 1 fast + 1 slow worker: stopping ONLY the slow child worker MUST NOT
    // engage `collaborationStopped` on parent and MUST release the completed sibling into a coalesced wakeup!
    ask(
        &mut sock,
        json!({
            "type": "send_agent_message_request",
            "agentId": parent_id,
            "text": "DELEGATE_CANCEL_COHORT"
        }),
    )
    .await;
    wait_turn_done(&mut sock, &parent_id).await;

    // Wait for `fast` to finish while `slow` stays running.
    let slow_id = loop {
        let res = ask(
            &mut sock,
            json!({"type": "agent.worker.list.request", "parentAgentId": parent_id}),
        )
        .await;
        let ws = res["payload"]["workers"].as_array().unwrap();
        let fast = ws.iter().find(|w| w["lineage"]["label"] == "fast");
        let slow = ws.iter().find(|w| w["lineage"]["label"] == "slow");
        if let (Some(f), Some(s)) = (fast, slow) {
            assert_eq!(f["currentModeId"], "read-only");
            if f["status"] == "idle" && f["lineage"]["settling"] != true && s["status"] == "running"
            {
                break s["id"].as_str().unwrap().to_owned();
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    // Parent must report `waitingOnWorkers >= 1` and `pendingInboxCount >= 1` while fast is queued waiting on slow.
    let parent_waiting = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": parent_id}),
    )
    .await;
    assert_eq!(parent_waiting["payload"]["agent"]["waitingOnWorkers"], 1);
    assert_eq!(parent_waiting["payload"]["agent"]["pendingInboxCount"], 1);

    // Cancel ONLY the slow child worker via UI `cancel_agent_request`.
    ask(
        &mut sock,
        json!({"type": "cancel_agent_request", "agentId": slow_id}),
    )
    .await;

    // Parent MUST automatically wake up with the coalesced cohort (fast completed + slow canceled),
    // and `collaborationStopped` MUST remain false!
    wait_turn_done(&mut sock, &parent_id).await;

    let parent_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": parent_id}),
    )
    .await;
    assert_ne!(
        parent_after["payload"]["agent"]["collaborationStopped"],
        true
    );
    let prompts_after = fs::read_to_string(&claude_log).unwrap();
    assert!(
        prompts_after.contains("Created worker1.txt")
            && prompts_after.contains("Status: `canceled`"),
        "expected coalesced wakeup with fast result + slow canceled notice: {prompts_after}"
    );
}

#[tokio::test]
async fn daemon_restart_recovers_running_worker_and_wakes_parent() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install_mock_codex(dir.path(), &codex_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Start work"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    // Spawn a slow notifying worker that stays running while the daemon stops.
    let spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "notifyParent": true,
            "label": "long-task",
            "prompt": "SLOW_WORKER"
        }),
    )
    .await;
    let worker_id = spawned["payload"]["workerId"].as_str().unwrap().to_owned();
    drop(sock);

    // Stop and restart the daemon with the worker still marked `running` on disk.
    let stop = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["daemon", "stop", "--home"])
        .arg(svc.0.path())
        .output()
        .unwrap();
    assert!(stop.status.success());

    svc.start();
    let mut sock2 = svc.connect().await;

    // Wait for the startup reconciler to wake the parent with the restart failure delivery.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("Aries service restarted while this worker was running") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for restart recovery delivery; claude log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Worker must be marked `error` (not silent green `idle`).
    let worker_after = ask(
        &mut sock2,
        json!({"type": "fetch_agent_request", "agentId": worker_id}),
    )
    .await;
    assert_eq!(worker_after["payload"]["agent"]["status"], "error");
}

#[tokio::test]
async fn uds_ipc_mcp_orch_targets_and_auto_injection_across_providers() {
    // Use `/tmp` directly so `<home>/aries.sock` stays well under macOS's 104-byte
    // `sun_path` limit even when `TMPDIR` points inside a deep sandbox path.
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_args_log = dir.path().join("codex.args");
    let gemini_rpc_log = dir.path().join("gemini.rpc");

    install_mock_claude(dir.path(), &claude_log);

    // Mock Codex logging its CLI args so we can verify `-c mcp_servers.aries_orch.*`.
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
printf 'ARGS:%s\n' "$*" >> "{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-m1\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"Codex ok"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_args_log.display()
        ),
    );

    // Mock Gemini ACP logging `session/new` payloads so we can inspect `mcpServers`.
    install(
        dir.path(),
        "gemini",
        &format!(
            r#"#!/bin/sh
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"protocolVersion\":1,\"agentCapabilities\":{{\"loadSession\":false}}}}}}" ;;
        *'"method":"session/new"'*)
            printf '%s\n' "$line" >> "{}"
            say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"sessionId\":\"gem-m1\",\"modes\":{{\"currentModeId\":\"default\",\"availableModes\":[{{\"id\":\"default\"}},{{\"id\":\"plan\"}}]}}}}}}" ;;
        *'"method":"session/set_mode"'*)
            say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"session/prompt"'*)
            say '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"gem-m1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"Gemini ok"}}}}}}}}'
            say "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}" ;;
    esac
done
"#,
            gemini_rpc_log.display()
        ),
    );

    // Something every agent is to remember, written by hand.
    fs::create_dir_all(dir.path().join("memory")).unwrap();
    fs::write(
        dir.path().join("memory/mem00001.md"),
        "Replies in Chinese MEMORY_MARK\n",
    )
    .unwrap();

    let svc = Service(dir);
    svc.start();

    // 1. Verify Unix domain socket `<home>/aries.sock` exists with 0o600 permissions.
    let sock_path = svc.0.path().join("aries.sock");
    assert!(
        sock_path.exists(),
        "expected UDS at {}",
        sock_path.display()
    );
    let mode = fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "aries.sock must be 0o600, got {:o}", mode);

    let mut sock = svc.connect().await;

    // 2. Start a Claude parent, a Codex parent, and a Gemini parent; plus read-only reviewers.
    let claude_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Hello Claude"
            }
        }),
    )
    .await;
    let claude_id = claude_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &claude_id).await;

    let codex_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "codex", "modeId": "auto" },
                "initialPrompt": "Hello Codex"
            }
        }),
    )
    .await;
    let codex_id = codex_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &codex_id).await;

    let gemini_parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "gemini", "modeId": "default" },
                "initialPrompt": "Hello Gemini"
            }
        }),
    )
    .await;
    let gemini_id = gemini_parent["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &gemini_id).await;

    // Read-only reviewers on Codex and Gemini MUST NOT receive `aries_orch` MCP injection.
    let ro_codex = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": claude_id,
            "to": "codex",
            "role": "reviewer",
            "notifyParent": false,
            "prompt": "Review only"
        }),
    )
    .await;
    wait_turn_done(&mut sock, ro_codex["payload"]["workerId"].as_str().unwrap()).await;

    let ro_gemini = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": claude_id,
            "to": "gemini",
            "role": "reviewer",
            "notifyParent": false,
            "prompt": "Review only"
        }),
    )
    .await;
    wait_turn_done(
        &mut sock,
        ro_gemini["payload"]["workerId"].as_str().unwrap(),
    )
    .await;

    // Check Claude plugin `.mcp.json` and `--plugin-dir`.
    let claude_args = fs::read_to_string(claude_log.with_extension("log.args")).unwrap();
    assert!(claude_args.contains("--plugin-dir"), "{claude_args}");
    assert!(
        svc.0
            .path()
            .join("orchestration-plugin/.mcp.json")
            .is_file(),
        "Claude orchestration plugin should include .mcp.json"
    );
    // Shared memory: told in its instructions, and its server brought.
    assert!(
        claude_args.contains("[mem00001] Replies in Chinese MEMORY_MARK"),
        "{claude_args}"
    );
    assert!(claude_args.contains("memory-plugin"), "{claude_args}");
    let memory_mcp = fs::read_to_string(svc.0.path().join("memory-plugin/.mcp.json")).unwrap();
    assert!(memory_mcp.contains("mcp-memory"), "{memory_mcp}");

    // Check Codex args: parent line has `mcp_servers.aries_orch`, reviewer line does NOT.
    let codex_lines: Vec<String> = fs::read_to_string(&codex_args_log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert!(
        codex_lines
            .iter()
            .any(|l| l.contains("mcp_servers.aries_orch.command=")
                && l.contains("mcp_servers.aries_orch.env_vars=")),
        "expected eligible Codex session to inject aries_orch MCP: {codex_lines:?}"
    );
    assert!(
        codex_lines
            .iter()
            .any(|l| !l.contains("mcp_servers.aries_orch")),
        "expected read-only Codex reviewer NOT to inject aries_orch MCP: {codex_lines:?}"
    );

    assert!(
        codex_lines.iter().all(|l| !l.starts_with("ARGS:")
            || !l.contains(" app-server")
            || l.contains("mcp_servers.aries_memory.env_vars=[\"ARIES_MEMORY_TOKEN\"]")),
        "every Codex session should have aries_memory, its token by name: {codex_lines:?}"
    );

    // Check Gemini ACP `session/new`: parent line has `aries_orch` in `mcpServers`, reviewer only `aries_memory`.
    let gemini_lines: Vec<Value> = fs::read_to_string(&gemini_rpc_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(gemini_lines.len(), 2, "{gemini_lines:?}");
    assert!(
        gemini_lines[0]["params"]["mcpServers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["name"] == "aries_orch"),
        "expected eligible Gemini parent to receive aries_orch in mcpServers: {}",
        gemini_lines[0]
    );
    // A read-only reviewer has shared memory (it searches; the service
    // refuses it changes) and nothing to delegate with.
    let reviewer_servers: Vec<&str> = gemini_lines[1]["params"]["mcpServers"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|s| s["name"].as_str())
        .collect();
    assert_eq!(
        reviewer_servers,
        ["aries_memory"],
        "expected read-only Gemini reviewer to receive only aries_memory: {}",
        gemini_lines[1]
    );

    // 3. Verify `agent.orchestration.targets.request` RPC returns enriched fields.
    let targets_rpc = ask(
        &mut sock,
        json!({"type": "agent.orchestration.targets.request"}),
    )
    .await;
    let providers = targets_rpc["payload"]["providers"].as_array().unwrap();
    let codex_target = providers.iter().find(|p| p["provider"] == "codex").unwrap();
    assert_eq!(codex_target["family"], "codex");
    assert_eq!(codex_target["enabled"], true);
    assert_eq!(codex_target["status"], "ready");
    assert!(codex_target["signedIn"].is_boolean());
    assert_eq!(codex_target["capabilities"]["supportsMcp"], true);

    // 4. Prove CLI + `aries mcp-orch` communicate over UDS `<home>/aries.sock` WITHOUT TCP loopback:
    // poison `aries.pid`'s TCP address to an unreachable port while leaving `aries.sock` intact!
    let saved_pid = fs::read(svc.0.path().join("aries.pid")).unwrap();
    fs::write(
        svc.0.path().join("aries.pid"),
        json!({"listen": "127.0.0.1:1", "pid": 999999}).to_string(),
    )
    .unwrap();

    // `aries delegate --list --json` succeeds via UDS despite broken TCP port in `aries.pid`!
    let list_out = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["delegate", "--list", "--json", "--home"])
        .arg(svc.0.path())
        .output()
        .unwrap();
    assert!(
        list_out.status.success(),
        "delegate --list failed over UDS: {}",
        String::from_utf8_lossy(&list_out.stderr)
    );
    let listed_json: Value = serde_json::from_slice(&list_out.stdout).unwrap();
    assert!(
        listed_json["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["provider"] == "codex" && p["capabilities"]["hasReadOnlySandbox"] == true)
    );

    // `aries mcp-orch` stdio calls `targets`, `spawn` alias, and `status` cleanly over UDS!
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let parent_token = state_json["agents"][&claude_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut mcp = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["mcp-orch", "--home"])
        .arg(svc.0.path())
        .env("ARIES_AGENT_TOKEN", &parent_token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let stdin = mcp.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"ping","params":{}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"orch_targets","arguments":{}}})
        )
        .unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"orch_delegate","arguments":{"role":"reviewer","label":"via-mcp","effort":"high","prompt":"Check via MCP"}}})
        )
        .unwrap();
    }
    let mcp_out = mcp.wait_with_output().unwrap();
    assert!(mcp_out.status.success());
    let mcp_lines: Vec<Value> = String::from_utf8(mcp_out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(mcp_lines.len(), 4);
    assert_eq!(mcp_lines[1]["result"], json!({}));
    assert!(mcp_lines[2]["result"]["isError"].is_null());
    let targets_text = mcp_lines[2]["result"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(targets_text.contains("\"capabilities\""), "{targets_text}");
    assert!(
        mcp_lines[3]["result"]["isError"].is_null(),
        "{}",
        mcp_lines[3]
    );
    let spawn_text = mcp_lines[3]["result"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(spawn_text.contains("\"workerId\""), "{spawn_text}");
    // `effort` reaches the worker as its reasoning strength.
    let spawned: Value = serde_json::from_str(spawn_text).unwrap();
    let worker_id = spawned["workerId"].as_str().unwrap();
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    assert_ne!(state_json["agents"][worker_id]["provider"], "claude");
    assert_eq!(state_json["agents"][worker_id]["thinkingOptionId"], "high");

    // Restore `aries.pid` and verify `daemon stop` cleans up `aries.sock`.
    fs::write(svc.0.path().join("aries.pid"), saved_pid).unwrap();
    drop(sock);
    let stop = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["daemon", "stop", "--home"])
        .arg(svc.0.path())
        .output()
        .unwrap();
    assert!(stop.status.success());
    assert!(
        !sock_path.exists(),
        "aries.sock should be removed on shutdown"
    );
}

#[tokio::test]
async fn worker_timeout_guard_unblocks_wake_group_and_spares_pending_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    // Custom mock Codex supporting `SLOW_WORKER` (hangs forever) AND `ASK_FOREVER` (waits on approval).
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-to\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"id":701'*'"decision"'*)
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m2","text":"Approved after wait"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
        *'"method":"turn/start"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q "SLOW_WORKER"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                continue
            elif printf '%s' "$line" | grep -q "ASK_FOREVER"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                say '{{"id":701,"method":"item/commandExecution/requestApproval","params":{{"command":"git push origin main","cwd":"/repo","reason":"Needs approval"}}}}'
                continue
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"Fast sibling done"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_log.display()
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Coordinate timeout test"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    // 1. Spawn a cohort (`g-to`) with 1 fast worker + 1 hung worker (`timeoutSecs: 1`).
    let fast = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "isolation": "readonly",
            "wakeGroupId": "g-to",
            "notifyParent": true,
            "label": "fast",
            "prompt": "Fast task"
        }),
    )
    .await;
    assert!(fast["payload"]["workerId"].is_string());

    let hung = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "isolation": "readonly",
            "wakeGroupId": "g-to",
            "notifyParent": true,
            "label": "hung",
            "timeoutSecs": 1,
            "prompt": "SLOW_WORKER"
        }),
    )
    .await;
    let hung_id = hung["payload"]["workerId"].as_str().unwrap().to_owned();

    // Reconciler (2s tick) must time out `hung`, mark it `error`, and unblock parent with BOTH results!
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("Worker timed out after 1s") && log.contains("Fast sibling done") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for timeout guard to unblock cohort; claude log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let hung_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": hung_id}),
    )
    .await;
    assert_eq!(hung_after["payload"]["agent"]["status"], "error");
    assert!(hung_after["payload"]["agent"]["turnStartedAt"].is_null());

    // 2. Worker waiting on human permission MUST NOT time out even past `timeoutSecs: 1`!
    let waiting = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "modeId": "auto-review",
            "notifyParent": false,
            "label": "needs-approval",
            "timeoutSecs": 1,
            "prompt": "ASK_FOREVER"
        }),
    )
    .await;
    let wait_id = waiting["payload"]["workerId"].as_str().unwrap().to_owned();

    // Wait until permission is pending.
    let perm_id = loop {
        let fetched = ask(
            &mut sock,
            json!({"type": "fetch_agent_request", "agentId": wait_id}),
        )
        .await;
        if let Some(pid) = fetched["payload"]["agent"]["pendingPermissions"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|p| p["id"].as_str())
        {
            break pid.to_owned();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    // Wait 3.2 seconds (> 1s timeout + > 2s reconciler tick) while permission is pending.
    tokio::time::sleep(Duration::from_millis(3_200)).await;
    let still_waiting = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": wait_id}),
    )
    .await;
    assert_eq!(
        still_waiting["payload"]["agent"]["status"], "running",
        "worker awaiting human approval must NOT time out: {still_waiting}"
    );

    // Approve the pending permission -> completes cleanly!
    send(
        &mut sock,
        json!({
            "type": "session",
            "message": {
                "type": "agent_permission_response",
                "agentId": wait_id,
                "requestId": perm_id,
                "response": {"behavior": "allow"}
            }
        }),
    )
    .await;
    wait_turn_done(&mut sock, &wait_id).await;
}

#[tokio::test]
async fn shared_workers_run_side_by_side_in_the_same_folder() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install_mock_codex(dir.path(), &codex_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Run two jobs here"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let parent_cwd = created["payload"]["agent"]["cwd"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    // A long job that keeps running in the parent's folder.
    let long = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "isolation": "shared",
            "notifyParent": false,
            "label": "long",
            "prompt": "SLOW_WORKER"
        }),
    )
    .await;
    assert_eq!(long["type"], "agent.worker.spawn.response", "{long}");
    assert_eq!(long["payload"]["isolation"], "shared-rw");
    let long_id = long["payload"]["workerId"].as_str().unwrap().to_owned();

    // A second writer in the same folder starts while the first is still running.
    let quick = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "isolation": "shared",
            "notifyParent": false,
            "label": "quick",
            "prompt": "Edit worker2"
        }),
    )
    .await;
    assert_eq!(quick["type"], "agent.worker.spawn.response", "{quick}");
    assert_eq!(quick["payload"]["isolation"], "shared-rw");
    assert_eq!(quick["payload"]["agent"]["cwd"], parent_cwd);
    let quick_id = quick["payload"]["workerId"].as_str().unwrap().to_owned();

    wait_turn_done(&mut sock, &quick_id).await;
    assert!(
        std::path::Path::new(&parent_cwd)
            .join("worker2.txt")
            .is_file()
    );
    let long_now = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": long_id}),
    )
    .await;
    assert_eq!(long_now["payload"]["agent"]["status"], "running");

    // Both were told they share the folder with other writers (it goes with `thread/start`).
    let log = fs::read_to_string(codex_log.with_extension("log.rpc")).unwrap_or_default();
    assert_eq!(log.matches("shared workspace").count(), 2, "{log}");
}

#[tokio::test]
async fn orch_stats_rolls_up_workers_cost_and_duration_on_root() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    // Mock Claude reporting `total_cost_usd` (0.15 for root, 0.05 for worker).
    install(
        dir.path(),
        "claude",
        r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
say '{"type":"system","subtype":"init","session_id":"c-cost"}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{}}}"
            ;;
        *'"type":"user"'*)
            cost="0.15"
            if printf '%s' "$line" | grep -q "CHILD_COST"; then cost="0.05"; fi
            say '{"type":"assistant","message":{"content":[{"type":"text","text":"Costed reply"}]}}'
            say "{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"c-cost\",\"total_cost_usd\":$cost}"
            ;;
    esac
done
"#,
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    // Single conversation without workers must NOT carry `orchStats`.
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Root task"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    let before = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": root_id}),
    )
    .await;
    assert!(before["payload"]["agent"]["orchStats"].is_null());

    // Spawn 2 supervised Claude workers under root.
    for label in ["w1", "w2"] {
        let spawned = ask(
            &mut sock,
            json!({
                "type": "agent.worker.spawn.request",
                "parentAgentId": root_id,
                "to": "claude",
                "role": "reviewer",
                "notifyParent": false,
                "label": label,
                "prompt": "CHILD_COST"
            }),
        )
        .await;
        wait_turn_done(&mut sock, spawned["payload"]["workerId"].as_str().unwrap()).await;
    }

    let after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": root_id}),
    )
    .await;
    let stats = &after["payload"]["agent"]["orchStats"];
    assert_eq!(stats["totalWorkers"], 2, "{stats}");
    assert_eq!(stats["activeWorkers"], 0, "{stats}");
    assert_eq!(stats["totalCostUsd"], 0.25, "{stats}");
    assert!(stats["totalDurationMs"].as_u64().is_some(), "{stats}");
}

#[tokio::test]
async fn timed_out_nested_worker_cancels_subtree_without_restarting_or_stalling_root() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    let a_turns_log = dir.path().join("a_turns.log");
    let b_fast_done = dir.path().join("b_fast.done");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{codex_log}"
A_LOG="{a_turns_log}"
B_FAST_DONE="{b_fast_done}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-nest\"}}}}}}" ;;
            esac ;;
        *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-nest\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/interrupt"'*)
            say "{{\"id\":$id,\"result\":{{}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"interrupted"}}}}}}' ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                reply="Mock Thread Title"
            else
                printf '%s\n' "$line" >> "$LOG"
                if printf '%s' "$line" | grep -q "NESTED_TIMEOUT_PARENT"; then
                    printf 'A_INITIAL\n' >> "$A_LOG"
                    say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                    say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                    aries delegate --to codex --isolation readonly --label b-fast "B_FAST" >/dev/null
                    aries delegate --to codex --isolation readonly --label b-slow "SLOW_WORKER" >/dev/null
                    continue
                elif printf '%s' "$line" | grep -q "SLOW_WORKER"; then
                    say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                    say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                    continue
                elif printf '%s' "$line" | grep -q "Aries Worker Results"; then
                    printf 'A_UNEXPECTED_RESTART\n' >> "$A_LOG"
                    reply="UNEXPECTED_RESTART"
                elif printf '%s' "$line" | grep -q "B_FAST"; then
                    printf 'done\n' > "$B_FAST_DONE"
                    reply="B_FAST_COMPLETED"
                elif printf '%s' "$line" | grep -q "HEALTHY_SIBLING"; then
                    reply="Healthy sibling done"
                elif printf '%s' "$line" | grep -q "EXPLICIT_FOLLOWUP"; then
                    printf 'A_FOLLOWUP\n' >> "$A_LOG"
                    reply="Explicit follow-up succeeded"
                else
                    reply="Codex completed."
                fi
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"agentMessage\",\"id\":\"m1\",\"text\":\"$reply\"}}}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_log = codex_log.display(),
            a_turns_log = a_turns_log.display(),
            b_fast_done = b_fast_done.display(),
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Coordinate nested timeout"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    // Spawn cohort `g-nest` under root: healthy sibling `S` + nested parent `A` (timeoutSecs: 2).
    let sibling = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "readonly",
            "wakeGroupId": "g-nest",
            "notifyParent": true,
            "label": "healthy-sibling",
            "prompt": "HEALTHY_SIBLING"
        }),
    )
    .await;
    assert!(sibling["payload"]["workerId"].is_string());

    let worker_a = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "wakeGroupId": "g-nest",
            "notifyParent": true,
            "label": "worker-a",
            "timeoutSecs": 4,
            "prompt": "NESTED_TIMEOUT_PARENT"
        }),
    )
    .await;
    let worker_a_id = worker_a["payload"]["workerId"].as_str().unwrap().to_owned();

    // Wait for `b-fast` to finish (queuing into A's inbox while A is still hung) and then for A's
    // timeout failure + healthy sibling S's result to unblock root.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("Worker timed out after 4s") && log.contains("Healthy sibling done") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for root to receive A's timeout and S's result; claude log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        b_fast_done.exists(),
        "expected b-fast to have run and queued an inbox delivery on A before timeout"
    );

    // Wait across another reconciler tick (> 2s) to ensure neither b-fast's queued delivery nor
    // b-slow's cancellation restarts timed-out A.
    tokio::time::sleep(Duration::from_millis(2_600)).await;

    let root_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": root_id}),
    )
    .await;
    assert_ne!(
        root_after["payload"]["agent"]["collaborationStopped"], true,
        "timing out a single worker A must NOT set collaborationStopped on root: {root_after}"
    );

    let a_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_a_id}),
    )
    .await;
    assert_eq!(a_after["payload"]["agent"]["status"], "error");
    assert_ne!(
        a_after["payload"]["agent"]["collaborationStopped"], true,
        "timed-out worker A must NOT expose user-facing collaborationStopped: {a_after}"
    );
    assert!(
        a_after["payload"]["agent"].get("subtreeStopped").is_none(),
        "internal subtreeStopped must be stripped from client payloads: {a_after}"
    );
    let persisted_after: Value =
        serde_json::from_str(&fs::read_to_string(svc.0.path().join("state.json")).unwrap())
            .unwrap();
    assert_eq!(
        persisted_after["agents"][&worker_a_id]["subtreeStopped"], true,
        "timed-out worker A must set internal subtreeStopped barrier in persisted state"
    );
    assert_eq!(
        a_after["payload"]["agent"]["pendingInboxCount"]
            .as_u64()
            .unwrap_or(0),
        0
    );

    let children = ask(
        &mut sock,
        json!({"type": "agent.worker.list.request", "parentAgentId": worker_a_id}),
    )
    .await;
    let b_slow = children["payload"]["workers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w.pointer("/lineage/label").and_then(Value::as_str) == Some("b-slow"))
        .expect("expected b-slow child under worker A");
    assert_eq!(
        b_slow["status"], "idle",
        "active descendant b-slow must be canceled when A times out: {b_slow}"
    );

    let a_turns = fs::read_to_string(&a_turns_log).unwrap_or_default();
    assert_eq!(
        a_turns.lines().collect::<Vec<_>>(),
        vec!["A_INITIAL"],
        "timed-out worker A must NOT be restarted by child cancel or queued inbox items: {a_turns}"
    );

    // Explicitly sending a new turn to A clears A's stop flag and succeeds.
    let sent = ask(
        &mut sock,
        json!({
            "type": "agent.worker.send.request",
            "workerId": worker_a_id,
            "text": "EXPLICIT_FOLLOWUP"
        }),
    )
    .await;
    assert!(sent["payload"]["error"].is_null(), "{sent}");
    wait_turn_done(&mut sock, &worker_a_id).await;
    let a_resumed = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_a_id}),
    )
    .await;
    assert_eq!(a_resumed["payload"]["agent"]["status"], "idle");
    assert_ne!(a_resumed["payload"]["agent"]["collaborationStopped"], true);
    let persisted_resumed: Value =
        serde_json::from_str(&fs::read_to_string(svc.0.path().join("state.json")).unwrap())
            .unwrap();
    assert_ne!(
        persisted_resumed["agents"][&worker_a_id]["subtreeStopped"], true,
        "explicit follow-up must clear internal subtreeStopped on worker A"
    );
}

#[tokio::test]
async fn timed_out_worker_during_slow_startup_aborts_process_and_never_resurrects() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let started_marker = dir.path().join("slow_startup_turn_started");
    install_mock_claude(dir.path(), &claude_log);
    // Mock Codex whose `initialize` handshake stalls for 4s (> timeoutSecs: 1).
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
MARKER="{marker}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            sleep 4
            say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-slow-init\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            printf 'started\n' > "$MARKER"
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"Resurrected!"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            marker = started_marker.display(),
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Test slow startup abort"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    let slow = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "readonly",
            "notifyParent": true,
            "label": "slow-init",
            "timeoutSecs": 1,
            "prompt": "Should abort before startup finishes"
        }),
    )
    .await;
    let slow_id = slow["payload"]["workerId"].as_str().unwrap().to_owned();

    // Wait for timeout guard to fire while `initialize` is still sleeping.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("Worker timed out after 1s") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for slow-init worker timeout; claude log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Wait past the 4s `initialize` sleep to verify the aborted startup never runs `turn/start`
    // and never resurrects the timed-out worker.
    tokio::time::sleep(Duration::from_millis(3_500)).await;

    let slow_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": slow_id}),
    )
    .await;
    assert_eq!(
        slow_after["payload"]["agent"]["status"], "error",
        "timed-out worker must stay error and never resurrect: {slow_after}"
    );
    assert!(
        !started_marker.exists(),
        "aborted slow-startup session must never reach turn/start"
    );
}

#[tokio::test]
async fn shared_board_lazy_lifecycle_publish_read_inbox_index_and_root_delete_gc() {
    let dir = tempfile::tempdir().unwrap();
    let workspace_dir = dir.path().join("notes-workspace");
    fs::create_dir_all(&workspace_dir).unwrap();
    fs::write(
        workspace_dir.join("brief.md"),
        "Architecture notes\nLine 2\n",
    )
    .unwrap();

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    // Mock Codex that publishes a verdict via `aries board publish` and checks `aries board list`.
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{log}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            printf 'THREAD:%s\n' "$line" >> "$LOG"
            say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-board-1\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            printf 'TURN:%s\n' "$line" >> "$LOG"
            aries board publish --title "Security Verdict" --kind verdict --summary "No high-severity findings" "Full detailed security review body across modules." >/dev/null
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"Published verdict to board."}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            log = codex_log.display(),
        ),
    );

    let svc = Service(dir);
    svc.start();
    let home = svc.0.path().to_path_buf();
    let mut sock = svc.connect().await;

    // 1. Ordinary single-agent conversation must NOT create any board on disk.
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": workspace_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Single-agent check"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    assert!(
        !home.join("boards").join(&root_id).exists(),
        "ordinary single-agent chat must not lazily create board dir"
    );
    let empty_list = ask(
        &mut sock,
        json!({"type": "agent.board.list.request", "agentId": root_id}),
    )
    .await;
    assert!(empty_list["payload"]["board"].is_null());
    assert_eq!(empty_list["payload"]["items"], json!([]));

    // 2. Publish file from workspace via `sourcePath` AND verify traversal rejection.
    let bad_src = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "Escape",
            "sourcePath": "/etc/hosts"
        }),
    )
    .await;
    assert_eq!(bad_src["type"], "rpc_error");

    let pub_file = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "Workspace Brief",
            "kind": "file",
            "sourcePath": "brief.md"
        }),
    )
    .await;
    assert_eq!(pub_file["type"], "agent.board.publish.response");
    let item1_id = pub_file["payload"]["item"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let abs_path = pub_file["payload"]["absolutePath"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(Path::new(&abs_path).is_file());
    assert!(abs_path.contains(&format!("boards/{root_id}/shared/")));

    // Read full & bounded-truncated content.
    let read_full = ask(
        &mut sock,
        json!({"type": "agent.board.read.request", "agentId": root_id, "itemId": item1_id}),
    )
    .await;
    assert_eq!(
        read_full["payload"]["content"],
        "Architecture notes\nLine 2\n"
    );
    assert_eq!(read_full["payload"]["truncated"], false);

    // Publish large note and test bounded truncation with maxBytes=1024.
    let big_body = "x".repeat(3000);
    let pub_big = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "Long Report",
            "kind": "note",
            "content": big_body,
        }),
    )
    .await;
    let big_id = pub_big["payload"]["item"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let read_trunc = ask(
        &mut sock,
        json!({
            "type": "agent.board.read.request",
            "agentId": root_id,
            "itemId": big_id,
            "maxBytes": 1024
        }),
    )
    .await;
    assert_eq!(read_trunc["payload"]["truncated"], true);
    assert_eq!(
        read_trunc["payload"]["content"].as_str().unwrap().len(),
        1024
    );

    // 3. Cross-provider worker publishes to board via CLI, and parent's coalesced inbox
    //    envelope receives the `### Shared Board` index + absolute paths.
    let spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": true,
            "label": "sec-review",
            "prompt": "Publish verdict"
        }),
    )
    .await;
    assert_eq!(spawned["type"], "agent.worker.spawn.response");
    // Board shared dir must be attached read-only in worker's additionalDirectories.
    let extra_dirs = spawned["payload"]["agent"]["additionalDirectories"]
        .as_array()
        .unwrap();
    assert!(
        extra_dirs
            .iter()
            .filter_map(Value::as_str)
            .any(|d| d.ends_with(&format!("boards/{root_id}/shared"))),
        "board shared dir should be mounted: {extra_dirs:?}"
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("Shared Board") && log.contains("Security Verdict") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for board index in parent inbox; log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // 4. Archive & permanently delete root -> board metadata and `<home>/boards/<rootId>` are GC'd.
    let archived = ask(
        &mut sock,
        json!({"type": "archive_agent_request", "agentId": root_id}),
    )
    .await;
    assert_eq!(archived["type"], "archive_agent_response");
    let deleted = ask(
        &mut sock,
        json!({"type": "delete_agents_request", "agentIds": [root_id]}),
    )
    .await;
    assert_eq!(deleted["type"], "delete_agents_response");
    assert!(
        !home.join("boards").join(&root_id).exists(),
        "board directory must be cleaned up on root permanent delete"
    );
    let after_list = ask(
        &mut sock,
        json!({"type": "agent.board.list.request", "boardId": root_id}),
    )
    .await;
    assert!(after_list["payload"]["board"].is_null());
}

#[tokio::test]
async fn non_git_parallel_isolated_dir_workers_produce_artifacts_preview_and_safe_copy() {
    let dir = tempfile::tempdir().unwrap();
    let non_git_dir = dir.path().join("research-folder");
    fs::create_dir_all(&non_git_dir).unwrap();
    fs::write(
        non_git_dir.join("existing.md"),
        "original workspace content\n",
    )
    .unwrap();

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    // Mock Codex worker that writes files into its own cwd (`runDir`), sleeps briefly so
    // both non-git isolated-dir workers genuinely overlap concurrently, then finishes.
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{log}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            printf 'THREAD:%s\n' "$line" >> "$LOG"
            say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-iso\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            printf 'TURN:%s\n' "$line" >> "$LOG"
            sleep 1
            if printf '%s' "$line" | grep -q "TRACK_A"; then
                printf '# Track A Report\nSummary of A\n' > report-a.md
                printf 'different content\n' > existing.md
            else
                mkdir -p sub
                printf '# Track B Report\nSummary of B\n' > sub/report-b.md
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"Wrote output files."}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            log = codex_log.display(),
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": non_git_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Non-git parallel research"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    // Spawn TWO concurrent workers in the non-git folder (default isolation -> `isolated-dir`).
    let w1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "wakeGroupId": "ng-g1",
            "notifyParent": true,
            "label": "track-a",
            "prompt": "TRACK_A"
        }),
    )
    .await;
    assert_eq!(w1["type"], "agent.worker.spawn.response", "{w1}");
    assert_eq!(w1["payload"]["isolation"], "isolated-dir");
    let w1_id = w1["payload"]["workerId"].as_str().unwrap().to_owned();

    let w2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "wakeGroupId": "ng-g1",
            "notifyParent": true,
            "label": "track-b",
            "prompt": "TRACK_B"
        }),
    )
    .await;
    // Must succeed concurrently with ZERO "Another shared-rw worker is already running" error!
    assert_eq!(w2["type"], "agent.worker.spawn.response", "{w2}");
    assert_eq!(w2["payload"]["isolation"], "isolated-dir");
    let w2_id = w2["payload"]["workerId"].as_str().unwrap().to_owned();

    let run1 = w1["payload"]["agent"]["lineage"]["runDir"]
        .as_str()
        .unwrap();
    let run2 = w2["payload"]["agent"]["lineage"]["runDir"]
        .as_str()
        .unwrap();
    assert_ne!(run1, run2);
    assert_eq!(w1["payload"]["agent"]["cwd"], run1);
    assert_eq!(w2["payload"]["agent"]["cwd"], run2);

    // Wait for coalesced parent delivery containing both workers' produced artifacts.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("report-a.md") && log.contains("sub/report-b.md") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for isolated-dir artifacts in parent inbox; log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Verify `agent.worker.artifacts.request` lists and previews files safely, rejecting traversal.
    let bad_art = ask(
        &mut sock,
        json!({
            "type": "agent.worker.artifacts.request",
            "workerId": w1_id,
            "path": "../escape.txt"
        }),
    )
    .await;
    assert_eq!(bad_art["type"], "rpc_error");

    let art1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.artifacts.request",
            "workerId": w1_id,
            "path": "report-a.md"
        }),
    )
    .await;
    assert_eq!(art1["type"], "agent.worker.artifacts.response");
    assert_eq!(
        art1["payload"]["file"]["content"],
        "# Track A Report\nSummary of A\n"
    );
    assert_eq!(art1["payload"]["file"]["truncated"], false);

    // Copying ALL files of w1 WITHOUT overwrite must fail cleanly on `existing.md` conflict
    // and leave `report-a.md` uncopied (atomic pre-flight!).
    let conflict = ask(
        &mut sock,
        json!({"type": "agent.worker.apply.request", "workerId": w1_id}),
    )
    .await;
    assert_eq!(conflict["type"], "rpc_error");
    assert!(!non_git_dir.join("report-a.md").exists());
    assert_eq!(
        fs::read_to_string(non_git_dir.join("existing.md")).unwrap(),
        "original workspace content\n"
    );

    // Selective copy of `report-a.md` succeeds cleanly without touching `existing.md`.
    let sel = ask(
        &mut sock,
        json!({
            "type": "agent.worker.apply.request",
            "workerId": w1_id,
            "paths": ["report-a.md"]
        }),
    )
    .await;
    assert_eq!(sel["type"], "agent.worker.apply.response");
    assert_eq!(sel["payload"]["copiedFiles"], json!(["report-a.md"]));
    assert_eq!(
        fs::read_to_string(non_git_dir.join("report-a.md")).unwrap(),
        "# Track A Report\nSummary of A\n"
    );
    assert_eq!(
        fs::read_to_string(non_git_dir.join("existing.md")).unwrap(),
        "original workspace content\n"
    );

    // Copy w2 nested file (`sub/report-b.md`) creates parent dir cleanly.
    let copy_b = ask(
        &mut sock,
        json!({"type": "agent.worker.apply.request", "workerId": w2_id}),
    )
    .await;
    assert_eq!(copy_b["type"], "agent.worker.apply.response");
    assert_eq!(
        fs::read_to_string(non_git_dir.join("sub/report-b.md")).unwrap(),
        "# Track B Report\nSummary of B\n"
    );
}

#[tokio::test]
async fn git_worktree_dirty_snapshot_diff_rpc_handles_and_delete_gc() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);
    // Add an uncommitted dirty modification before spawning worker.
    fs::write(repo_dir.join("hello.txt"), "initial\ndirty-parent-line\n").unwrap();

    let claude_log = dir.path().join("claude.log");
    install_mock_claude(dir.path(), &claude_log);
    // Mock Codex that edits `hello.txt` and creates `feature.txt` in its worktree.
    install(
        dir.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"codex-wt-m2\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            printf 'worker-line\n' >> hello.txt
            printf 'feature-content\n' > feature.txt
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"t1"}}}'
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m1","text":"Updated hello.txt and added feature.txt"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"t1","status":"completed"}}}' ;;
    esac
done
"#,
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Test dirty snapshot and diff"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    let spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": false,
            "label": "wt-m2",
            "prompt": "Add feature"
        }),
    )
    .await;
    assert_eq!(spawned["type"], "agent.worker.spawn.response");
    let worker_id = spawned["payload"]["workerId"].as_str().unwrap().to_owned();
    let wt_dir = spawned["payload"]["agent"]["lineage"]["worktreeDir"]
        .as_str()
        .unwrap()
        .to_owned();
    let wt_branch = spawned["payload"]["agent"]["lineage"]["worktreeBranch"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(spawned["payload"]["agent"]["lineage"]["fromDirty"], true);
    wait_turn_done(&mut sock, &worker_id).await;

    // `git::handles` must allow inspecting active `lineage.worktreeDir` directly.
    let wt_status = ask(
        &mut sock,
        json!({"type": "checkout_status_request", "cwd": wt_dir}),
    )
    .await;
    assert_eq!(wt_status["type"], "checkout_status_response");
    assert_eq!(wt_status["payload"]["isGit"], true);

    // `agent.worker.diff.request` returns visual `DiffFile[]` against the dirty snapshot baseline.
    let diff = ask(
        &mut sock,
        json!({"type": "agent.worker.diff.request", "workerId": worker_id}),
    )
    .await;
    assert_eq!(diff["type"], "agent.worker.diff.response");
    assert_eq!(diff["payload"]["fromDirty"], true);
    let paths: Vec<&str> = diff["payload"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["path"].as_str())
        .collect();
    assert!(paths.contains(&"hello.txt"), "{paths:?}");
    assert!(paths.contains(&"feature.txt"), "{paths:?}");

    // Selective apply ONLY `feature.txt` (1 of 2 changed files) with `removeWorktree: true`:
    // MUST accumulate `appliedPaths`, keep `appliedAt` unset, and preserve the worktree!
    let applied = ask(
        &mut sock,
        json!({
            "type": "agent.worker.apply.request",
            "workerId": worker_id,
            "paths": ["feature.txt"],
            "removeWorktree": true
        }),
    )
    .await;
    assert_eq!(applied["type"], "agent.worker.apply.response");
    assert_eq!(applied["payload"]["fullyApplied"], false);
    assert_eq!(applied["payload"]["appliedPaths"], json!(["feature.txt"]));
    assert!(
        Path::new(&wt_dir).is_dir(),
        "partial apply must NOT remove worktree while unapplied files remain"
    );
    let listed_partial = ask(
        &mut sock,
        json!({"type": "agent.worker.list.request", "parentAgentId": root_id}),
    )
    .await;
    let partial_worker = listed_partial["payload"]["workers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == worker_id)
        .unwrap();
    assert!(
        partial_worker["lineage"]["appliedAt"].is_null(),
        "partial apply must NOT mark appliedAt"
    );
    assert_eq!(
        partial_worker["lineage"]["appliedPaths"],
        json!(["feature.txt"])
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("feature.txt")).unwrap(),
        "feature-content\n"
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("hello.txt")).unwrap(),
        "initial\ndirty-parent-line\n"
    );

    // Archive and permanently delete root -> worktree folder AND `aries/worker-*` branch GC'd!
    let _ = ask(
        &mut sock,
        json!({"type": "archive_agent_request", "agentId": root_id}),
    )
    .await;
    let deleted = ask(
        &mut sock,
        json!({"type": "delete_agents_request", "agentIds": [root_id]}),
    )
    .await;
    assert_eq!(deleted["type"], "delete_agents_response");
    assert!(
        !Path::new(&wt_dir).exists(),
        "worktree dir must be removed on permanent delete: {wt_dir}"
    );
    let branch_out = Command::new("git")
        .current_dir(&repo_dir)
        .args(["branch", "--list", &wt_branch])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&branch_out.stdout).trim(),
        "",
        "temporary worker branch must be deleted on permanent delete"
    );
}

#[tokio::test]
async fn cleanup_preserves_committed_unapplied_branch_and_partial_apply_tracks_remaining_files() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    install_mock_claude(dir.path(), &claude_log);
    // Mock Codex:
    // - "COMMIT_WORK": writes and commits `committed.txt` (clean WT, unapplied commit!)
    // - "TWO_FILES": writes `a.txt` and `b.txt`
    // - "NOOP": makes no edits or commits
    install(
        dir.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
CWD=""
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*)
            CWD=$(printf '%s' "$line" | sed -n 's/.*"cwd":"\([^"]*\)".*/\1/p')
            say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"codex-br\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"t1"}}}'
            if [ -n "$CWD" ]; then
                case "$line" in
                    *COMMIT_WORK*)
                        printf 'committed-only\n' > "$CWD/committed.txt"
                        git -C "$CWD" add committed.txt
                        git -C "$CWD" -c user.name=Test -c user.email=t@t -c commit.gpgsign=false commit -m "worker commit" >/dev/null 2>&1 ;;
                    *TWO_FILES*)
                        printf 'file-a\n' > "$CWD/a.txt"
                        printf 'file-b\n' > "$CWD/b.txt" ;;
                esac
            fi
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m1","text":"Done"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"t1","status":"completed"}}}' ;;
    esac
done
"#,
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Coordinate cleanup test"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    // 1. Committed-but-unapplied worker: non-force cleanup MUST preserve its git branch!
    let committed_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": false,
            "label": "committed",
            "prompt": "COMMIT_WORK"
        }),
    )
    .await;
    let committed_id = committed_w["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let committed_wt = committed_w["payload"]["agent"]["lineage"]["worktreeDir"]
        .as_str()
        .unwrap()
        .to_owned();
    let committed_branch = committed_w["payload"]["agent"]["lineage"]["worktreeBranch"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &committed_id).await;

    let cleaned = ask(
        &mut sock,
        json!({"type": "agent.worker.cleanup.request", "workerId": committed_id, "force": false}),
    )
    .await;
    assert_eq!(cleaned["type"], "agent.worker.cleanup.response");
    assert!(!Path::new(&committed_wt).exists());
    let br_check = Command::new("git")
        .current_dir(&repo_dir)
        .args(["branch", "--list", &committed_branch])
        .output()
        .unwrap();
    assert!(
        !String::from_utf8_lossy(&br_check.stdout).trim().is_empty(),
        "committed-but-unapplied branch must be preserved on non-force cleanup: {committed_branch}"
    );

    // 2. No-op worker with zero changes: non-force cleanup SHOULD delete unused branch.
    let noop_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": false,
            "label": "noop",
            "prompt": "NOOP"
        }),
    )
    .await;
    let noop_id = noop_w["payload"]["workerId"].as_str().unwrap().to_owned();
    let noop_branch = noop_w["payload"]["agent"]["lineage"]["worktreeBranch"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &noop_id).await;

    let cleaned_noop = ask(
        &mut sock,
        json!({"type": "agent.worker.cleanup.request", "workerId": noop_id, "force": false}),
    )
    .await;
    assert_eq!(cleaned_noop["type"], "agent.worker.cleanup.response");
    let noop_br_check = Command::new("git")
        .current_dir(&repo_dir)
        .args(["branch", "--list", &noop_branch])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&noop_br_check.stdout).trim(),
        "",
        "unused worker branch with zero commits should be cleaned up"
    );

    // 3. Partial apply -> remaining apply completes `appliedAt` and removes worktree when requested.
    let two_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": false,
            "label": "two",
            "prompt": "TWO_FILES"
        }),
    )
    .await;
    let two_id = two_w["payload"]["workerId"].as_str().unwrap().to_owned();
    let two_wt = two_w["payload"]["agent"]["lineage"]["worktreeDir"]
        .as_str()
        .unwrap()
        .to_owned();
    let two_branch = two_w["payload"]["agent"]["lineage"]["worktreeBranch"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &two_id).await;

    let p1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.apply.request",
            "workerId": two_id,
            "paths": ["a.txt"],
            "removeWorktree": true
        }),
    )
    .await;
    assert_eq!(p1["payload"]["fullyApplied"], false);
    assert_eq!(p1["payload"]["appliedPaths"], json!(["a.txt"]));
    assert!(Path::new(&two_wt).is_dir());

    let p2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.apply.request",
            "workerId": two_id,
            "paths": ["b.txt"],
            "removeWorktree": true
        }),
    )
    .await;
    assert_eq!(p2["payload"]["fullyApplied"], true);
    assert_eq!(p2["payload"]["appliedPaths"], json!(["a.txt", "b.txt"]));
    assert!(!Path::new(&two_wt).exists());
    assert_eq!(
        fs::read_to_string(repo_dir.join("a.txt")).unwrap(),
        "file-a\n"
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("b.txt")).unwrap(),
        "file-b\n"
    );
    let two_br_check = Command::new("git")
        .current_dir(&repo_dir)
        .args(["branch", "--list", &two_branch])
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&two_br_check.stdout).trim(), "");
}

#[tokio::test]
async fn deleting_root_preserves_surviving_promoted_worker_run_dir_and_partial_isolated_copy() {
    let dir = tempfile::tempdir().unwrap();
    let notes_dir = dir.path().join("notes");
    fs::create_dir_all(&notes_dir).unwrap();
    fs::write(notes_dir.join("input.md"), "# Spec\n").unwrap();

    let claude_log = dir.path().join("claude.log");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
CWD=""
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*)
            CWD=$(printf '%s' "$line" | sed -n 's/.*"cwd":"\([^"]*\)".*/\1/p')
            say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"codex-promo\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"t1"}}}'
            if [ -n "$CWD" ]; then
                printf 'part1\n' > "$CWD/one.md"
                printf 'part2\n' > "$CWD/two.md"
            fi
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m1","text":"Created outputs"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"t1","status":"completed"}}}' ;;
    esac
done
"#,
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": notes_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Manage non-git workers"
            }
        }),
    )
    .await;
    let root_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    // Publish a board note + spawn two non-git isolated-dir workers.
    let _ = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "Shared Brief",
            "content": "Keep promoted workers safe."
        }),
    )
    .await;
    let w_prom = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": false,
            "label": "promoted-worker",
            "prompt": "Write outputs"
        }),
    )
    .await;
    let w_prom_id = w_prom["payload"]["workerId"].as_str().unwrap().to_owned();
    let w_prom_run = w_prom["payload"]["agent"]["lineage"]["runDir"]
        .as_str()
        .unwrap()
        .to_owned();

    let w_unprom = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": root_id,
            "to": "codex",
            "role": "worker",
            "isolation": "isolated",
            "notifyParent": false,
            "label": "ephemeral-worker",
            "prompt": "Write outputs"
        }),
    )
    .await;
    let w_unprom_id = w_unprom["payload"]["workerId"].as_str().unwrap().to_owned();
    let w_unprom_run = w_unprom["payload"]["agent"]["lineage"]["runDir"]
        .as_str()
        .unwrap()
        .to_owned();
    // Poll until both concurrent isolated-dir workers settle (avoids WS frame-ordering races).
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        let listed = ask(
            &mut sock,
            json!({"type": "agent.worker.list.request", "parentAgentId": root_id}),
        )
        .await;
        let ws = listed["payload"]["workers"].as_array().unwrap();
        let both_idle = [&w_prom_id, &w_unprom_id].iter().all(|id| {
            ws.iter().any(|w| {
                w["id"].as_str() == Some(id.as_str())
                    && w["status"] == "idle"
                    && w["lineage"]["settling"] != true
            })
        });
        if both_idle {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for isolated-dir workers to settle: {ws:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Partial copy of 1 of 2 isolated-dir artifacts with `removeWorktree: true`:
    // MUST NOT set appliedAt and MUST NOT delete `runDir`.
    let partial_copy = ask(
        &mut sock,
        json!({
            "type": "agent.worker.apply.request",
            "workerId": w_prom_id,
            "paths": ["one.md"],
            "removeWorktree": true
        }),
    )
    .await;
    assert_eq!(partial_copy["type"], "agent.worker.apply.response");
    assert_eq!(partial_copy["payload"]["fullyApplied"], false);
    assert_eq!(partial_copy["payload"]["appliedPaths"], json!(["one.md"]));
    assert!(Path::new(&w_prom_run).join("two.md").is_file());

    // Promote `w_prom_id` so it survives root deletion.
    let promoted = ask(
        &mut sock,
        json!({"type": "agent.worker.promote.request", "workerId": w_prom_id}),
    )
    .await;
    assert_eq!(promoted["type"], "agent.worker.promote.response");

    // Archive and permanently delete root!
    let _ = ask(
        &mut sock,
        json!({"type": "archive_agent_request", "agentId": root_id}),
    )
    .await;
    let del_root = ask(
        &mut sock,
        json!({"type": "delete_agents_request", "agentIds": [root_id]}),
    )
    .await;
    assert_eq!(del_root["type"], "delete_agents_response");

    // Unpromoted sibling's run dir MUST be cleaned up, while promoted worker's run dir SURVIVES!
    assert!(
        !Path::new(&w_unprom_run).exists(),
        "unpromoted worker runDir should be removed"
    );
    assert!(
        Path::new(&w_prom_run).join("two.md").is_file(),
        "surviving promoted worker runDir must NOT be destroyed when deleting root"
    );
    let board_root_dir = svc.0.path().join("boards").join(&root_id);
    assert!(board_root_dir.join("shared").is_dir());

    // Now archive & permanently delete the promoted worker too -> board directory is finally GC'd!
    let _ = ask(
        &mut sock,
        json!({"type": "archive_agent_request", "agentId": w_prom_id}),
    )
    .await;
    let del_prom = ask(
        &mut sock,
        json!({"type": "delete_agents_request", "agentIds": [w_prom_id]}),
    )
    .await;
    assert_eq!(del_prom["type"], "delete_agents_response");
    assert!(
        !board_root_dir.exists(),
        "board dir should be GC'd once last surviving promoted worker is deleted"
    );
}

#[tokio::test]
async fn meta_router_rpc_spawn_extends_fallback_and_cli_flags() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install_mock_codex(dir.path(), &codex_log);

    // Configure custom `extends` accounts + a disabled account so dynamic discovery
    // and family-level exclusion are exercised end-to-end.
    fs::write(
        dir.path().join("config.json"),
        serde_json::to_string_pretty(&json!({
            "providers": {
                "work-claude": {
                    "extends": "claude",
                    "enabled": true,
                    "command": [dir.path().join("claude").display().to_string()],
                    "env": {"ANTHROPIC_API_KEY": "test-key"},
                    "models": [{"id": "claude-work-v1", "label": "Claude Work", "isDefault": true}]
                },
                "codex": {
                    "enabled": true,
                    "command": [dir.path().join("codex").display().to_string()],
                    "env": {"OPENAI_API_KEY": "test-key"},
                    "models": [
                        {"id": "codex-v1", "label": "Codex V1", "isDefault": true},
                        {"id": "codex-alt-v2", "label": "Codex Alt V2", "isDefault": false}
                    ]
                },
                "off-codex": {
                    "extends": "codex",
                    "enabled": false
                },
                "antigravity": {"enabled": false},
                "grok": {"enabled": false}
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    // 1. Start a parent conversation on custom `extends` provider `work-claude` (family = `claude`).
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "work-claude", "modeId": "auto"},
                "initialPrompt": "Initial analysis"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    // 2. Dry-run `agent.orchestration.route.request`: `different_family` from `work-claude`
    //    MUST exclude BOTH `work-claude` and built-in `claude`, choosing `codex`.
    let preview = ask(
        &mut sock,
        json!({
            "type": "agent.orchestration.route.request",
            "agentId": parent_id,
            "route": {"strategy": "different_family", "preferQuota": true}
        }),
    )
    .await;
    assert_eq!(preview["type"], "agent.orchestration.route.response");
    assert_eq!(preview["payload"]["provider"], "codex");
    assert_eq!(preview["payload"]["family"], "codex");
    assert_eq!(preview["payload"]["usedFallback"], false);
    assert!(
        preview["payload"]["reason"]
            .as_str()
            .unwrap()
            .contains("different_family")
    );
    assert!(preview["payload"]["candidates"].as_array().unwrap().len() >= 2);

    // 3. Spawn via `route` object -> chooses `codex` and persists `lineage.routeReason`.
    let routed = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "route": {"strategy": "different_family", "requireCapabilities": ["hasReadOnlySandbox"]},
            "isolation": "readonly",
            "notifyParent": false,
            "label": "routed-check",
            "prompt": "Independent check"
        }),
    )
    .await;
    assert_eq!(routed["type"], "agent.worker.spawn.response");
    assert_eq!(routed["payload"]["agent"]["provider"], "codex");
    let reason = routed["payload"]["agent"]["lineage"]["routeReason"]
        .as_str()
        .expect("persisted routeReason");
    assert!(
        reason.contains("different_family") && reason.contains("hasReadOnlySandbox"),
        "{reason}"
    );
    wait_turn_done(&mut sock, routed["payload"]["workerId"].as_str().unwrap()).await;

    // 4. Spawn via compact `to: "route:different_family"` shorthand!
    let shorthand = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "route:different_family+prefer_quota",
            "isolation": "readonly",
            "notifyParent": false,
            "label": "shorthand-check",
            "prompt": "Check via shorthand"
        }),
    )
    .await;
    assert_eq!(shorthand["type"], "agent.worker.spawn.response");
    assert_eq!(shorthand["payload"]["agent"]["provider"], "codex");
    assert!(shorthand["payload"]["routeReason"].is_string());
    wait_turn_done(
        &mut sock,
        shorthand["payload"]["workerId"].as_str().unwrap(),
    )
    .await;

    // 5. Disabled primary WITHOUT fallback MUST fail; WITH explicit fallback succeeds & records `usedFallback: true`.
    let no_fb = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "off-codex",
            "isolation": "readonly",
            "notifyParent": false,
            "prompt": "Should fail"
        }),
    )
    .await;
    assert_eq!(no_fb["type"], "rpc_error");

    // Regression: when fallback is used, the failed primary's explicit `model`,
    // `thinkingOptionId`, and `modeId` MUST NOT override the fallback provider's model/defaults.
    let with_fb = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "off-codex",
            "model": "claude-only-primary-model",
            "thinkingOptionId": "primary-only-thinking",
            "modeId": "bypassPermissions",
            "route": {"fallback": ["codex"]},
            "isolation": "readonly",
            "notifyParent": false,
            "label": "fallback-worker",
            "prompt": "Run via fallback"
        }),
    )
    .await;
    assert_eq!(with_fb["type"], "agent.worker.spawn.response");
    assert_eq!(with_fb["payload"]["agent"]["provider"], "codex");
    assert_eq!(with_fb["payload"]["usedFallback"], true);
    assert_eq!(
        with_fb["payload"]["agent"]["model"], "codex-v1",
        "fallback must use fallback provider's resolved model, not primary request.model: {with_fb}"
    );
    assert!(
        with_fb["payload"]["agent"]["thinkingOptionId"].is_null(),
        "fallback must ignore primary request.thinkingOptionId: {with_fb}"
    );
    assert!(
        with_fb["payload"]["agent"]["lineage"]["routeReason"]
            .as_str()
            .unwrap()
            .contains("fallback")
    );
    wait_turn_done(&mut sock, with_fb["payload"]["workerId"].as_str().unwrap()).await;

    // Fallback entry with its own explicit `:model` uses that fallback model, not primary `request.model`.
    let with_fb_model = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "off-codex",
            "model": "claude-only-primary-model",
            "route": {"fallback": ["codex:codex-alt-v2"]},
            "isolation": "readonly",
            "notifyParent": false,
            "label": "fallback-explicit-model",
            "prompt": "Run via fallback explicit model"
        }),
    )
    .await;
    assert_eq!(with_fb_model["type"], "agent.worker.spawn.response");
    assert_eq!(with_fb_model["payload"]["agent"]["provider"], "codex");
    assert_eq!(with_fb_model["payload"]["usedFallback"], true);
    assert_eq!(with_fb_model["payload"]["agent"]["model"], "codex-alt-v2");
    wait_turn_done(
        &mut sock,
        with_fb_model["payload"]["workerId"].as_str().unwrap(),
    )
    .await;

    // 6. CLI `aries delegate` with `--route`, `--prefer-quota`, `--require`, `--no-notify`, `--context`, `--attach`.
    fs::write(repo_dir.join("brief.txt"), "CLI_ATTACHED_BRIEF_CONTENT\n").unwrap();
    let cli_out = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .env_remove("ARIES_AGENT_TOKEN")
        .args([
            "delegate",
            "--home",
            svc.0.path().to_str().unwrap(),
            "--parent",
            &parent_id,
            "--route",
            "different_family",
            "--prefer-quota",
            "--require",
            "hasReadOnlySandbox",
            "--isolation",
            "readonly",
            "--no-notify",
            "--context",
            "attach",
            "--attach",
            "brief.txt",
            "--json",
            "Inspect brief",
        ])
        .output()
        .unwrap();
    assert!(
        cli_out.status.success(),
        "cli delegate failed: {}",
        String::from_utf8_lossy(&cli_out.stderr)
    );
    let cli_json: Value = serde_json::from_slice(&cli_out.stdout).unwrap();
    assert_eq!(cli_json["agent"]["provider"], "codex");
    assert_eq!(cli_json["agent"]["lineage"]["notifyParent"], false);
    assert!(
        cli_json["routeReason"]
            .as_str()
            .unwrap()
            .contains("different_family")
    );
    wait_turn_done(&mut sock, cli_json["workerId"].as_str().unwrap()).await;
    let codex_rpc = fs::read_to_string(codex_log.with_extension("log.rpc")).unwrap();
    assert!(
        codex_rpc.contains("CLI_ATTACHED_BRIEF_CONTENT"),
        "expected CLI attached file in codex developerInstructions: {codex_rpc}"
    );
}

#[tokio::test]
async fn reviewer_followup_keeps_the_original_scope_and_carries_provider_only_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &dir.path().join("claude.log"));
    install_mock_codex(dir.path(), &log);
    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let parent = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo},
            "agent": {"config": {"provider": "claude"}, "initialPrompt": "prepare review"}
        }),
    )
    .await;
    let parent_id = parent["payload"]["agent"]["id"].as_str().unwrap();
    wait_turn_done(&mut sock, parent_id).await;
    let file = repo.join("hello.txt");
    fs::write(&file, "first review\n").unwrap();
    let spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request", "parentAgentId": parent_id, "role": "reviewer",
            "to": "codex", "notifyParent": false, "prompt": "Review the changes"
        }),
    )
    .await;
    let worker = spawned["payload"]["workerId"].as_str().unwrap();
    assert!(spawned["payload"]["agent"].get("reviewScope").is_none());
    wait_turn_done(&mut sock, worker).await;
    let send =
        |words: &str| json!({"type":"agent.worker.send.request","workerId":worker,"text":words});
    fs::write(&file, "fix\n").unwrap();
    fs::write(repo.join("private.txt"), "SENSITIVE\n").unwrap();
    assert!(
        Command::new("git")
            .args(["add", "private.txt"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success()
    );
    let sent = ask(&mut sock, send("Check the fix")).await;
    assert_eq!(sent["type"], "agent.worker.send.response", "{sent}");
    wait_turn_done(&mut sock, worker).await;
    let prompts = fs::read_to_string(&log).unwrap();
    let turn = prompts.lines().last().unwrap();
    assert!(
        turn.contains("Changes since the last review") && turn.contains("Codex completed."),
        "{turn}"
    );
    assert!(turn.contains("-first review") && turn.contains("+fix") && turn.contains("SHA-256"));
    assert!(!turn.contains("SENSITIVE") && !turn.contains("private.txt"));
    let read = ask(
        &mut sock,
        json!({"type":"agent.worker.read.request","workerId":worker}),
    )
    .await;
    assert_eq!(read["payload"]["messages"][2]["text"], "Check the fix");
    fs::write(&file, "initial\n").unwrap();
    ask(&mut sock, send("Check the revert")).await;
    wait_turn_done(&mut sock, worker).await;
    let prompts = fs::read_to_string(&log).unwrap();
    let turn = prompts.lines().last().unwrap();
    assert!(turn.contains("-fix") && turn.contains("+initial"), "{turn}");
    drop(sock);
    let stop = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .args(["daemon", "stop", "--home"])
        .arg(svc.0.path())
        .output()
        .unwrap();
    assert!(stop.status.success());
    svc.start();
    let mut sock = svc.connect().await;
    fs::write(&file, "after restart\n").unwrap();
    ask(&mut sock, send("Recheck")).await;
    wait_turn_done(&mut sock, worker).await;
    let prompts = fs::read_to_string(&log).unwrap();
    let turn = prompts.lines().last().unwrap();
    assert!(
        turn.contains("Baseline unavailable") && turn.contains("+after restart"),
        "{turn}"
    );
    assert!(turn.contains("Codex completed."), "{turn}");
    assert!(!turn.contains("SENSITIVE") && !turn.contains("private.txt"));
}

#[tokio::test]
async fn composable_context_modes_and_path_traversal_rejection() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    let outside_dir = dir.path().join("outside");
    fs::create_dir_all(&repo_dir).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    init_git_repo(&repo_dir);
    fs::write(repo_dir.join("notes.txt"), "ATTACHED_FILE_MARKER_42\n").unwrap();
    fs::write(
        repo_dir.join("hello.txt"),
        "initial\nUNCOMMITTED_DIFF_MARKER_99\n",
    )
    .unwrap();
    fs::write(
        outside_dir.join("secret.txt"),
        "OUTSIDE_SECRET_DO_NOT_READ\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(
        outside_dir.join("secret.txt"),
        repo_dir.join("escape_link.txt"),
    )
    .unwrap();

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install_mock_codex(dir.path(), &codex_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "auto"},
                "initialPrompt": "PARENT_CONVERSATION_GOAL_TOKEN_777"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    // Publish a board item on root's Shared Board.
    let published = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": parent_id,
            "title": "Research Finding",
            "kind": "note",
            "content": "BOARD_ITEM_MARKER_888"
        }),
    )
    .await;
    assert_eq!(published["type"], "agent.board.publish.response");
    let board_item_id = published["payload"]["item"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let rpc_log_path = codex_log.with_extension("log.rpc");
    let rpc_len = || {
        fs::read_to_string(&rpc_log_path)
            .map(|s| s.len())
            .unwrap_or(0)
    };
    let rpc_since = |offset: usize| {
        fs::read_to_string(&rpc_log_path)
            .unwrap_or_default()
            .get(offset..)
            .unwrap_or_default()
            .to_owned()
    };

    // 1. `context.mode == "clean"` on a reviewer: MUST NOT inject parent brief OR git diff!
    let off = rpc_len();
    let clean_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "reviewer",
            "isolation": "readonly",
            "notifyParent": false,
            "context": {"mode": "clean"},
            "prompt": "Fresh unbiased eyes"
        }),
    )
    .await;
    assert_eq!(clean_w["type"], "agent.worker.spawn.response");
    wait_turn_done(&mut sock, clean_w["payload"]["workerId"].as_str().unwrap()).await;
    let clean_rpc = rpc_since(off);
    assert!(
        !clean_rpc.contains("PARENT_CONVERSATION_GOAL_TOKEN_777"),
        "{clean_rpc}"
    );
    assert!(
        !clean_rpc.contains("UNCOMMITTED_DIFF_MARKER_99"),
        "{clean_rpc}"
    );
    let clean_id = &clean_w["payload"]["workerId"];
    ask(
        &mut sock,
        json!({"type":"agent.worker.send.request","workerId":clean_id,"text":"Still clean"}),
    )
    .await;
    wait_turn_done(&mut sock, clean_id.as_str().unwrap()).await;
    let prompts = fs::read_to_string(&codex_log).unwrap();
    let turn = prompts.lines().last().unwrap();
    assert!(turn.contains("Still clean"));
    assert!(!turn.contains("UNCOMMITTED_DIFF_MARKER_99") && !turn.contains("Aries review context"));

    // 2. `context.mode == "brief"` (includeDiff omitted/false): injects parent brief, NO git diff!
    let off = rpc_len();
    let brief_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "isolation": "readonly",
            "notifyParent": false,
            "context": {"mode": "brief"},
            "prompt": "Continue with brief"
        }),
    )
    .await;
    assert_eq!(brief_w["type"], "agent.worker.spawn.response");
    wait_turn_done(&mut sock, brief_w["payload"]["workerId"].as_str().unwrap()).await;
    let brief_rpc = rpc_since(off);
    assert!(
        brief_rpc.contains("PARENT_CONVERSATION_GOAL_TOKEN_777"),
        "{brief_rpc}"
    );
    assert!(
        !brief_rpc.contains("UNCOMMITTED_DIFF_MARKER_99"),
        "{brief_rpc}"
    );

    // 3. `context.mode == "attach"` with message + file + board item!
    let off = rpc_len();
    let attach_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "isolation": "readonly",
            "notifyParent": false,
            "context": {
                "mode": "attach",
                "attachments": [
                    {"kind": "message", "label": "Draft A", "text": "ATTACHED_MSG_MARKER_111"},
                    {"kind": "file", "path": "notes.txt"},
                    {"kind": "board", "itemId": board_item_id}
                ]
            },
            "prompt": "Synthesize attachments"
        }),
    )
    .await;
    assert_eq!(attach_w["type"], "agent.worker.spawn.response");
    wait_turn_done(&mut sock, attach_w["payload"]["workerId"].as_str().unwrap()).await;
    let attach_rpc = rpc_since(off);
    assert!(
        attach_rpc.contains("ATTACHED_MSG_MARKER_111"),
        "{attach_rpc}"
    );
    assert!(
        attach_rpc.contains("ATTACHED_FILE_MARKER_42"),
        "{attach_rpc}"
    );
    assert!(attach_rpc.contains("BOARD_ITEM_MARKER_888"), "{attach_rpc}");
    assert!(
        !attach_rpc.contains("PARENT_CONVERSATION_GOAL_TOKEN_777"),
        "{attach_rpc}"
    );

    // 4. `context.mode == "diff"`: attaches uncommitted git diff!
    let off = rpc_len();
    let diff_w = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "isolation": "readonly",
            "notifyParent": false,
            "context": {"mode": "diff"},
            "prompt": "Check diff"
        }),
    )
    .await;
    assert_eq!(diff_w["type"], "agent.worker.spawn.response");
    wait_turn_done(&mut sock, diff_w["payload"]["workerId"].as_str().unwrap()).await;
    let diff_rpc = rpc_since(off);
    assert!(
        diff_rpc.contains("UNCOMMITTED_DIFF_MARKER_99"),
        "{diff_rpc}"
    );

    // 5. Security: path traversal (`../outside/secret.txt`), absolute escape, and symlink escape MUST be rejected!
    for bad_path in [
        "../outside/secret.txt".to_owned(),
        outside_dir.join("secret.txt").display().to_string(),
        "escape_link.txt".to_owned(),
    ] {
        let rejected = ask(
            &mut sock,
            json!({
                "type": "agent.worker.spawn.request",
                "parentAgentId": parent_id,
                "to": "codex",
                "isolation": "readonly",
                "notifyParent": false,
                "context": {
                    "mode": "attach",
                    "attachments": [{"kind": "file", "path": bad_path}]
                },
                "prompt": "Should be rejected"
            }),
        )
        .await;
        assert_eq!(
            rejected["type"], "rpc_error",
            "expected path traversal rejection for {bad_path}: {rejected}"
        );
    }
}

#[tokio::test]
async fn cli_parent_flag_preserves_agent_token_guardrails_and_rejects_impersonation() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install_mock_codex(dir.path(), &codex_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    // Create two independent parent conversations (`parent_a` and `parent_b`).
    let created_a = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "auto"},
                "initialPrompt": "Parent A"
            }
        }),
    )
    .await;
    let parent_a = created_a["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_a).await;

    let created_b = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "auto"},
                "initialPrompt": "Parent B"
            }
        }),
    )
    .await;
    let parent_b = created_b["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_b).await;

    // Spawn one supervised worker under `parent_a` so `cancel_agent_request` engages `collaborationStopped`.
    let w1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_a,
            "to": "codex",
            "isolation": "readonly",
            "notifyParent": false,
            "prompt": "Initial child"
        }),
    )
    .await;
    assert_eq!(w1["type"], "agent.worker.spawn.response");
    wait_turn_done(&mut sock, w1["payload"]["workerId"].as_str().unwrap()).await;

    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token_a = state_json["agents"][&parent_a]["agentToken"]
        .as_str()
        .expect("parent_a agentToken")
        .to_owned();

    // 1. CLI `aries delegate --parent <parent_b>` while authenticated as `parent_a` MUST fail (no impersonation).
    let imp_delegate = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .env("ARIES_AGENT_TOKEN", &token_a)
        .args([
            "delegate",
            "--home",
            svc.0.path().to_str().unwrap(),
            "--parent",
            &parent_b,
            "--to",
            "codex",
            "--isolation",
            "readonly",
            "Impersonation attempt",
        ])
        .output()
        .unwrap();
    assert!(
        !imp_delegate.status.success(),
        "mismatched --parent must be rejected"
    );
    let imp_stderr = String::from_utf8_lossy(&imp_delegate.stderr);
    assert!(
        imp_stderr.contains("parentAgentId does not match authenticated agent token"),
        "expected impersonation rejection, got: {imp_stderr}"
    );

    // 2. CLI `aries worker status --parent <parent_b>` and `aries board publish --agent <parent_b>`
    //    with `ARIES_AGENT_TOKEN=<token_a>` MUST also reject mismatched IDs.
    let imp_worker_list = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .env("ARIES_AGENT_TOKEN", &token_a)
        .args([
            "worker",
            "status",
            "--home",
            svc.0.path().to_str().unwrap(),
            "--parent",
            &parent_b,
        ])
        .output()
        .unwrap();
    assert!(!imp_worker_list.status.success());
    assert!(
        String::from_utf8_lossy(&imp_worker_list.stderr)
            .contains("parentAgentId does not match authenticated agent token")
    );

    let imp_board_pub = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .env("ARIES_AGENT_TOKEN", &token_a)
        .args([
            "board",
            "publish",
            "--home",
            svc.0.path().to_str().unwrap(),
            "--agent",
            &parent_b,
            "--title",
            "Spoofed",
            "Body",
        ])
        .output()
        .unwrap();
    assert!(!imp_board_pub.status.success());
    assert!(
        String::from_utf8_lossy(&imp_board_pub.stderr)
            .contains("agentId does not match authenticated agent token")
    );

    // 3. RPC handlers (`route`, `board.list`, `board.read`) MUST also reject token + mismatched ID.
    let imp_route = ask(
        &mut sock,
        json!({
            "type": "agent.orchestration.route.request",
            "token": token_a,
            "agentId": parent_b,
            "route": {"strategy": "different_family"}
        }),
    )
    .await;
    assert_eq!(imp_route["type"], "rpc_error");
    assert!(
        imp_route["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("does not match authenticated agent token"),
        "unexpected route error: {imp_route}"
    );

    let imp_board_list = ask(
        &mut sock,
        json!({
            "type": "agent.board.list.request",
            "token": token_a,
            "agentId": parent_b
        }),
    )
    .await;
    assert_eq!(imp_board_list["type"], "rpc_error");
    assert!(
        imp_board_list["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("does not match authenticated agent token"),
        "unexpected board.list error: {imp_board_list}"
    );

    let imp_board_read = ask(
        &mut sock,
        json!({
            "type": "agent.board.read.request",
            "token": token_a,
            "agentId": parent_b,
            "itemId": "item-1"
        }),
    )
    .await;
    assert_eq!(imp_board_read["type"], "rpc_error");
    assert!(
        imp_board_read["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("does not match authenticated agent token"),
        "unexpected board.read error: {imp_board_read}"
    );

    // 4. Engage `collaborationStopped` stop barrier on `parent_a`:
    //    `aries delegate --parent <parent_a>` WITH `ARIES_AGENT_TOKEN=<token_a>` MUST STILL enforce
    //    agent guardrails (never drop the token!).
    let _ = ask(
        &mut sock,
        json!({"type": "cancel_agent_request", "agentId": parent_a}),
    )
    .await;

    let blocked = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .env("ARIES_AGENT_TOKEN", &token_a)
        .args([
            "delegate",
            "--home",
            svc.0.path().to_str().unwrap(),
            "--parent",
            &parent_a,
            "--to",
            "codex",
            "--isolation",
            "readonly",
            "Must be blocked by stop barrier",
        ])
        .output()
        .unwrap();
    assert!(
        !blocked.status.success(),
        "passing --parent with ARIES_AGENT_TOKEN set must NOT bypass collaborationStopped guardrail"
    );
    let blocked_stderr = String::from_utf8_lossy(&blocked.stderr);
    assert!(
        blocked_stderr.contains("Collaboration was stopped"),
        "expected Collaboration was stopped guardrail error, got: {blocked_stderr}"
    );

    // 5. Conversely, a genuine human CLI call (NO `ARIES_AGENT_TOKEN` in env) with `--parent <parent_a>`
    //    succeeds cleanly.
    let human_ok = Command::new(env!("CARGO_BIN_EXE_aries-service"))
        .env_remove("ARIES_AGENT_TOKEN")
        .args([
            "delegate",
            "--home",
            svc.0.path().to_str().unwrap(),
            "--parent",
            &parent_a,
            "--to",
            "codex",
            "--isolation",
            "readonly",
            "--no-notify",
            "--json",
            "Human CLI delegation",
        ])
        .output()
        .unwrap();
    assert!(
        human_ok.status.success(),
        "human CLI call without ARIES_AGENT_TOKEN should succeed: {}",
        String::from_utf8_lossy(&human_ok.stderr)
    );
    let human_json: Value = serde_json::from_slice(&human_ok.stdout).unwrap();
    wait_turn_done(&mut sock, human_json["workerId"].as_str().unwrap()).await;
}

#[tokio::test]
async fn automation_orchestration_opt_out_suppresses_mcp_and_blocks_delegation() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-opt-out");
    fs::create_dir_all(&repo).unwrap();
    let claude_log = svc.0.path().join("claude-optout.log");
    let codex_log = svc.0.path().join("codex-optout.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "No-Orch Automation",
            "prompt": "Just summarize status locally.",
            "orchestration": { "allowOrchestration": false },
            "target": {
                "type": "new-agent",
                "config": {
                    "provider": "claude",
                    "cwd": repo,
                    "isolation": "directory"
                }
            }
        }),
    )
    .await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    let schedule_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        created["payload"]["schedule"]["orchestration"]["allowOrchestration"],
        json!(false)
    );

    let ran = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": schedule_id }),
    )
    .await;
    assert_eq!(ran["type"], "schedule/run-once/response", "{ran}");

    // Wait for the automation run to complete.
    let mut agent_id = String::new();
    for _ in 0..80 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": schedule_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first()) {
            if let Some(aid) = run["agentId"].as_str() {
                agent_id = aid.to_owned();
            }
            if run["status"] == "completed" {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        !agent_id.is_empty(),
        "automation should have launched an agent"
    );

    // Claude CLI args MUST NOT include the orchestration-plugin MCP/skill bundle.
    let args_log = fs::read_to_string(format!("{}.args", claude_log.display())).unwrap_or_default();
    assert!(
        !args_log.contains("orchestration-plugin"),
        "allowOrchestration=false must suppress orchestration-plugin MCP/skill injection, got args: {args_log}"
    );

    // `agentToken` was never minted into state.json because orchestration was disabled.
    let state: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    assert!(
        state["agents"][&agent_id]["agentToken"].is_null(),
        "allowOrchestration=false should not inject an orchestration agentToken"
    );
}

#[tokio::test]
async fn automation_orchestration_enforces_bounds_and_waits_for_cohort_synthesis() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-bounds");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let claude_log = svc.0.path().join("claude-bounds.log");
    let codex_log = svc.0.path().join("codex-bounds.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "Bounded Cross-Provider Automation",
            "prompt": "DELEGATE_COHORT",
            "orchestration": {
                "allowOrchestration": true,
                "maxDepth": 1,
                "maxWorkers": 2,
                "workerTimeoutSecs": 45
            },
            "target": {
                "type": "new-agent",
                "config": {
                    "provider": "claude",
                    "cwd": repo,
                    "isolation": "directory"
                }
            }
        }),
    )
    .await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    let schedule_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let ran = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": schedule_id }),
    )
    .await;
    assert_eq!(ran["type"], "schedule/run-once/response", "{ran}");

    // Wait for the full cross-provider cohort + parent synthesis to complete.
    let mut final_run = Value::Null;
    for _ in 0..200 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": schedule_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first()) {
            final_run = run.clone();
            if run["status"] == "completed" {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        final_run["status"], "completed",
        "automation run should complete after synthesis: {final_run}"
    );
    assert_eq!(
        final_run["output"], "Synthesized coalesced cohort results.",
        "automation run must wait for cohort synthesis instead of closing on turn 1"
    );
    let root_agent_id = final_run["agentId"].as_str().unwrap().to_owned();

    // Verify both workers exist and carry the automation's bounded `timeoutSecs: 45`.
    let listed = ask(
        &mut sock,
        json!({ "type": "agent.worker.list.request", "parentAgentId": root_agent_id }),
    )
    .await;
    let workers = listed["payload"]["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 2, "expected 2 delegated workers: {listed}");
    for w in workers {
        assert_eq!(w["lineage"]["timeoutSecs"], json!(45));
        assert_eq!(w["lineage"]["depth"], json!(1));
    }

    // Read tokens from state.json to verify RPC guardrails for `maxWorkers` and `maxDepth`.
    let state: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let root_token = state["agents"][&root_agent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let worker_id = workers[0]["id"].as_str().unwrap().to_owned();
    let worker_token = state["agents"][&worker_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // 3rd worker from root must be rejected by `maxWorkers: 2`.
    let over_workers = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": root_token,
            "to": "codex",
            "isolation": "readonly",
            "prompt": "Third worker should exceed maxWorkers"
        }),
    )
    .await;
    assert_eq!(over_workers["type"], "rpc_error", "{over_workers}");
    assert!(
        over_workers["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("maximum worker limit (2)"),
        "expected maxWorkers error, got: {over_workers}"
    );

    // Delegation from depth-1 child must be rejected by `maxDepth: 1`.
    let over_depth = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": worker_token,
            "to": "codex",
            "isolation": "readonly",
            "prompt": "Grandchild should exceed maxDepth"
        }),
    )
    .await;
    assert_eq!(over_depth["type"], "rpc_error", "{over_depth}");
    assert!(
        over_depth["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("Maximum delegation depth (1)"),
        "expected maxDepth error, got: {over_depth}"
    );
}

#[tokio::test]
async fn automation_cancel_and_timeout_tear_down_running_workers_without_orphans() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-teardown");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let claude_log = svc.0.path().join("claude-teardown.log");
    let codex_log = svc.0.path().join("codex-teardown.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    // Part A: Canceling an automation run while it waits on a slow worker cancels the worker
    // immediately and closes the run as `"canceled"` with zero orphaned workers.
    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "Cancelable Cohort Automation",
            "prompt": "DELEGATE_CANCEL_COHORT",
            "target": {
                "type": "new-agent",
                "config": {
                    "provider": "claude",
                    "cwd": repo,
                    "isolation": "directory"
                }
            }
        }),
    )
    .await;
    let sched_cancel = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": sched_cancel }),
    )
    .await;

    // Wait until the automation root is launched and its `slow` worker is actively running.
    let mut root_id = String::new();
    let mut slow_worker_id = String::new();
    for _ in 0..100 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": sched_cancel }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first())
            && let Some(aid) = run["agentId"].as_str()
        {
            root_id = aid.to_owned();
            let listed = ask(
                &mut sock,
                json!({ "type": "agent.worker.list.request", "parentAgentId": root_id }),
            )
            .await;
            if let Some(slow) = listed["payload"]["workers"].as_array().and_then(|arr| {
                arr.iter()
                    .find(|w| w["lineage"]["label"] == "slow" && w["status"] == "running")
            }) {
                slow_worker_id = slow["id"].as_str().unwrap().to_owned();
                // Wait for parent turn 1 to settle idle while waiting on `slow`.
                let fetched = ask(
                    &mut sock,
                    json!({ "type": "fetch_agent_request", "agentId": root_id }),
                )
                .await;
                if fetched["payload"]["agent"]["status"] == "idle" {
                    assert_eq!(
                        run["status"], "running",
                        "run must stay running while waiting on slow worker"
                    );
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!slow_worker_id.is_empty(), "slow worker should be running");

    // Cancel the automation conversation -> must tear down `slow_worker_id` and cancel the run.
    let _ = ask(
        &mut sock,
        json!({ "type": "cancel_agent_request", "agentId": root_id }),
    )
    .await;

    let slow_after = ask(
        &mut sock,
        json!({ "type": "fetch_agent_request", "agentId": slow_worker_id }),
    )
    .await;
    assert_eq!(
        slow_after["payload"]["agent"]["status"], "idle",
        "slow child worker must be canceled immediately with zero orphans: {slow_after}"
    );
    let logs_after = ask(
        &mut sock,
        json!({ "type": "schedule/logs", "scheduleId": sched_cancel }),
    )
    .await;
    assert_eq!(
        logs_after["payload"]["runs"][0]["status"], "canceled",
        "automation run should be marked canceled: {logs_after}"
    );

    // Part B: Automation run timeout (`runTimeoutSecs: 1`) tears down active child workers cleanly.
    let created_to = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "Timed Out Cohort Automation",
            "prompt": "DELEGATE_CANCEL_COHORT",
            "orchestration": { "runTimeoutSecs": 1 },
            "target": {
                "type": "new-agent",
                "config": {
                    "provider": "claude",
                    "cwd": repo,
                    "isolation": "directory"
                }
            }
        }),
    )
    .await;
    let sched_to = created_to["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": sched_to }),
    )
    .await;

    let mut timed_out_run = Value::Null;
    for _ in 0..100 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": sched_to }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first())
            && run["status"] == "failed"
        {
            timed_out_run = run.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        timed_out_run["status"], "failed",
        "automation run should fail on runTimeoutSecs: {timed_out_run}"
    );
    assert!(
        timed_out_run["error"]
            .as_str()
            .unwrap_or_default()
            .contains("timed out"),
        "expected timeout error on run: {timed_out_run}"
    );
    let to_root = timed_out_run["agentId"].as_str().unwrap();
    let to_workers = ask(
        &mut sock,
        json!({ "type": "agent.worker.list.request", "parentAgentId": to_root }),
    )
    .await;
    for w in to_workers["payload"]["workers"]
        .as_array()
        .into_iter()
        .flatten()
    {
        assert_ne!(
            w["status"], "running",
            "timed out automation must leave zero running orphan workers: {w}"
        );
    }
    let to_root_agent = ask(
        &mut sock,
        json!({ "type": "fetch_agent_request", "agentId": to_root }),
    )
    .await;
    assert_ne!(
        to_root_agent["payload"]["agent"]["collaborationStopped"], true,
        "timed-out automation root must NOT expose user-facing collaborationStopped: {to_root_agent}"
    );
    assert!(
        to_root_agent["payload"]["agent"]
            .get("subtreeStopped")
            .is_none(),
        "internal subtreeStopped must be stripped from client payloads: {to_root_agent}"
    );
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(svc.0.path().join("state.json")).unwrap())
            .unwrap();
    assert_eq!(
        persisted["agents"][to_root]["subtreeStopped"], true,
        "timed-out automation root must keep internal subtreeStopped barrier"
    );
}

#[tokio::test]
async fn automation_async_spawn_serializes_max_workers_and_aborts_cleanly_on_cancel() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-toctou");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    // Deterministic barrier inside `aries.json` `worktreeSetup` so Step 2
    // pauses strictly across `.await` while we race a second spawn or cancel the run.
    let entered = svc.0.path().join("setup.entered");
    let release = svc.0.path().join("setup.release");
    let wt_path_file = svc.0.path().join("setup.wt_path");
    let setup_cmd = format!(
        "printf '%s' \"$ARIES_WORKTREE_DIR\" > \"{}\"; touch \"{}\"; i=0; while [ ! -f \"{}\" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done",
        wt_path_file.display(),
        entered.display(),
        release.display()
    );
    fs::write(
        repo.join("aries.json"),
        json!({ "worktreeSetup": setup_cmd }).to_string(),
    )
    .unwrap();
    // Commit `aries.json` so every worker worktree sees it.
    let git_add = Command::new("git")
        .current_dir(&repo)
        .args(["add", "aries.json"])
        .output()
        .unwrap();
    assert!(git_add.status.success());
    let git_commit = Command::new("git")
        .current_dir(&repo)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "add worktree setup barrier",
        ])
        .output()
        .unwrap();
    assert!(git_commit.status.success());

    let root_release = svc.0.path().join("root.release");
    let codex_log = svc.0.path().join("codex-toctou.log");
    install_mock_codex(svc.0.path(), &codex_log);
    install(
        svc.0.path(),
        "claude",
        &format!(
            r#"#!/bin/sh
RELEASE="{release}"
say() {{ printf '%s\n' "$1"; }}
say '{{"type":"system","subtype":"init","session_id":"c-toctou"}}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{}}}}}}"
            ;;
        *'"type":"user"'*)
            if printf '%s' "$line" | grep -q "HOLD_ROOT"; then
                i=0
                while [ ! -f "$RELEASE" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done
            fi
            say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Root finished."}}]}}}}'
            say '{{"type":"result","subtype":"success","session_id":"c-toctou"}}'
            ;;
    esac
done
"#,
            release = root_release.display(),
        ),
    );
    let canonical_repo = fs::canonicalize(&repo)
        .unwrap_or_else(|_| repo.clone())
        .display()
        .to_string();
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            },
            "orchestration": {
                "trustedWorktreeSetup": {
                    canonical_repo: setup_cmd
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock1 = svc.connect().await;
    let mut sock2 = svc.connect().await;

    // Part A: Concurrent async spawns racing `maxWorkers: 1` — at most 1 succeeds.
    let created = ask(
        &mut sock1,
        json!({
            "type": "schedule/create",
            "name": "Race MaxWorkers",
            "prompt": "HOLD_ROOT",
            "orchestration": { "allowOrchestration": true, "maxWorkers": 1, "maxDepth": 2 },
            "target": {
                "type": "new-agent",
                "config": { "provider": "claude", "cwd": repo, "isolation": "directory" }
            }
        }),
    )
    .await;
    let sched_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock1,
        json!({ "type": "schedule/run-once", "scheduleId": sched_id }),
    )
    .await;

    // Wait for root agent & its token to be persisted while the run is actively running.
    let (root_id, root_token) = loop {
        let state: Value =
            serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap())
                .unwrap_or_default();
        if let Some(run) = state["runs"][&sched_id].as_array().and_then(|a| a.first())
            && run["status"] == "running"
            && let Some(aid) = run["agentId"].as_str()
            && let Some(tok) = state["agents"][aid]["agentToken"].as_str()
        {
            break (aid.to_owned(), tok.to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    // Launch Spawn A on sock1; it pauses inside Step 2 (`worktreeSetup`).
    let tok_a = root_token.clone();
    let req_a = json!({
        "type": "agent.worker.spawn.request",
        "token": tok_a,
        "to": "codex",
        "isolation": "worktree",
        "notifyParent": true,
        "label": "race-a",
        "prompt": "Edit worker1"
    });
    let spawn_a = tokio::spawn(async move {
        let res = ask(&mut sock1, req_a).await;
        (sock1, res)
    });

    // Wait until Spawn A is definitely suspended inside Step 2 `.await`.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !entered.exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for Spawn A to enter worktreeSetup"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // While Spawn A is mid-Step 2, fire Spawn B concurrently on sock2!
    let res_b = ask(
        &mut sock2,
        json!({
            "type": "agent.worker.spawn.request",
            "token": root_token,
            "to": "codex",
            "isolation": "worktree",
            "notifyParent": true,
            "label": "race-b",
            "prompt": "Edit worker2"
        }),
    )
    .await;
    assert_eq!(
        res_b["type"], "rpc_error",
        "concurrent Spawn B must be rejected by pending reservation for maxWorkers=1: {res_b}"
    );
    assert!(
        res_b["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("maximum worker limit (1)"),
        "expected maxWorkers limit error, got: {res_b}"
    );

    // Release Spawn A first so it finishes Step 2 while the automation run is still active,
    // then release root so run 1 completes cleanly.
    fs::write(&release, "go").unwrap();
    let (mut sock1, res_a) = spawn_a.await.unwrap();
    fs::write(&root_release, "go").unwrap();
    assert_eq!(
        res_a["type"], "agent.worker.spawn.response",
        "Spawn A should succeed: {res_a}"
    );
    let listed = ask(
        &mut sock1,
        json!({ "type": "agent.worker.list.request", "parentAgentId": root_id }),
    )
    .await;
    assert_eq!(
        listed["payload"]["workers"].as_array().unwrap().len(),
        1,
        "at most 1 worker may exist under maxWorkers=1: {listed}"
    );

    // Part B: Canceling an automation run mid-async-setup leaves ZERO workers and removes the worktree.
    let _ = fs::remove_file(&entered);
    let _ = fs::remove_file(&release);
    let _ = fs::remove_file(&wt_path_file);
    let _ = fs::remove_file(&root_release);

    let created_c = ask(
        &mut sock1,
        json!({
            "type": "schedule/create",
            "name": "Cancel Mid Setup",
            "prompt": "HOLD_ROOT",
            "orchestration": { "allowOrchestration": true, "maxWorkers": 2, "maxDepth": 2 },
            "target": {
                "type": "new-agent",
                "config": { "provider": "claude", "cwd": repo, "isolation": "directory" }
            }
        }),
    )
    .await;
    let sched_c = created_c["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock1,
        json!({ "type": "schedule/run-once", "scheduleId": sched_c }),
    )
    .await;

    let (root_c, token_c) = loop {
        let state: Value =
            serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap())
                .unwrap_or_default();
        if let Some(run) = state["runs"][&sched_c].as_array().and_then(|a| a.first())
            && run["status"] == "running"
            && let Some(aid) = run["agentId"].as_str()
            && let Some(tok) = state["agents"][aid]["agentToken"].as_str()
        {
            break (aid.to_owned(), tok.to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    let req_c = json!({
        "type": "agent.worker.spawn.request",
        "token": token_c,
        "to": "codex",
        "isolation": "worktree",
        "notifyParent": true,
        "label": "cancel-mid-setup",
        "prompt": "Edit worker1"
    });
    let spawn_c = tokio::spawn(async move {
        let res = ask(&mut sock1, req_c).await;
        (sock1, res)
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !entered.exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for Spawn C to enter worktreeSetup"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let created_wt_dir = fs::read_to_string(&wt_path_file).unwrap_or_default();
    assert!(
        !created_wt_dir.is_empty() && Path::new(&created_wt_dir).exists(),
        "expected worktree dir to exist during Step 2: {created_wt_dir}"
    );

    // Cancel the automation root while Spawn C is still in Step 2!
    let _ = ask(
        &mut sock2,
        json!({ "type": "cancel_agent_request", "agentId": root_c }),
    )
    .await;
    let logs_c = ask(
        &mut sock2,
        json!({ "type": "schedule/logs", "scheduleId": sched_c }),
    )
    .await;
    assert_eq!(
        logs_c["payload"]["runs"][0]["status"], "canceled",
        "{logs_c}"
    );

    // Now unblock Step 2; Step 3 must abort and roll back the newly created worktree.
    fs::write(&release, "go").unwrap();
    let (_sock1, res_c) = spawn_c.await.unwrap();
    assert_eq!(
        res_c["type"], "rpc_error",
        "spawn finishing Step 2 after automation cancel must abort: {res_c}"
    );
    let workers_c = ask(
        &mut sock2,
        json!({ "type": "agent.worker.list.request", "parentAgentId": root_c }),
    )
    .await;
    assert_eq!(
        workers_c["payload"]["workers"].as_array().unwrap().len(),
        0,
        "canceled automation must leave ZERO workers: {workers_c}"
    );
    assert!(
        !Path::new(&created_wt_dir).exists(),
        "rolled-back worktree directory must be removed cleanly: {created_wt_dir}"
    );
}

#[tokio::test]
async fn automation_nested_notifying_subtree_completes_after_grandchild_synthesis() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-nested");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    let leaf_started = svc.0.path().join("leaf.started");
    let leaf_release = svc.0.path().join("leaf.release");
    let root_turns = svc.0.path().join("root.turns");
    let mid_turns = svc.0.path().join("mid.turns");

    install(
        svc.0.path(),
        "claude",
        &format!(
            r#"#!/bin/sh
ROOT_TURNS="{root_turns}"
say() {{ printf '%s\n' "$1"; }}
say '{{"type":"system","subtype":"init","session_id":"c-nested"}}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{}}}}}}"
            ;;
        *'"type":"user"'*)
            if printf '%s' "$line" | grep -q "NESTED_AUTO_ROOT"; then
                printf 'ROOT_TURN_1\n' >> "$ROOT_TURNS"
                aries delegate --to codex --isolation worktree --label mid-worker "NESTED_MID_WORKER" >/dev/null
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Root dispatched mid-worker."}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-nested"}}'
            elif printf '%s' "$line" | grep -q "MID_SYNTH_42"; then
                printf 'ROOT_SYNTH\n' >> "$ROOT_TURNS"
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"ROOT_FINAL_SYNTH_42"}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-nested"}}'
            else
                printf 'ROOT_UNEXPECTED:%s\n' "$line" >> "$ROOT_TURNS"
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"UNEXPECTED_ROOT_WAKE"}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-nested"}}'
            fi
            ;;
    esac
done
"#,
            root_turns = root_turns.display(),
        ),
    );
    install(
        svc.0.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LEAF_STARTED="{leaf_started}"
LEAF_RELEASE="{leaf_release}"
MID_TURNS="{mid_turns}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-nested\"}}}}}}" ;;
            esac ;;
        *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-nested\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/interrupt"'*)
            say "{{\"id\":$id,\"result\":{{}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"interrupted"}}}}}}' ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                reply="Mock Title"
            elif printf '%s' "$line" | grep -q "NESTED_MID_WORKER"; then
                printf 'MID_TURN_1\n' >> "$MID_TURNS"
                aries delegate --to codex --isolation readonly --label leaf-grandchild "NESTED_LEAF_GRANDCHILD" >/dev/null
                reply="Mid dispatched leaf-grandchild."
            elif printf '%s' "$line" | grep -q "NESTED_LEAF_GRANDCHILD"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                touch "$LEAF_STARTED"
                i=0
                while [ ! -f "$LEAF_RELEASE" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"LEAF_FINDING_42"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
                continue
            elif printf '%s' "$line" | grep -q "LEAF_FINDING_42"; then
                printf 'MID_SYNTH\n' >> "$MID_TURNS"
                reply="MID_SYNTH_42"
            else
                reply="Codex fallback"
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"agentMessage\",\"id\":\"m1\",\"text\":\"$reply\"}}}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            leaf_started = leaf_started.display(),
            leaf_release = leaf_release.display(),
            mid_turns = mid_turns.display(),
        ),
    );
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "Nested Subtree Automation",
            "prompt": "NESTED_AUTO_ROOT",
            "orchestration": { "allowOrchestration": true, "maxDepth": 2, "maxWorkers": 4 },
            "target": {
                "type": "new-agent",
                "config": { "provider": "claude", "cwd": repo, "isolation": "directory" }
            }
        }),
    )
    .await;
    let sched_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": sched_id }),
    )
    .await;

    // Wait until `leaf-grandchild` is running AND BOTH `root` and `mid-worker` have finished
    // turn 1 and settled idle waiting on the nested subtree.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let leaf_id = loop {
        if leaf_started.exists() {
            let logs = ask(
                &mut sock,
                json!({ "type": "schedule/logs", "scheduleId": sched_id }),
            )
            .await;
            if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first())
                && let Some(aid) = run["agentId"].as_str()
            {
                let root_state = ask(
                    &mut sock,
                    json!({ "type": "fetch_agent_request", "agentId": aid }),
                )
                .await;
                let workers = ask(
                    &mut sock,
                    json!({ "type": "agent.worker.list.request", "parentAgentId": aid }),
                )
                .await;
                let list = workers["payload"]["workers"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                let mid = list.iter().find(|w| w["lineage"]["label"] == "mid-worker");
                if let Some(mid) = mid
                    && let Some(mid_id) = mid["id"].as_str()
                {
                    let grandchildren = ask(
                        &mut sock,
                        json!({ "type": "agent.worker.list.request", "parentAgentId": mid_id }),
                    )
                    .await;
                    let leaf = grandchildren["payload"]["workers"]
                        .as_array()
                        .and_then(|arr| {
                            arr.iter()
                                .find(|w| w["lineage"]["label"] == "leaf-grandchild")
                        });
                    if let Some(leaf) = leaf
                        && root_state["payload"]["agent"]["status"] == "idle"
                        && mid["status"] == "idle"
                        && leaf["status"] == "running"
                    {
                        assert_eq!(
                            run["status"], "running",
                            "automation run must stay open while nested grandchild is still running: {run}"
                        );
                        break leaf["id"].as_str().unwrap().to_owned();
                    }
                }
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for root & mid-worker to go idle while leaf-grandchild runs"
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    };

    // Verify `mid-worker` did NOT prematurely wake `root` with its intermediate turn!
    let turns_before = fs::read_to_string(&root_turns).unwrap_or_default();
    assert_eq!(
        turns_before.lines().collect::<Vec<_>>(),
        vec!["ROOT_TURN_1"],
        "mid-worker must defer notifying root until leaf-grandchild settles: {turns_before}"
    );
    let leaf_live = ask(
        &mut sock,
        json!({ "type": "fetch_agent_request", "agentId": leaf_id }),
    )
    .await;
    assert_eq!(
        leaf_live["payload"]["agent"]["status"], "running",
        "leaf-grandchild must NOT be killed prematurely: {leaf_live}"
    );

    // Release leaf-grandchild -> cascades leaf -> mid synthesis -> root synthesis -> run completed!
    fs::write(&leaf_release, "go").unwrap();
    let mut final_run = Value::Null;
    for _ in 0..150 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": sched_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first()) {
            final_run = run.clone();
            if run["status"] == "completed" {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        final_run["status"], "completed",
        "nested automation should complete cleanly after synthesis: {final_run}"
    );
    assert_eq!(
        final_run["output"], "ROOT_FINAL_SYNTH_42",
        "final automation output should be root's synthesized reply: {final_run}"
    );
    assert_eq!(
        fs::read_to_string(&mid_turns)
            .unwrap_or_default()
            .lines()
            .collect::<Vec<_>>(),
        vec!["MID_TURN_1", "MID_SYNTH"]
    );
    assert_eq!(
        fs::read_to_string(&root_turns)
            .unwrap_or_default()
            .lines()
            .collect::<Vec<_>>(),
        vec!["ROOT_TURN_1", "ROOT_SYNTH"]
    );
}

#[tokio::test]
async fn plugin_automation_preserves_orchestration_opt_out_end_to_end() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("plugin-auto");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    // Install a plugin with an automation manifest explicitly disabling orchestration.
    let plugin_dir = svc.0.path().join("plugins/safe-plug");
    fs::create_dir_all(plugin_dir.join(".aries-plugin")).unwrap();
    fs::create_dir_all(plugin_dir.join("automations/quiet")).unwrap();
    fs::write(
        plugin_dir.join(".aries-plugin/plugin.json"),
        r#"{"id":"safe-plug","name":"Safe Plugin"}"#,
    )
    .unwrap();
    fs::write(
        plugin_dir.join("automations/quiet/automation.json"),
        json!({
            "name": "Quiet Plugin Automation",
            "prompt": "Run safely without orchestration.",
            "orchestration": { "allowOrchestration": false }
        })
        .to_string(),
    )
    .unwrap();

    let claude_log = svc.0.path().join("claude-plug.log");
    install_mock_claude(svc.0.path(), &claude_log);
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    // Create schedule referencing the plugin template WITHOUT passing `orchestration` explicitly.
    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "plugin": "safe-plug",
            "template": "quiet",
            "target": {
                "type": "new-agent",
                "config": { "provider": "claude", "cwd": repo, "isolation": "directory" }
            }
        }),
    )
    .await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    assert_eq!(
        created["payload"]["schedule"]["orchestration"]["allowOrchestration"],
        json!(false),
        "plugin manifest orchestration opt-out must survive plugin loader into schedule/create: {created}"
    );
    let schedule_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": schedule_id }),
    )
    .await;

    let mut agent_id = String::new();
    for _ in 0..80 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": schedule_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first()) {
            if let Some(aid) = run["agentId"].as_str() {
                agent_id = aid.to_owned();
            }
            if run["status"] == "completed" {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert!(!agent_id.is_empty());

    let args_log = fs::read_to_string(format!("{}.args", claude_log.display())).unwrap_or_default();
    assert!(
        !args_log.contains("orchestration-plugin"),
        "plugin allowOrchestration=false must suppress orchestration-plugin injection: {args_log}"
    );
    let state: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    assert!(
        state["agents"][&agent_id]["agentToken"].is_null(),
        "plugin allowOrchestration=false must not mint an agentToken"
    );
}

#[tokio::test]
async fn automation_circuit_breaker_stops_active_root_and_preserves_terminal_failed_status() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-breaker");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    let root_release = svc.0.path().join("breaker-root.release");
    install(
        svc.0.path(),
        "claude",
        &format!(
            r#"#!/bin/sh
RELEASE="{release}"
say() {{ printf '%s\n' "$1"; }}
say '{{"type":"system","subtype":"init","session_id":"c-breaker"}}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{}}}}}}"
            ;;
        *'"type":"user"'*)
            if printf '%s' "$line" | grep -q "HOLD_ACTIVE_ROOT"; then
                i=0
                while [ ! -f "$RELEASE" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Late root completion"}}]}} }}'
                say '{{"type":"result","subtype":"success","session_id":"c-breaker"}}'
            else
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Human follow-up done"}}]}} }}'
                say '{{"type":"result","subtype":"success","session_id":"c-breaker"}}'
            fi
            ;;
    esac
done
"#,
            release = root_release.display(),
        ),
    );
    install(
        svc.0.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"codex-fail\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"t1"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"t1","status":"failed","error":{"message":"simulated fatal failure","codexErrorInfo":"badRequest"}}}}' ;;
    esac
done
"#,
    );
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "Breaker Automation",
            "prompt": "HOLD_ACTIVE_ROOT",
            "orchestration": { "allowOrchestration": true, "maxWorkers": 5, "maxDepth": 2 },
            "target": {
                "type": "new-agent",
                "config": { "provider": "claude", "cwd": repo, "isolation": "directory" }
            }
        }),
    )
    .await;
    let sched_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = ask(
        &mut sock,
        json!({ "type": "schedule/run-once", "scheduleId": sched_id }),
    )
    .await;

    // Wait until root is actively `running` with an agent token.
    let (root_id, root_token) = loop {
        let state: Value =
            serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap())
                .unwrap_or_default();
        if let Some(run) = state["runs"][&sched_id].as_array().and_then(|a| a.first())
            && run["status"] == "running"
            && let Some(aid) = run["agentId"].as_str()
            && state["agents"][aid]["status"] == "running"
            && let Some(tok) = state["agents"][aid]["agentToken"].as_str()
        {
            break (aid.to_owned(), tok.to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    // Spawn 3 failing notifying workers while the automation root is actively running.
    for i in 1..=3 {
        let spawned = ask(
            &mut sock,
            json!({
                "type": "agent.worker.spawn.request",
                "token": root_token,
                "to": "codex",
                "isolation": "readonly",
                "notifyParent": true,
                "label": format!("fail-{i}"),
                "prompt": "FAIL_NOW"
            }),
        )
        .await;
        assert_eq!(spawned["type"], "agent.worker.spawn.response", "{spawned}");
    }

    // Wait for circuit breaker to stop the active root and fail the run.
    let mut failed_run = Value::Null;
    for _ in 0..100 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": sched_id }),
        )
        .await;
        let root_now = ask(
            &mut sock,
            json!({ "type": "fetch_agent_request", "agentId": root_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"].as_array().and_then(|a| a.first())
            && run["status"] == "failed"
            && root_now["payload"]["agent"]["status"] == "error"
        {
            failed_run = run.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert_eq!(
        failed_run["status"], "failed",
        "circuit breaker must transition automation run to failed: {failed_run}"
    );
    assert!(
        failed_run["error"]
            .as_str()
            .unwrap_or_default()
            .contains("circuit breaker"),
        "expected circuit breaker error: {failed_run}"
    );
    let root_after = ask(
        &mut sock,
        json!({ "type": "fetch_agent_request", "agentId": root_id }),
    )
    .await;
    assert_eq!(
        root_after["payload"]["agent"]["status"], "error",
        "circuit breaker must stop active automation root immediately: {root_after}"
    );

    // Even if the user later sends a follow-up turn that completes cleanly, `Host::finished`
    // MUST NOT overwrite the terminal `"failed"` run status with `"completed"`.
    fs::write(&root_release, "go").unwrap();
    let follow = ask(
        &mut sock,
        json!({
            "type": "send_agent_message_request",
            "agentId": root_id,
            "text": "Post-mortem check"
        }),
    )
    .await;
    assert_eq!(follow["type"], "send_agent_message_response", "{follow}");
    wait_turn_done(&mut sock, &root_id).await;

    let logs_after = ask(
        &mut sock,
        json!({ "type": "schedule/logs", "scheduleId": sched_id }),
    )
    .await;
    assert_eq!(
        logs_after["payload"]["runs"][0]["status"], "failed",
        "terminal failed run status must NEVER be overwritten to completed: {logs_after}"
    );
    assert!(
        logs_after["payload"]["runs"][0]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("circuit breaker"),
        "terminal run error must be preserved: {logs_after}"
    );
}

#[tokio::test]
async fn threaded_automation_followup_run_gets_fresh_max_workers_quota() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = svc.0.path().join("auto-threaded");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    let codex_log = svc.0.path().join("codex-thread.log");
    install_mock_codex(svc.0.path(), &codex_log);
    install(
        svc.0.path(),
        "claude",
        r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
say '{"type":"system","subtype":"init","session_id":"c-thread"}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{}}}"
            ;;
        *'"type":"user"'*)
            if printf '%s' "$line" | grep -q "THREAD_STEP_1"; then
                aries delegate --to codex --isolation readonly --label step1-worker "Step 1 check" >/dev/null
                say '{"type":"assistant","message":{"content":[{"type":"text","text":"Dispatched step 1 worker."}]}}'
                say '{"type":"result","subtype":"success","session_id":"c-thread"}'
            elif printf '%s' "$line" | grep -q "THREAD_STEP_2"; then
                aries delegate --to codex --isolation readonly --label step2-worker "Step 2 check" >/dev/null
                say '{"type":"assistant","message":{"content":[{"type":"text","text":"Dispatched step 2 worker."}]}}'
                say '{"type":"result","subtype":"success","session_id":"c-thread"}'
            elif printf '%s' "$line" | grep -q "Aries Worker Results"; then
                say '{"type":"assistant","message":{"content":[{"type":"text","text":"Synthesized thread step."}]}}'
                say '{"type":"result","subtype":"success","session_id":"c-thread"}'
            else
                say '{"type":"assistant","message":{"content":[{"type":"text","text":"Fallback reply."}]}}'
                say '{"type":"result","subtype":"success","session_id":"c-thread"}'
            fi
            ;;
    esac
done
"#,
    );
    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": { "enabled": true, "command": svc.0.path().join("claude") },
                "codex": { "enabled": true, "command": svc.0.path().join("codex") }
            }
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "schedule/create",
            "name": "Threaded Quota Automation",
            "prompt": "THREAD_STEP_{{step}}",
            "orchestration": { "allowOrchestration": true, "maxWorkers": 1, "maxDepth": 1 },
            "target": {
                "type": "new-agent",
                "config": { "provider": "claude", "cwd": repo, "isolation": "directory" }
            }
        }),
    )
    .await;
    let sched_id = created["payload"]["schedule"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Run 1 on thread `pr-42`: spawns 1 worker, exhausting `maxWorkers: 1` for run 1.
    let trig1 = ask(
        &mut sock,
        json!({
            "type": "automation/trigger",
            "automation": sched_id,
            "event": { "id": "ev-1", "thread": "pr-42", "vars": { "step": "1" } }
        }),
    )
    .await;
    assert_eq!(trig1["type"], "automation/trigger/response", "{trig1}");
    let run1_id = trig1["payload"]["runId"].as_str().unwrap().to_owned();

    let mut root_id = String::new();
    for _ in 0..150 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": sched_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"]
            .as_array()
            .and_then(|arr| arr.iter().find(|r| r["id"] == run1_id))
            && run["status"] == "completed"
        {
            root_id = run["agentId"].as_str().unwrap().to_owned();
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert!(!root_id.is_empty(), "run 1 should complete");

    let state: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let root_token = state["agents"][&root_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Spawning a 2nd worker under run 1 must still be rejected by `maxWorkers: 1`.
    let over_run1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": root_token,
            "to": "codex",
            "isolation": "readonly",
            "prompt": "Over run 1 quota"
        }),
    )
    .await;
    assert_eq!(over_run1["type"], "rpc_error", "{over_run1}");
    assert!(
        over_run1["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("maximum worker limit (1)"),
        "{over_run1}"
    );

    // Run 2 on the SAME thread `pr-42`: reuses `root_id` with a fresh `aries.run-id`
    // and gets a fresh `maxWorkers: 1` budget!
    let trig2 = ask(
        &mut sock,
        json!({
            "type": "automation/trigger",
            "automation": sched_id,
            "event": { "id": "ev-2", "thread": "pr-42", "vars": { "step": "2" } }
        }),
    )
    .await;
    assert_eq!(trig2["type"], "automation/trigger/response", "{trig2}");
    let run2_id = trig2["payload"]["runId"].as_str().unwrap().to_owned();
    assert_ne!(run1_id, run2_id);

    let mut run2_final = Value::Null;
    for _ in 0..150 {
        let logs = ask(
            &mut sock,
            json!({ "type": "schedule/logs", "scheduleId": sched_id }),
        )
        .await;
        if let Some(run) = logs["payload"]["runs"]
            .as_array()
            .and_then(|arr| arr.iter().find(|r| r["id"] == run2_id))
            && run["status"] == "completed"
        {
            run2_final = run.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert_eq!(
        run2_final["status"], "completed",
        "threaded follow-up run 2 should complete cleanly: {run2_final}"
    );
    assert_eq!(
        run2_final["agentId"],
        json!(root_id),
        "follow-up run must reuse the same threaded root conversation"
    );
    assert_eq!(
        run2_final["output"], "Synthesized thread step.",
        "run 2 should have delegated and synthesized its fresh worker: {run2_final}"
    );

    let workers = ask(
        &mut sock,
        json!({ "type": "agent.worker.list.request", "parentAgentId": root_id }),
    )
    .await;
    let list = workers["payload"]["workers"].as_array().unwrap();
    assert_eq!(
        list.len(),
        2,
        "expected 1 worker from run 1 + 1 worker from run 2: {workers}"
    );
    assert!(
        list.iter().any(|w| w["lineage"]["label"] == "step1-worker"
            && w["lineage"]["automationRunId"] == run1_id),
        "run 1 worker should carry run1 automationRunId: {workers}"
    );
    assert!(
        list.iter().any(|w| w["lineage"]["label"] == "step2-worker"
            && w["lineage"]["automationRunId"] == run2_id),
        "run 2 worker should carry run2 automationRunId: {workers}"
    );

    // Run 2's fresh `maxWorkers: 1` budget is now exhausted too.
    let over_run2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": root_token,
            "to": "codex",
            "isolation": "readonly",
            "prompt": "Over run 2 quota"
        }),
    )
    .await;
    assert_eq!(over_run2["type"], "rpc_error", "{over_run2}");
    assert!(
        over_run2["payload"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("maximum worker limit (1)"),
        "{over_run2}"
    );
}

#[tokio::test]
async fn board_update_delete_clear_and_verdict_dedup() {
    let dir = tempfile::tempdir().unwrap();
    let workspace_dir = dir.path().join("notes-workspace");
    fs::create_dir_all(&workspace_dir).unwrap();
    fs::write(workspace_dir.join("icon.bin"), b"\x00\x01\x02\xffbinary").unwrap();

    let claude_log = dir.path().join("claude.log");
    install_mock_claude(dir.path(), &claude_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created1 = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": workspace_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Board edit & delete test"
            }
        }),
    )
    .await;
    let root_id = created1["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &root_id).await;

    // Second independent root conversation to verify cross-tree token isolation.
    let created2 = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": workspace_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Other root"
            }
        }),
    )
    .await;
    let other_root_id = created2["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &other_root_id).await;
    let state_json: Value =
        serde_json::from_str(&fs::read_to_string(svc.0.path().join("state.json")).unwrap())
            .unwrap();
    let root_token = state_json["agents"][&root_id]["agentToken"]
        .as_str()
        .expect("root agentToken")
        .to_owned();
    let other_token = state_json["agents"][&other_root_id]["agentToken"]
        .as_str()
        .expect("other_root agentToken")
        .to_owned();

    // 1. Verdict deduplication: publishing the same (author, verdict, title) twice replaces in place.
    let v1 = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "m1-review",
            "kind": "verdict",
            "content": "Initial draft finding (off-track)"
        }),
    )
    .await;
    assert_eq!(v1["type"], "agent.board.publish.response");
    let v1_id = v1["payload"]["item"]["id"].as_str().unwrap().to_owned();
    let v1_rev = v1["payload"]["item"]["createdAt"]
        .as_str()
        .unwrap()
        .to_owned();

    let v2 = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "m1-review",
            "kind": "verdict",
            "content": "Updated verdict after fix"
        }),
    )
    .await;
    assert_eq!(v2["type"], "agent.board.publish.response");
    assert_eq!(
        v2["payload"]["item"]["id"].as_str().unwrap(),
        v1_id,
        "repeated verdict with same author + title should deduplicate in place"
    );
    assert_eq!(v2["payload"]["board"]["items"].as_array().unwrap().len(), 1);
    let v2_rev = v2["payload"]["item"]["updatedAt"]
        .as_str()
        .unwrap()
        .to_owned();
    let read_v2 = ask(
        &mut sock,
        json!({"type": "agent.board.read.request", "boardId": root_id, "itemId": v1_id}),
    )
    .await;
    assert_eq!(read_v2["payload"]["content"], "Updated verdict after fix");

    // 1b. Optimistic concurrency: stale expectedUpdatedAt must fail without overwriting v2.
    let stale_upd = ask(
        &mut sock,
        json!({
            "type": "agent.board.update.request",
            "boardId": root_id,
            "itemId": v1_id,
            "expectedUpdatedAt": if v1_rev == v2_rev { "1999-01-01T00:00:00Z" } else { v1_rev.as_str() },
            "content": "Stale overwrite attempt"
        }),
    )
    .await;
    assert_eq!(stale_upd["type"], "rpc_error", "{stale_upd}");
    let after_stale = ask(
        &mut sock,
        json!({"type": "agent.board.read.request", "boardId": root_id, "itemId": v1_id}),
    )
    .await;
    assert_eq!(
        after_stale["payload"]["content"],
        "Updated verdict after fix"
    );

    // 2. Edit an off-track board item inline via `agent.board.update.request` with matching revision.
    let updated = ask(
        &mut sock,
        json!({
            "type": "agent.board.update.request",
            "boardId": root_id,
            "itemId": v1_id,
            "expectedUpdatedAt": v2_rev,
            "title": "m1-review (corrected)",
            "content": "Human corrected constraint: preserve backward compatibility."
        }),
    )
    .await;
    assert_eq!(updated["type"], "agent.board.update.response", "{updated}");
    assert_eq!(updated["payload"]["item"]["title"], "m1-review (corrected)");
    assert!(
        updated["payload"]["item"]["summary"]
            .as_str()
            .unwrap()
            .contains("Human corrected constraint")
    );
    assert!(updated["payload"]["item"]["updatedAt"].is_string());
    assert!(updated["payload"]["item"]["contentDigest"].is_string());
    let read_updated = ask(
        &mut sock,
        json!({"type": "agent.board.read.request", "boardId": root_id, "itemId": v1_id}),
    )
    .await;
    assert_eq!(
        read_updated["payload"]["content"],
        "Human corrected constraint: preserve backward compatibility."
    );

    // 3. Binary items must refuse inline text editing.
    let bin_pub = ask(
        &mut sock,
        json!({
            "type": "agent.board.publish.request",
            "agentId": root_id,
            "title": "Binary Asset",
            "kind": "file",
            "sourcePath": "icon.bin"
        }),
    )
    .await;
    assert_eq!(bin_pub["type"], "agent.board.publish.response");
    let bin_id = bin_pub["payload"]["item"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bin_path = bin_pub["payload"]["absolutePath"]
        .as_str()
        .unwrap()
        .to_owned();
    let bin_edit = ask(
        &mut sock,
        json!({
            "type": "agent.board.update.request",
            "boardId": root_id,
            "itemId": bin_id,
            "content": "corrupt binary"
        }),
    )
    .await;
    assert_eq!(bin_edit["type"], "rpc_error", "{bin_edit}");
    assert!(
        bin_edit["payload"]["error"]
            .as_str()
            .unwrap()
            .contains("Binary"),
        "{bin_edit}"
    );

    // 4. Cross-tree token cannot update or delete another conversation's board item.
    let cross_upd = ask(
        &mut sock,
        json!({
            "type": "agent.board.update.request",
            "token": other_token,
            "boardId": root_id,
            "itemId": v1_id,
            "content": "tampered"
        }),
    )
    .await;
    assert_eq!(cross_upd["type"], "rpc_error", "{cross_upd}");
    let cross_del = ask(
        &mut sock,
        json!({
            "type": "agent.board.delete.request",
            "token": other_token,
            "boardId": root_id,
            "itemId": v1_id
        }),
    )
    .await;
    assert_eq!(cross_del["type"], "rpc_error", "{cross_del}");

    // 5. Reject ambiguous delete (both itemId and clearAll) at BOTH RPC and MCP boundaries!
    let bad_del = ask(
        &mut sock,
        json!({
            "type": "agent.board.delete.request",
            "boardId": root_id,
            "itemId": v1_id,
            "clearAll": true
        }),
    )
    .await;
    assert_eq!(bad_del["type"], "rpc_error", "{bad_del}");

    // MCP `board` (op=delete) and `board_delete` alias must BOTH preserve itemId + clearAll so the service rejects them.
    {
        let mut child = Command::new(env!("CARGO_BIN_EXE_aries-service"))
            .args(["mcp-orch", "--home"])
            .arg(svc.0.path())
            .env("ARIES_AGENT_TOKEN", &root_token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        {
            let stdin = child.stdin.as_mut().unwrap();
            writeln!(
                stdin,
                "{}",
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"orch_board","arguments":{"op":"delete","itemId":v1_id,"clearAll":true}}})
            )
            .unwrap();
            writeln!(
                stdin,
                "{}",
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"orch_board","arguments":{"itemId":v1_id}}})
            )
            .unwrap();
        }
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let lines: Vec<Value> = String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["result"]["isError"], true, "{}", lines[0]);
        assert_eq!(lines[1]["result"]["isError"], true, "{}", lines[1]);
    }
    let after_bad_mcp = ask(
        &mut sock,
        json!({"type": "agent.board.list.request", "boardId": root_id}),
    )
    .await;
    assert_eq!(
        after_bad_mcp["payload"]["board"]["items"]
            .as_array()
            .unwrap()
            .len(),
        2,
        "conflicting MCP delete must leave all items intact"
    );

    // 5b. Symlink between two board items inside `shared/`: deleting the symlinked note must unlink
    // ONLY the symlink itself and preserve the target note's backing file!
    #[cfg(unix)]
    {
        let note_a = ask(
            &mut sock,
            json!({
                "type": "agent.board.publish.request",
                "agentId": root_id,
                "title": "Note A",
                "kind": "note",
                "content": "Content A"
            }),
        )
        .await;
        let note_b = ask(
            &mut sock,
            json!({
                "type": "agent.board.publish.request",
                "agentId": root_id,
                "title": "Note B",
                "kind": "note",
                "content": "Content B"
            }),
        )
        .await;
        let note_a_id = note_a["payload"]["item"]["id"].as_str().unwrap().to_owned();
        let note_a_path =
            std::path::PathBuf::from(note_a["payload"]["absolutePath"].as_str().unwrap());
        let note_b_id = note_b["payload"]["item"]["id"].as_str().unwrap().to_owned();
        let note_b_path =
            std::path::PathBuf::from(note_b["payload"]["absolutePath"].as_str().unwrap());
        fs::remove_file(&note_a_path).unwrap();
        std::os::unix::fs::symlink(&note_b_path, &note_a_path).unwrap();

        let del_a = ask(
            &mut sock,
            json!({
                "type": "agent.board.delete.request",
                "boardId": root_id,
                "itemId": note_a_id
            }),
        )
        .await;
        assert_eq!(del_a["type"], "agent.board.delete.response", "{del_a}");
        assert!(
            fs::symlink_metadata(&note_a_path).is_err(),
            "symlink entry itself should be unlinked"
        );
        assert_eq!(
            fs::read_to_string(&note_b_path).unwrap(),
            "Content B",
            "target note file must survive unlinking a symlinked sibling"
        );
        let _ = ask(
            &mut sock,
            json!({
                "type": "agent.board.delete.request",
                "boardId": root_id,
                "itemId": note_b_id
            }),
        )
        .await;
    }

    let v1_path = updated["payload"]["absolutePath"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(Path::new(&v1_path).is_file());
    let del_one = ask(
        &mut sock,
        json!({
            "type": "agent.board.delete.request",
            "boardId": root_id,
            "itemId": v1_id
        }),
    )
    .await;
    assert_eq!(del_one["type"], "agent.board.delete.response", "{del_one}");
    assert_eq!(del_one["payload"]["deletedCount"], 1);
    assert!(
        !Path::new(&v1_path).exists(),
        "backing file must be deleted from disk"
    );
    assert_eq!(
        del_one["payload"]["board"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // 6. Symlinked `shared/` board directory must be rejected on update and delete before touching target files.
    #[cfg(unix)]
    {
        let real_shared = svc.0.path().join("boards").join(&root_id).join("shared");
        let backup_shared = svc
            .0
            .path()
            .join("boards")
            .join(&root_id)
            .join("shared-backup");
        let external_dir = svc.0.path().join("outside-target");
        fs::create_dir_all(&external_dir).unwrap();
        let bin_name = Path::new(&bin_path).file_name().unwrap().to_owned();
        fs::write(external_dir.join(&bin_name), "external-secret").unwrap();
        fs::rename(&real_shared, &backup_shared).unwrap();
        std::os::unix::fs::symlink(&external_dir, &real_shared).unwrap();

        let sym_upd = ask(
            &mut sock,
            json!({
                "type": "agent.board.update.request",
                "boardId": root_id,
                "itemId": bin_id,
                "content": "escape"
            }),
        )
        .await;
        assert_eq!(sym_upd["type"], "rpc_error", "{sym_upd}");
        let sym_del = ask(
            &mut sock,
            json!({
                "type": "agent.board.delete.request",
                "boardId": root_id,
                "itemId": bin_id
            }),
        )
        .await;
        assert_eq!(sym_del["type"], "rpc_error", "{sym_del}");
        assert_eq!(
            fs::read_to_string(external_dir.join(&bin_name)).unwrap(),
            "external-secret",
            "external file must never be touched through a symlinked shared directory"
        );

        fs::remove_file(&real_shared).unwrap();
        fs::rename(&backup_shared, &real_shared).unwrap();
    }

    // 7. Clear all removes remaining items and their backing files cleanly.
    assert!(Path::new(&bin_path).is_file());
    let cleared = ask(
        &mut sock,
        json!({
            "type": "agent.board.delete.request",
            "boardId": root_id,
            "clearAll": true
        }),
    )
    .await;
    assert_eq!(cleared["type"], "agent.board.delete.response", "{cleared}");
    assert_eq!(cleared["payload"]["deletedCount"], 1);
    assert!(
        !Path::new(&bin_path).exists(),
        "remaining backing file must be deleted on clearAll"
    );
    assert_eq!(cleared["payload"]["board"]["items"], json!([]));
}

#[tokio::test]
async fn agent_delegated_timeout_cannot_override_user_config_and_active_worker_refreshes_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    // User explicitly configured 60-minute worker timeout in Settings.
    fs::write(
        dir.path().join("config.json"),
        serde_json::to_string(&json!({
            "orchestration": {
                "workerTimeoutSecs": 3600
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let claude_log = dir.path().join("claude.log");
    let slow_init_flag = dir.path().join("slow_init_flag");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
SLOW_INIT="{slow_init}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            if [ -f "$SLOW_INIT" ]; then sleep 1.4; fi
            say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-to\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            if printf '%s' "$line" | grep -q "SILENT_3S"; then
                sleep 3
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"Silent 3s finished"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "ACTIVE_4S"; then
                for i in 1 2 3 4 5 6 7 8 9; do
                    sleep 0.45
                    say "{{\"method\":\"item/started\",\"params\":{{\"item\":{{\"type\":\"commandExecution\",\"id\":\"c$i\",\"command\":\"step $i\",\"cwd\":\"/tmp\",\"status\":\"inProgress\"}}}}}}"
                    say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"commandExecution\",\"id\":\"c$i\",\"command\":\"step $i\",\"cwd\":\"/tmp\",\"status\":\"completed\"}}}}}}"
                done
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m2","text":"Active 4s finished"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "STREAMING_CMD"; then
                say '{{"method":"item/started","params":{{"item":{{"type":"commandExecution","id":"long1","command":"run e2e","cwd":"/tmp","status":"inProgress"}}}}}}'
                for i in 1 2 3 4 5 6 7 8 9; do
                    sleep 0.45
                    say "{{\"method\":\"item/commandExecution/outputDelta\",\"params\":{{\"itemId\":\"long1\",\"delta\":\"line $i\\n\"}}}}"
                done
                say '{{"method":"item/completed","params":{{"item":{{"type":"commandExecution","id":"long1","command":"run e2e","cwd":"/tmp","status":"completed"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m3","text":"Streaming command finished"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "STREAMING_SUBAGENT"; then
                say '{{"method":"item/started","params":{{"item":{{"type":"collabAgentToolCall","id":"subcall1","prompt":"Inspect child","receiverThreadIds":["codex-child-1"],"status":"inProgress"}}}}}}'
                for i in 1 2 3 4 5 6 7 8 9; do
                    sleep 0.45
                    say "{{\"method\":\"item/agentMessage/delta\",\"params\":{{\"threadId\":\"codex-child-1\",\"itemId\":\"cm1\",\"delta\":\"chunk $i \"}}}}"
                done
                say '{{"method":"item/completed","params":{{"item":{{"type":"collabAgentToolCall","id":"subcall1","prompt":"Inspect child","receiverThreadIds":["codex-child-1"],"status":"completed"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m4","text":"Streaming subagent finished"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "STREAMING_MCP"; then
                say '{{"method":"item/started","params":{{"item":{{"type":"mcpToolCall","id":"mcp1","server":"docs","tool":"search","status":"inProgress"}}}}}}'
                for i in 1 2 3 4 5 6 7 8 9; do
                    sleep 0.45
                    say "{{\"method\":\"item/mcpToolCall/progress\",\"params\":{{\"itemId\":\"mcp1\",\"message\":\"scanning batch $i\"}}}}"
                done
                say '{{"method":"item/completed","params":{{"item":{{"type":"mcpToolCall","id":"mcp1","server":"docs","tool":"search","status":"completed"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m5","text":"Streaming MCP finished"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "DELAYED_HANDSHAKE"; then
                sleep 1.2
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m6","text":"Delayed handshake finished"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "STALL_AFTER_STEP"; then
                sleep 0.5
                say '{{"method":"item/started","params":{{"item":{{"type":"commandExecution","id":"cs1","command":"step 1","cwd":"/tmp","status":"inProgress"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"commandExecution","id":"cs1","command":"step 1","cwd":"/tmp","status":"completed"}}}}}}'
                # Now stall silently forever until inactivity timeout fires.
                continue
            else
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m0","text":"Quick done"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            fi ;;
    esac
done
"#,
            slow_init = slow_init_flag.display(),
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Test timeout config and activity refresh"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    let state: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let parent_token = state["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // 1. Agent-authenticated delegation passing `timeoutSecs: 1` MUST NOT override user's 3600s config.
    let agent_spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": parent_token,
            "to": "codex",
            "role": "worker",
            "isolation": "readonly",
            "notifyParent": false,
            "label": "respect-user-config",
            "timeoutSecs": 1,
            "prompt": "SILENT_3S"
        }),
    )
    .await;
    let agent_worker_id = agent_spawned["payload"]["workerId"]
        .as_str()
        .expect("workerId")
        .to_owned();
    assert!(
        agent_spawned["payload"]["agent"]
            .pointer("/lineage/timeoutSecs")
            .is_none_or(Value::is_null),
        "agent-delegated worker must not persist LLM-supplied timeoutSecs: {agent_spawned}"
    );
    wait_turn_done(&mut sock, &agent_worker_id).await;
    let agent_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": agent_worker_id}),
    )
    .await;
    assert_eq!(
        agent_after["payload"]["agent"]["status"], "idle",
        "worker obeying 3600s user config must complete 3s silent run cleanly: {agent_after}"
    );
    assert_eq!(
        agent_after["payload"]["agent"]["lineage"]["outcome"],
        "completed"
    );

    // 2. Active workers (multi-step tools, single streaming command, streaming native subagent,
    //    MCP tool progress, and slow handshake followed by live turn) must all refresh inactivity
    //    timeout and complete cleanly well past `timeoutSecs: 2`.
    for (label, prompt, slow_init) in [
        ("active-worker", "ACTIVE_4S", false),
        ("streaming-cmd-worker", "STREAMING_CMD", false),
        ("streaming-subagent-worker", "STREAMING_SUBAGENT", false),
        ("streaming-mcp-worker", "STREAMING_MCP", false),
        ("delayed-handshake-worker", "DELAYED_HANDSHAKE", true),
    ] {
        if slow_init {
            fs::write(&slow_init_flag, "1").unwrap();
        } else {
            let _ = fs::remove_file(&slow_init_flag);
        }
        let active_spawned = ask(
            &mut sock,
            json!({
                "type": "agent.worker.spawn.request",
                "parentAgentId": parent_id,
                "to": "codex",
                "role": "worker",
                "isolation": "readonly",
                "notifyParent": false,
                "label": label,
                "timeoutSecs": 2,
                "prompt": prompt
            }),
        )
        .await;
        let active_worker_id = active_spawned["payload"]["workerId"]
            .as_str()
            .expect("workerId")
            .to_owned();
        wait_turn_done(&mut sock, &active_worker_id).await;
        let active_after = ask(
            &mut sock,
            json!({"type": "fetch_agent_request", "agentId": active_worker_id}),
        )
        .await;
        assert_eq!(
            active_after["payload"]["agent"]["status"], "idle",
            "{label} must refresh inactivity timeout and finish cleanly: {active_after}"
        );
        assert_eq!(
            active_after["payload"]["agent"]["lineage"]["outcome"],
            "completed"
        );
    }
    let _ = fs::remove_file(&slow_init_flag);

    // 3. Worker that emits one step and then genuinely stalls MUST time out after inactivity.
    let stalled_spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "isolation": "readonly",
            "notifyParent": true,
            "label": "stalled-after-step",
            "timeoutSecs": 2,
            "prompt": "STALL_AFTER_STEP"
        }),
    )
    .await;
    let stalled_worker_id = stalled_spawned["payload"]["workerId"]
        .as_str()
        .expect("workerId")
        .to_owned();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("Worker timed out after 2s of inactivity") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "stalled worker should time out after inactivity; claude log: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let stalled_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": stalled_worker_id}),
    )
    .await;
    assert_eq!(stalled_after["payload"]["agent"]["status"], "error");
}

async fn timed_out_cohort() -> (Service, Socket, String) {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"codex-cb\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"t1"}}}'
            continue ;;
    esac
done
"#,
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Test single circuit breaker notification"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    for idx in 1..=4 {
        let spawned = ask(
            &mut sock,
            json!({
                "type": "agent.worker.spawn.request",
                "parentAgentId": parent_id,
                "to": "codex",
                "role": "worker",
                "isolation": "readonly",
                "wakeGroupId": "g-cb",
                "notifyParent": true,
                "label": format!("cb-worker-{idx}"),
                "timeoutSecs": 1,
                "prompt": "STALL"
            }),
        )
        .await;
        assert!(spawned["payload"]["workerId"].is_string(), "{spawned}");
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        let fetched = ask(
            &mut sock,
            json!({"type": "fetch_agent_request", "agentId": parent_id}),
        )
        .await;
        if fetched["payload"]["agent"]["consecutiveWorkerFailures"]
            .as_u64()
            .unwrap_or(0)
            >= 4
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for all 4 workers to fail: {fetched}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let timeline_path = svc
        .0
        .path()
        .join("timelines")
        .join(format!("{parent_id}.jsonl"));
    let timeline = fs::read_to_string(&timeline_path).unwrap_or_default();
    let breaker_notices = timeline
        .lines()
        .filter(|l| l.contains("Worker circuit breaker paused automatic wakeups"))
        .count();
    assert_eq!(
        breaker_notices, 1,
        "expected exactly 1 circuit breaker notification across 4 simultaneous failures, got {breaker_notices}: {timeline}"
    );

    (svc, sock, parent_id)
}

#[tokio::test]
async fn raising_failure_limit_delivers_queued_results_without_a_new_message() {
    let (svc, mut sock, parent_id) = timed_out_cohort().await;
    let fetch = json!({"type": "fetch_agent_request", "agentId":parent_id});
    let paused = ask(&mut sock, fetch.clone()).await;
    let agent = &paused["payload"]["agent"];
    assert_eq!(agent["workerFailureLimit"], 3);
    assert!(agent["pendingInboxCount"].as_u64().unwrap_or_default() > 0);
    let change = |limit| json!({"type":"set_daemon_config_request","config":{"orchestration":{"maxConsecutiveFailures":limit}}});
    let _ = ask(&mut sock, change(4)).await;
    let blocked = ask(&mut sock, fetch.clone()).await;
    assert_eq!(blocked["payload"]["agent"]["workerFailureLimit"], 4);
    assert_eq!(
        blocked["payload"]["agent"]["pendingInboxCount"],
        agent["pendingInboxCount"]
    );
    let saved = ask(&mut sock, change(5)).await;
    assert_eq!(
        saved["payload"]["config"]["orchestration"]["maxConsecutiveFailures"],
        5
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let log = svc.0.path().join("claude.log");
    while !fs::read_to_string(&log)
        .unwrap_or_default()
        .contains("Aries Worker Results")
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "pending results did not reach the parent"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let after = ask(&mut sock, fetch).await;
    let parent = &after["payload"]["agent"];
    assert_eq!(parent["workerFailureLimit"], 5);
    assert_eq!(parent["pendingInboxCount"].as_u64().unwrap_or(0), 0);
    assert!(!(parent["requiresAttention"] == true && parent["attentionReason"] == "error"));
    assert_eq!(
        fs::read_to_string(log)
            .unwrap()
            .lines()
            .filter(|line| line.contains("Aries Worker Results"))
            .count(),
        1
    );
}

#[tokio::test]
async fn simultaneous_cohort_timeouts_emit_single_circuit_breaker_notification() {
    let (_svc, mut sock, parent_id) = timed_out_cohort().await;
    let dismissed_cb = ask(
        &mut sock,
        json!({
            "type": "clear_agent_attention",
            "agentId": parent_id,
            "dismissCollaboration": true
        }),
    )
    .await;
    assert_eq!(dismissed_cb["payload"]["agent"]["requiresAttention"], false);
    assert_eq!(
        dismissed_cb["payload"]["agent"]["consecutiveWorkerFailures"]
            .as_u64()
            .unwrap_or(0),
        0
    );
    assert_eq!(
        dismissed_cb["payload"]["agent"]["pendingInboxCount"]
            .as_u64()
            .unwrap_or(0),
        0
    );
    assert_ne!(
        dismissed_cb["payload"]["agent"]["collaborationStopped"],
        true
    );
}

#[tokio::test]
async fn dismiss_collaboration_clears_paused_parent_and_inbox_without_wakeup() {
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

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": { "provider": "claude", "modeId": "auto" },
                "initialPrompt": "Test dismiss paused collaboration"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    // Spawn a first worker so canceling parent engages `collaborationStopped = true`.
    let w1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "notifyParent": false,
            "label": "seed-worker",
            "prompt": "Seed"
        }),
    )
    .await;
    let w1_id = w1["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &w1_id).await;

    ask(
        &mut sock,
        json!({"type": "cancel_agent_request", "agentId": parent_id}),
    )
    .await;

    // Spawn a notifying worker while paused -> delivery queues in inbox without waking parent.
    let w2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "codex",
            "role": "worker",
            "notifyParent": true,
            "label": "queued-while-paused",
            "prompt": "Edit worker2"
        }),
    )
    .await;
    let w2_id = w2["payload"]["workerId"].as_str().unwrap().to_owned();
    wait_turn_done(&mut sock, &w2_id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    let paused_state = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": parent_id}),
    )
    .await;
    assert_eq!(
        paused_state["payload"]["agent"]["collaborationStopped"],
        true
    );
    assert_eq!(paused_state["payload"]["agent"]["pendingInboxCount"], 1);

    // Plain `clear_agent_attention` (e.g. opening the tab) must NOT discard the paused state or inbox.
    let viewed = ask(
        &mut sock,
        json!({"type": "clear_agent_attention", "agentId": parent_id}),
    )
    .await;
    assert_eq!(viewed["payload"]["agent"]["collaborationStopped"], true);
    assert_eq!(viewed["payload"]["agent"]["pendingInboxCount"], 1);

    // Explicit dismiss clears `collaborationStopped` and discards queued inbox without waking parent.
    let dismissed = ask(
        &mut sock,
        json!({
            "type": "clear_agent_attention",
            "agentId": parent_id,
            "dismissCollaboration": true
        }),
    )
    .await;
    assert_eq!(dismissed["payload"]["agent"]["requiresAttention"], false);
    assert_ne!(dismissed["payload"]["agent"]["collaborationStopped"], true);
    assert_eq!(
        dismissed["payload"]["agent"]["pendingInboxCount"]
            .as_u64()
            .unwrap_or(0),
        0
    );

    // Wait across a reconciler tick (> 2s) and confirm parent was NOT woken up.
    tokio::time::sleep(Duration::from_millis(2_400)).await;
    let log_after = fs::read_to_string(&claude_log).unwrap_or_default();
    assert!(
        !log_after.contains("Created worker2.txt"),
        "dismissing paused collaboration must discard queued delivery without waking parent: {log_after}"
    );
}

#[tokio::test]
async fn dismiss_paused_root_clears_descendant_inbox_and_deferred_notification_without_wakeup() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    let repo_dir = repo.path().canonicalize().unwrap();
    init_git_repo(&repo_dir);

    let claude_log = svc.0.path().join("claude.log");
    let codex_log = svc.0.path().join("codex.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);

    // Seed a realistic persisted state where Root is user-paused (`collaborationStopped: true`),
    // child W1 is idle with BOTH a queued grandchild delivery in `inbox[W1]` AND
    // `lineage.deferredParentNotification: true` (waiting on its subtree when Root was stopped).
    let root_id = "root-paused-nested";
    let child_id = "worker-nested-1";
    let ws_id = "ws-dismiss-nested";
    let seeded = json!({
        "projects": {
            "p1": {
                "projectId": "p1",
                "projectRootPath": repo_dir.display().to_string(),
                "projectDisplayName": "repo",
                "projectKind": "git"
            }
        },
        "workspaces": {
            ws_id: {
                "id": ws_id,
                "projectId": "p1",
                "projectRootPath": repo_dir.display().to_string(),
                "projectDisplayName": "repo",
                "projectKind": "git",
                "workspaceDirectory": repo_dir.display().to_string(),
                "name": "repo",
                "workspaceKind": "directory"
            }
        },
        "agents": {
            root_id: {
                "id": root_id,
                "provider": "claude",
                "cwd": repo_dir.display().to_string(),
                "workspaceId": ws_id,
                "status": "idle",
                "currentModeId": "auto",
                "availableModes": [],
                "pendingPermissions": [],
                "title": "Root",
                "createdAt": "2026-12-11T00:00:00Z",
                "updatedAt": "2026-12-11T00:00:00Z",
                "collaborationStopped": true,
                "requiresAttention": false
            },
            child_id: {
                "id": child_id,
                "provider": "codex",
                "cwd": repo_dir.display().to_string(),
                "workspaceId": ws_id,
                "parentAgentId": root_id,
                "status": "idle",
                "currentModeId": "auto",
                "availableModes": [],
                "pendingPermissions": [],
                "title": "Child W1",
                "createdAt": "2026-12-11T00:01:00Z",
                "updatedAt": "2026-12-11T00:01:00Z",
                "requiresAttention": false,
                "lineage": {
                    "parentAgentId": root_id,
                    "rootAgentId": root_id,
                    "role": "worker",
                    "visibility": "supervised",
                    "isolation": "shared-readonly",
                    "notifyParent": true,
                    "deferredParentNotification": true,
                    "deferredReply": "stale intermediate reply"
                }
            }
        },
        "inbox": {
            child_id: [{
                "id": "d-grandchild",
                "workerId": "grandchild-1",
                "provider": "codex",
                "role": "worker",
                "label": "grandchild",
                "isolation": "shared-readonly",
                "status": "completed",
                "reply": "grandchild done",
                "at": "2026-12-11T00:02:00Z"
            }]
        }
    });
    fs::write(
        svc.0.path().join("state.json"),
        serde_json::to_vec(&seeded).unwrap(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let before_child = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": child_id}),
    )
    .await;
    assert_eq!(before_child["payload"]["agent"]["pendingInboxCount"], 1);

    // Dismissing the paused root must also clear descendant inbox & deferredParentNotification.
    let dismissed = ask(
        &mut sock,
        json!({
            "type": "clear_agent_attention",
            "agentId": root_id,
            "dismissCollaboration": true
        }),
    )
    .await;
    assert_ne!(dismissed["payload"]["agent"]["collaborationStopped"], true);

    let after_child = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": child_id}),
    )
    .await;
    assert_eq!(
        after_child["payload"]["agent"]["pendingInboxCount"]
            .as_u64()
            .unwrap_or(0),
        0,
        "dismissing paused root must clear descendant queued inbox: {after_child}"
    );
    assert!(
        after_child["payload"]["agent"]["lineage"]
            .get("deferredParentNotification")
            .is_none(),
        "dismissing paused root must strip descendant deferredParentNotification: {after_child}"
    );

    // Wait across a reconciler tick (> 2s) and confirm NEITHER child NOR root was woken up.
    tokio::time::sleep(Duration::from_millis(2_400)).await;
    assert!(
        !claude_log.exists()
            || fs::read_to_string(&claude_log)
                .unwrap_or_default()
                .is_empty(),
        "root must NOT be woken after dismiss: {}",
        fs::read_to_string(&claude_log).unwrap_or_default()
    );
    assert!(
        !codex_log.exists()
            || fs::read_to_string(&codex_log)
                .unwrap_or_default()
                .is_empty(),
        "descendant must NOT be woken after dismiss: {}",
        fs::read_to_string(&codex_log).unwrap_or_default()
    );
}

#[tokio::test]
async fn resume_clears_intermediate_ancestor_subtree_stopped_and_error_attention() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    let repo_dir = repo.path().canonicalize().unwrap();
    init_git_repo(&repo_dir);

    let claude_log = svc.0.path().join("claude.log");
    let codex_log = svc.0.path().join("codex.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);

    // Depth-2 chain: root -> mid (subtreeStopped: true) -> leaf (has queued inbox + error attention).
    let root_id = "root-depth2";
    let mid_id = "mid-depth2";
    let leaf_id = "leaf-depth2";
    let ws_id = "ws-resume-depth2";
    let seeded = json!({
        "projects": {
            "p1": {
                "projectId": "p1",
                "projectRootPath": repo_dir.display().to_string(),
                "projectDisplayName": "repo",
                "projectKind": "git"
            }
        },
        "workspaces": {
            ws_id: {
                "id": ws_id,
                "projectId": "p1",
                "projectRootPath": repo_dir.display().to_string(),
                "projectDisplayName": "repo",
                "projectKind": "git",
                "workspaceDirectory": repo_dir.display().to_string(),
                "name": "repo",
                "workspaceKind": "directory"
            }
        },
        "agents": {
            root_id: {
                "id": root_id,
                "provider": "claude",
                "cwd": repo_dir.display().to_string(),
                "workspaceId": ws_id,
                "status": "idle",
                "currentModeId": "auto",
                "availableModes": [],
                "pendingPermissions": [],
                "title": "Root",
                "createdAt": "2026-12-11T00:00:00Z",
                "updatedAt": "2026-12-11T00:00:00Z"
            },
            mid_id: {
                "id": mid_id,
                "provider": "claude",
                "cwd": repo_dir.display().to_string(),
                "workspaceId": ws_id,
                "parentAgentId": root_id,
                "status": "error",
                "currentModeId": "auto",
                "availableModes": [],
                "pendingPermissions": [],
                "title": "Mid",
                "createdAt": "2026-12-11T00:01:00Z",
                "updatedAt": "2026-12-11T00:01:00Z",
                "subtreeStopped": true,
                "requiresAttention": true,
                "attentionReason": "error",
                "lineage": {
                    "parentAgentId": root_id,
                    "rootAgentId": root_id,
                    "role": "worker",
                    "visibility": "supervised",
                    "isolation": "shared-readonly"
                }
            },
            leaf_id: {
                "id": leaf_id,
                "provider": "claude",
                "cwd": repo_dir.display().to_string(),
                "workspaceId": ws_id,
                "parentAgentId": mid_id,
                "status": "idle",
                "currentModeId": "auto",
                "availableModes": [],
                "pendingPermissions": [],
                "title": "Leaf",
                "createdAt": "2026-12-11T00:02:00Z",
                "updatedAt": "2026-12-11T00:02:00Z",
                "subtreeStopped": true,
                "requiresAttention": true,
                "attentionReason": "error",
                "lineage": {
                    "parentAgentId": mid_id,
                    "rootAgentId": root_id,
                    "role": "worker",
                    "visibility": "supervised",
                    "isolation": "shared-readonly"
                }
            }
        },
        "inbox": {
            leaf_id: [{
                "id": "d-leaf-1",
                "workerId": "sub-1",
                "provider": "codex",
                "role": "worker",
                "label": "sub-1",
                "isolation": "shared-readonly",
                "status": "completed",
                "reply": "DELIVERED_TO_DEPTH2",
                "at": "2026-12-11T00:03:00Z"
            }]
        }
    });
    fs::write(
        svc.0.path().join("state.json"),
        serde_json::to_vec(&seeded).unwrap(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let resumed = ask(
        &mut sock,
        json!({"type": "agent.inbox.resume.request", "agentId": leaf_id}),
    )
    .await;
    assert_eq!(
        resumed["payload"]["remainingInbox"], 0,
        "resuming depth-2 worker must clear intermediate ancestor subtreeStopped and flush inbox: {resumed}"
    );
    wait_turn_done(&mut sock, leaf_id).await;

    let leaf_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": leaf_id}),
    )
    .await;
    assert_eq!(
        leaf_after["payload"]["agent"]["attentionReason"],
        "finished"
    );
    let log = fs::read_to_string(&claude_log).unwrap_or_default();
    assert!(
        log.contains("DELIVERED_TO_DEPTH2"),
        "expected depth-2 inbox delivery to reach leaf worker after resume: {log}"
    );

    // Resuming an errored agent with an empty inbox immediately clears `requiresAttention` and `status`.
    let resumed_mid = ask(
        &mut sock,
        json!({"type": "agent.inbox.resume.request", "agentId": mid_id}),
    )
    .await;
    assert_eq!(resumed_mid["payload"]["remainingInbox"], 0);
    let mid_after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": mid_id}),
    )
    .await;
    assert_eq!(mid_after["payload"]["agent"]["status"], "idle");
    assert_eq!(mid_after["payload"]["agent"]["requiresAttention"], false);
}

#[tokio::test]
async fn manual_only_accounts_refuse_agent_tokens_but_serve_user_requests() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);
    install_mock_claude(dir.path(), &dir.path().join("claude.log"));
    install_mock_codex(dir.path(), &dir.path().join("codex.log"));
    let codex_cmd = dir.path().join("codex").display().to_string();
    fs::write(
        dir.path().join("config.json"),
        serde_json::to_string_pretty(&json!({
            "providers": {
                "work-claude": {
                    "extends": "claude",
                    "enabled": true,
                    "command": [dir.path().join("claude").display().to_string()],
                    "env": {"ANTHROPIC_API_KEY": "test-key"},
                    "models": [{"id": "claude-work-v1", "label": "Claude Work", "isDefault": true}]
                },
                "codex": {
                    "enabled": true,
                    "command": [codex_cmd],
                    "env": {"OPENAI_API_KEY": "test-key"},
                    "models": [{"id": "codex-v1", "label": "Codex V1", "isDefault": true}]
                },
                "backup-codex": {
                    "extends": "codex",
                    "enabled": true,
                    "allowAutoRoute": false,
                    "command": [codex_cmd],
                    "env": {"OPENAI_API_KEY": "test-key-2"},
                    "models": [{"id": "backup-v1", "label": "Backup V1", "isDefault": true}]
                },
                "antigravity": {"enabled": false},
                "grok": {"enabled": false}
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {
                "config": {"provider": "work-claude", "modeId": "auto"},
                "initialPrompt": "Initial analysis"
            }
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Agent token: preview and spawn both refuse every way of naming the manual-only account.
    for to in ["backup-codex", "backup-codex:backup-v1", "backup-v1"] {
        let preview = ask(
            &mut sock,
            json!({"type": "agent.orchestration.route.request", "token": token, "to": to}),
        )
        .await;
        assert_eq!(preview["type"], "rpc_error", "preview {to}: {preview}");
        assert!(
            preview["payload"]["error"]
                .as_str()
                .unwrap()
                .contains("@backup-codex")
        );
        let spawn = ask(
            &mut sock,
            json!({
                "type": "agent.worker.spawn.request",
                "token": token,
                "to": to,
                "role": "reviewer",
                "prompt": "Should be refused"
            }),
        )
        .await;
        assert_eq!(spawn["type"], "rpc_error", "spawn {to}: {spawn}");
    }

    // Agent token: a fallback list skips it and lands on the auto-routable account.
    let fb = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "missing-provider",
            "route": {"fallback": ["backup-codex", "codex"]},
            "role": "reviewer",
            "context": {"mode": "clean"},
            "notifyParent": false,
            "prompt": "Fallback check"
        }),
    )
    .await;
    assert_eq!(fb["type"], "agent.worker.spawn.response", "{fb}");
    assert_eq!(fb["payload"]["agent"]["provider"], "codex");
    wait_turn_done(&mut sock, fb["payload"]["workerId"].as_str().unwrap()).await;

    // The user's own request (desktop/mobile RPC, no agent token) still reaches it.
    let preview = ask(
        &mut sock,
        json!({"type": "agent.orchestration.route.request", "agentId": parent_id, "to": "backup-codex"}),
    )
    .await;
    assert_eq!(preview["payload"]["provider"], "backup-codex", "{preview}");
    let manual = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "backup-codex",
            "role": "reviewer",
            "notifyParent": false,
            "prompt": "User picked this account"
        }),
    )
    .await;
    assert_eq!(manual["type"], "agent.worker.spawn.response", "{manual}");
    assert_eq!(manual["payload"]["agent"]["provider"], "backup-codex");
    wait_turn_done(&mut sock, manual["payload"]["workerId"].as_str().unwrap()).await;
}

#[tokio::test]
async fn a_conversation_writes_to_one_the_user_pointed_it_at_and_gets_its_reply_back() {
    writes_to_a_mentioned_conversation(true).await;
}

#[tokio::test]
async fn a_conversation_writes_to_a_mentioned_one_with_collaboration_off() {
    writes_to_a_mentioned_conversation(false).await;
}

async fn writes_to_a_mentioned_conversation(collaboration: bool) {
    let service = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let home = service.0.path();
    let claude_log = home.join("claude.log");
    install_mock_claude(home, &claude_log);
    install_mock_codex(home, &home.join("codex.log"));
    service.start();
    let mut sock = service.connect().await;
    if !collaboration {
        let path = home.join("config.json");
        let mut config: Value = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_else(|| json!({}));
        config["orchestration"] = json!({"enabled": false});
        fs::write(&path, config.to_string()).unwrap();
    }
    let create = |provider: &str, model: &str, prompt: String| {
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {"config": {"provider": provider, "model": model, "modeId": "auto"}, "initialPrompt": prompt}
        })
    };
    let b = ask(
        &mut sock,
        create("codex", "gpt-5.4", "Draft the story".into()),
    )
    .await["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &b).await;

    // Not pointed at it: refused.
    let stray = ask(
        &mut sock,
        create("claude", "claude-opus-4-6", format!("PEER_SEND_TO={b}")),
    )
    .await["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &stray).await;

    let a = ask(
        &mut sock,
        create(
            "claude",
            "claude-opus-4-6",
            format!("PEER_SEND_TO={b}\n\n--- The conversation \"Story\" (codex in /x), which this message refers to:\nAries conversation id: {b}\n---"),
        ),
    )
    .await["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let timeline = |id: &str| json!({"type": "fetch_agent_timeline_request", "agentId": id});
    let users = |tl: &Value| -> Vec<Value> {
        tl["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["item"]["type"] == "user_message")
            .map(|e| e["item"].clone())
            .collect()
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let back = loop {
        let got = users(&ask(&mut sock, timeline(&a)).await);
        if let Some(item) = got.iter().find(|i| i["source"] == "peer") {
            break item.clone();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no reply came back: {got:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    assert_eq!(back["from"]["agentId"], b.as_str());
    assert_eq!(back["text"], "Codex completed.");

    let at_b = users(&ask(&mut sock, timeline(&b)).await);
    let sent: Vec<_> = at_b.iter().filter(|i| i["source"] == "peer").collect();
    assert_eq!(sent.len(), 1, "{at_b:?}");
    assert_eq!(sent[0]["text"], "PEER_NOTE: tighten the opening");
    assert_eq!(sent[0]["from"]["agentId"], a.as_str());
    let refused = fs::read_to_string(home.join("claude.log.peer")).unwrap_or_default();
    // The stray one was refused, and the second message waited on a busy turn.
    assert!(
        refused.contains("outside your subordinate subtree"),
        "{refused}"
    );
    assert!(
        refused.contains("BUSY") || refused.contains("REVERSE"),
        "{refused}"
    );
    let said = fs::read_to_string(home.join("codex.log")).unwrap();
    assert!(said.contains("goes back to it by itself"), "{said}");
}

#[tokio::test]
async fn empty_round1_worktree_stays_reusable_and_cleaned_worker_reopens_on_followup() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            printf '%s\n' "$line" >> "$LOG"
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-reopen\"}}}}}}" ;;
            esac ;;
        *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-reopen\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                reply="Mock Title"
            elif printf '%s' "$line" | grep -q "POLISH_REOPENED"; then
                printf 'polish-body\n' > polish.txt
                reply="POLISH_DONE"
            elif printf '%s' "$line" | grep -q "IMPLEMENT_NOW"; then
                printf 'impl-body\n' > impl.txt
                reply="IMPL_DONE"
            elif printf '%s' "$line" | grep -q "RESEARCH_ONLY"; then
                reply="RESEARCH_DONE"
            else
                reply="Codex ok"
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"agentMessage\",\"id\":\"m1\",\"text\":\"$reply\"}}}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_log.display()
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Lead setup"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "notifyParent": false,
            "label": "research-then-edit",
            "prompt": "RESEARCH_ONLY"
        }),
    )
    .await;
    assert_eq!(spawned["type"], "agent.worker.spawn.response", "{spawned}");
    let worker_id = spawned["payload"]["workerId"].as_str().unwrap().to_owned();
    assert!(spawned["payload"]["operationId"].is_string());
    assert_eq!(spawned["payload"]["delivery"], "dispatched");
    assert!(spawned["payload"]["next"].is_string());
    wait_turn_done(&mut sock, &worker_id).await;

    let after_r1 = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_id}),
    )
    .await;
    let wt_dir_1 = after_r1["payload"]["agent"]["lineage"]["worktreeDir"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        Path::new(&wt_dir_1).exists(),
        "empty Round-1 worktree must remain reusable for follow-up: {after_r1}"
    );
    assert_ne!(
        after_r1["payload"]["agent"]["lineage"]["worktreeRemoved"],
        json!(true)
    );

    let r2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.send.request",
            "token": token,
            "workerId": worker_id,
            "text": "IMPLEMENT_NOW"
        }),
    )
    .await;
    assert_eq!(r2["type"], "agent.worker.send.response", "{r2}");
    assert_eq!(r2["payload"]["delivery"], "dispatched");
    wait_turn_done(&mut sock, &worker_id).await;
    assert!(Path::new(&wt_dir_1).join("impl.txt").exists());
    let settle_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let fetched = ask(
            &mut sock,
            json!({"type": "fetch_agent_request", "agentId": worker_id}),
        )
        .await;
        if fetched["payload"]["agent"]["lineage"]["settling"] != json!(true)
            && fetched["payload"]["agent"]["status"] == "idle"
        {
            break;
        }
        assert!(tokio::time::Instant::now() < settle_deadline, "{fetched}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let applied = ask(
        &mut sock,
        json!({
            "type": "agent.worker.apply.request",
            "token": token,
            "workerId": worker_id,
            "removeWorktree": true
        }),
    )
    .await;
    assert_eq!(applied["type"], "agent.worker.apply.response", "{applied}");
    assert!(repo_dir.join("impl.txt").exists());
    assert!(!Path::new(&wt_dir_1).exists());

    let r3 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.send.request",
            "token": token,
            "workerId": worker_id,
            "text": "POLISH_REOPENED"
        }),
    )
    .await;
    assert_eq!(r3["type"], "agent.worker.send.response", "{r3}");
    assert_eq!(r3["payload"]["delivery"], "reopened");
    assert!(r3["payload"]["next"].as_str().unwrap().contains("Reopened"));
    wait_turn_done(&mut sock, &worker_id).await;

    let after_r3 = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_id}),
    )
    .await;
    let wt_dir_2 = after_r3["payload"]["agent"]["lineage"]["worktreeDir"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(Path::new(&wt_dir_2).join("polish.txt").exists());
    let codex_received = fs::read_to_string(&codex_log).unwrap();
    assert!(
        codex_received.contains("Aries Reopened Worker Context"),
        "reopened worker should receive prior context brief: {codex_received}"
    );

    let read_r3 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": worker_id
        }),
    )
    .await;
    assert_eq!(read_r3["payload"]["lastReply"], "POLISH_DONE");
}

#[tokio::test]
async fn worker_delivery_changes_only_when_each_followup_starts() {
    queued_turn_return(false).await;
}

#[tokio::test]
async fn a_failed_independent_turn_wakes_the_parent_for_its_canceled_followup() {
    queued_turn_return(true).await;
}

async fn queued_turn_return(fail_first: bool) {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    let turn1_started = dir.path().join("turn1.started");
    let turn1_release = dir.path().join("turn1.release");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{log}"
STARTED="{started}"
RELEASE="{release}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-queue\"}}}}}}" ;;
            esac ;;
        *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-queue\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t0\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t0"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m0","text":"Mock Title"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t0","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "TURN1_HOLD"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                touch "$STARTED"
                i=0
                while [ ! -f "$RELEASE" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"TURN1_REPLY"}}}}}}'
                if grep -q fail "$RELEASE"; then
                    say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"failed","error":{{"message":"private failure","codexErrorInfo":"badRequest"}}}}}}}}'
                    continue
                fi
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "TURN2_FOLLOWUP"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t2\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t2"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m2","text":"TURN2_REPLY"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t2","status":"completed"}}}}}}'
            elif printf '%s' "$line" | grep -q "TURN3_EMPTY_SILENT"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t3\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t3"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t3","status":"completed"}}}}}}'
            fi ;;
    esac
done
"#,
            log = codex_log.display(),
            started = turn1_started.display(),
            release = turn1_release.display(),
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Queue test"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let spawned = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "reviewer",
            "isolation": "readonly",
            "notifyParent": false,
            "label": "queued-worker",
            "prompt": "TURN1_HOLD"
        }),
    )
    .await;
    let worker_id = spawned["payload"]["workerId"].as_str().unwrap().to_owned();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !turn1_started.exists() {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let queued = ask(
        &mut sock,
        json!({
            "type": "agent.worker.send.request",
            "token": token,
            "workerId": worker_id,
            "text": "TURN2_FOLLOWUP"
        }),
    )
    .await;
    assert_eq!(queued["type"], "agent.worker.send.response", "{queued}");
    assert_eq!(queued["payload"]["delivery"], "queued");
    assert_eq!(queued["payload"]["queuedPosition"], 1);
    assert_eq!(queued["payload"]["notifyParent"], true);
    let op2 = queued["payload"]["operationId"]
        .as_str()
        .unwrap()
        .to_owned();

    let listed = ask(
        &mut sock,
        json!({
            "type": "agent.worker.list.request",
            "token": token,
            "workerIds": [worker_id],
            "operationId": op2
        }),
    )
    .await;
    assert_eq!(listed["payload"]["summary"][0]["queuedFollowups"], 1);
    assert_eq!(listed["payload"]["summary"][0]["notifyParent"], false);
    assert_eq!(listed["payload"]["operation"]["notifyParent"], true);
    assert_eq!(listed["payload"]["operation"]["phase"], "queued");
    let next = &listed["payload"]["summary"][0]["next"];
    assert!(next.as_str().unwrap().contains("queued follow-up"));
    let waiting = ask(
        &mut sock,
        json!({"type":"agent.worker.wait.request","token":token,"timeoutSecs":1}),
    )
    .await;
    let active = &waiting["payload"]["stillRunning"][0];
    assert_eq!(active["workerId"], worker_id, "{waiting}");
    assert_eq!(&active["next"], next);

    fs::write(&turn1_release, if fail_first { "fail" } else { "go" }).unwrap();

    let wake_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if fail_first && log.contains(&op2) {
            assert_eq!(log.matches(&op2).count(), 1);
            assert!(log.contains("Canceled while queued"), "{log}");
            assert!(!log.contains("TURN1_REPLY") && !log.contains("private failure"));
            assert!(
                !fs::read_to_string(&codex_log)
                    .unwrap()
                    .contains("TURN2_FOLLOWUP")
            );
            return;
        }
        if log.contains("TURN2_REPLY") {
            assert!(!fail_first);
            break;
        }
        assert!(
            tokio::time::Instant::now() < wake_deadline,
            "parent should receive the requested follow-up result automatically: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let read2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": worker_id
        }),
    )
    .await;
    assert_eq!(read2["payload"]["lastReply"], "TURN2_REPLY");
    assert!(
        !fs::read_to_string(&claude_log)
            .unwrap()
            .contains("TURN1_REPLY")
    );

    let t3 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.send.request",
            "token": token,
            "workerId": worker_id,
            "notifyParent": false,
            "text": "TURN3_EMPTY_SILENT"
        }),
    )
    .await;
    assert_eq!(t3["type"], "agent.worker.send.response", "{t3}");
    assert_eq!(t3["payload"]["notifyParent"], false);
    wait_turn_done(&mut sock, &worker_id).await;

    let read3 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": worker_id
        }),
    )
    .await;
    assert_eq!(
        read3["payload"]["lastReply"], "",
        "empty latest turn must never bleed prior TURN2_REPLY: {read3}"
    );
    let latest = ask(
        &mut sock,
        json!({"type":"agent.worker.list.request","token":token,"workerIds":[worker_id]}),
    )
    .await;
    assert_eq!(latest["payload"]["summary"][0]["notifyParent"], false);
}

#[tokio::test]
async fn peer_return_route_defers_while_target_awaits_own_subtree_and_delivers_final_synthesis() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo = tempfile::tempdir().unwrap();
    init_git_repo(repo.path());
    let home = svc.0.path();
    let claude_log = home.join("claude.log");
    let sub_started = home.join("peer-sub.started");
    let sub_release = home.join("peer-sub.release");

    install_mock_claude(home, &claude_log);
    install(
        home,
        "codex",
        &format!(
            r#"#!/bin/sh
SUB_STARTED="{started}"
SUB_RELEASE="{release}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-peer\"}}}}}}" ;;
            esac ;;
        *'"method":"thread/resume"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-peer\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                reply="Mock Title"
            elif printf '%s' "$line" | grep -q "PEER_DELEGATE_TASK"; then
                aries delegate --to codex --isolation readonly --label peer-sub "PEER_SUB_HOLD" >/dev/null
                reply="B_INTERIM_DISPATCHED"
            elif printf '%s' "$line" | grep -q "PEER_SUB_HOLD"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                touch "$SUB_STARTED"
                i=0
                while [ ! -f "$SUB_RELEASE" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"SUB_FINDING_99"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}'
                continue
            elif printf '%s' "$line" | grep -q "SUB_FINDING_99"; then
                reply="B_FINAL_SYNTH_99"
            else
                reply="Peer baseline ready"
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"agentMessage\",\"id\":\"m1\",\"text\":\"$reply\"}}}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            started = sub_started.display(),
            release = sub_release.display(),
        ),
    );

    svc.start();
    let mut sock = svc.connect().await;
    let b = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {"config": {"provider": "codex", "modeId": "auto"}, "initialPrompt": "Init B"}
        }),
    )
    .await["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &b).await;

    let a = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo.path().display().to_string()},
            "agent": {
                "config": {"provider": "claude", "modeId": "auto"},
                "initialPrompt": format!("Coordinate with B\n\n--- The conversation \"B\" (codex in /x), which this message refers to:\nAries conversation id: {b}\n---")
            }
        }),
    )
    .await["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &a).await;

    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let a_token = state_json["agents"][&a]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let sent = ask(
        &mut sock,
        json!({
            "type": "agent.worker.send.request",
            "token": a_token,
            "workerId": b,
            "text": "PEER_DELEGATE_TASK"
        }),
    )
    .await;
    assert_eq!(sent["type"], "agent.worker.send.response", "{sent}");
    assert!(sent["payload"]["operationId"].is_string());

    let start_deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    while !sub_started.exists() {
        assert!(tokio::time::Instant::now() < start_deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    wait_turn_done(&mut sock, &b).await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let tl_before = ask(
        &mut sock,
        json!({"type": "fetch_agent_timeline_request", "agentId": a}),
    )
    .await;
    let peer_before: Vec<&Value> = tl_before["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["item"]["type"] == "user_message" && e["item"]["source"] == "peer")
        .collect();
    assert!(
        peer_before.is_empty(),
        "peer return route must defer while B awaits its own subtree: {peer_before:?}"
    );

    fs::write(&sub_release, "go").unwrap();

    let end_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let final_peer = loop {
        let tl = ask(
            &mut sock,
            json!({"type": "fetch_agent_timeline_request", "agentId": a}),
        )
        .await;
        if let Some(found) = tl["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["item"]["type"] == "user_message" && e["item"]["source"] == "peer")
        {
            break found["item"].clone();
        }
        assert!(
            tokio::time::Instant::now() < end_deadline,
            "expected final synthesized peer reply at A"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(final_peer["text"], "B_FINAL_SYNTH_99");
}

#[tokio::test]
async fn cohort_waiting_on_human_permission_unblocks_completed_sibling_with_approval_notice() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-human\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"id":701'*'"decision"'*)
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m2","text":"APPROVED_OK"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
        *'"method":"turn/start"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q "ASK_SIBLING"; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
                say '{{"id":701,"method":"item/commandExecution/requestApproval","params":{{"command":"git push origin main","cwd":"/repo","reason":"Needs approval"}}}}'
                continue
            fi
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"FAST_OK"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_log.display()
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Cohort human wait"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let w_ask = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "modeId": "auto-review",
            "wakeGroupId": "grp-human",
            "label": "needs-human",
            "notifyParent": true,
            "prompt": "ASK_SIBLING"
        }),
    )
    .await["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();

    let perm_id = loop {
        let fetched = ask(
            &mut sock,
            json!({"type": "fetch_agent_request", "agentId": w_ask}),
        )
        .await;
        if let Some(pid) = fetched["payload"]["agent"]["pendingPermissions"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|p| p["id"].as_str())
        {
            break pid.to_owned();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    let _w_fast = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "reviewer",
            "isolation": "readonly",
            "wakeGroupId": "grp-human",
            "label": "fast-done",
            "notifyParent": true,
            "prompt": "FAST_SIBLING"
        }),
    )
    .await["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();

    let listed = ask(
        &mut sock,
        json!({
            "type": "agent.worker.list.request",
            "token": token,
            "workerIds": [w_ask]
        }),
    )
    .await;
    assert_eq!(listed["payload"]["summary"][0]["phase"], "waiting_human");
    assert_eq!(
        listed["payload"]["summary"][0]["waitingOnHuman"]["count"],
        1
    );
    assert!(
        listed["payload"]["summary"][0]["next"]
            .as_str()
            .unwrap()
            .contains("user approval")
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("FAST_OK") && log.contains("Siblings Still Waiting on User Approval") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "fast sibling must unblock parent with approval notice while sibling waits on human: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    send(
        &mut sock,
        json!({
            "type": "session",
            "message": {
                "type": "agent_permission_response",
                "agentId": w_ask,
                "requestId": perm_id,
                "response": {"behavior": "allow"}
            }
        }),
    )
    .await;

    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        let log = fs::read_to_string(&claude_log).unwrap_or_default();
        if log.contains("APPROVED_OK") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline2,
            "parent should receive APPROVED_OK after user approves waiting sibling: {log}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn read_supports_offset_paging_tool_evidence_and_mid_turn_inbox_piggyback() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    let parent_hold = dir.path().join("parent.hold");
    let parent_started = dir.path().join("parent.started");

    install(
        dir.path(),
        "claude",
        &format!(
            r#"#!/bin/sh
LOG="{log}"
HOLD="{hold}"
STARTED="{started}"
say() {{ printf '%s\n' "$1"; }}
say '{{"type":"system","subtype":"init","session_id":"c-piggy"}}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{}}}}}}"
            ;;
        *'"type":"user"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q "HOLD_PARENT_TURN"; then
                touch "$STARTED"
                i=0
                while [ ! -f "$HOLD" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Parent released."}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-piggy"}}'
            else
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Parent ready."}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-piggy"}}'
            fi ;;
    esac
done
"#,
            log = claude_log.display(),
            hold = parent_hold.display(),
            started = parent_started.display(),
        ),
    );
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ev\"}}}}}}" ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            printf '%s\n' "$line" >> "$LOG"
            pad=$(printf 'Z%.0s' $(seq 1 1200))
            reply="HEAD_PAGE_${{pad}}_TAIL_PAGE"
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"commandExecution","id":"cmd1","status":"completed","command":"cargo test","cwd":"/repo","exitCode":0,"aggregatedOutput":"all passed"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"fileChange","id":"fc1","status":"completed","changes":[{{"path":"src/lib.rs","kind":{{"type":"update"}},"diff":"--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b\n"}}]}}}}}}'
            say "{{\"method\":\"item/completed\",\"params\":{{\"item\":{{\"type\":\"agentMessage\",\"id\":\"m1\",\"text\":\"$reply\"}}}}}}"
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_log.display()
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Initial turn"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let _ = ask(
        &mut sock,
        json!({
            "type": "send_agent_message_request",
            "agentId": parent_id,
            "text": "HOLD_PARENT_TURN"
        }),
    )
    .await;
    let hold_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !parent_started.exists() {
        assert!(tokio::time::Instant::now() < hold_deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let worker_id = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "reviewer",
            "isolation": "readonly",
            "notifyParent": true,
            "label": "evidence-worker",
            "prompt": "TOOL_AND_LONG"
        }),
    )
    .await["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &worker_id).await;

    let inbox_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let listed = loop {
        let res = ask(
            &mut sock,
            json!({
                "type": "agent.worker.list.request",
                "token": token,
                "workerIds": [worker_id]
            }),
        )
        .await;
        if res["payload"]["pendingInbox"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
        {
            break res;
        }
        assert!(tokio::time::Instant::now() < inbox_deadline, "{res}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(listed["payload"]["pendingInbox"][0]["workerId"], worker_id);
    assert_eq!(listed["payload"]["summary"][0]["unreadCompleted"], true);

    let page1 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": worker_id,
            "offset": 0,
            "maxChars": 512
        }),
    )
    .await;
    assert_eq!(page1["payload"]["replyTruncated"], true);
    assert_eq!(page1["payload"]["nextOffset"], 512);
    assert!(page1["payload"]["pendingInbox"].is_null());
    assert_eq!(page1["payload"]["toolSummary"]["totalCalls"], 2);
    assert_eq!(page1["payload"]["toolSummary"]["failedCalls"], 0);
    assert_eq!(
        page1["payload"]["toolSummary"]["editedFiles"],
        json!(["src/lib.rs"])
    );
    assert_eq!(
        page1["payload"]["toolSummary"]["commands"][0]["command"],
        "cargo test"
    );

    let p1_text = page1["payload"]["lastReply"].as_str().unwrap().to_owned();
    let page2 = ask(
        &mut sock,
        json!({
            "type": "agent.worker.read.request",
            "token": token,
            "workerId": worker_id,
            "offset": 512,
            "maxChars": 2048
        }),
    )
    .await;
    assert_eq!(page2["payload"]["replyTruncated"], false);
    assert!(page2["payload"]["nextOffset"].is_null());
    let combined = format!(
        "{p1_text}{}",
        page2["payload"]["lastReply"].as_str().unwrap()
    );
    assert!(combined.starts_with("HEAD_PAGE_"));
    assert!(combined.ends_with("_TAIL_PAGE"));
    assert_eq!(
        combined.chars().count(),
        page1["payload"]["replyTotalChars"].as_u64().unwrap() as usize
    );

    fs::write(&parent_hold, "go").unwrap();
    wait_turn_done(&mut sock, &parent_id).await;
}

#[tokio::test]
async fn blocking_wait_returns_worker_result_and_consumes_inbox_without_double_wake() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-wait\"}}}}}}" ;;
            esac ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t-title\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t-title"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"mt","text":"Wait Title"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t-title","status":"completed"}}}}}}'
                continue
            fi
            printf '%s\n' "$line" >> "$LOG"
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            sleep 0.3
            printf 'wait-output\n' > wait_file.txt
            say '{{"method":"item/completed","params":{{"item":{{"type":"commandExecution","id":"cmd1","status":"completed","command":"echo checked","cwd":"/repo","exitCode":0,"aggregatedOutput":"checked"}}}}}}'
            say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"m1","text":"WAIT_RESULT_OK"}}}}}}'
            say '{{"method":"turn/completed","params":{{"turn":{{"id":"t1","status":"completed"}}}}}}' ;;
    esac
done
"#,
            codex_log.display()
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Init wait test"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let worker_id = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "notifyParent": true,
            "label": "wait-worker",
            "prompt": "Create wait_file.txt"
        }),
    )
    .await["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();

    let waited = ask(
        &mut sock,
        json!({
            "type": "agent.worker.wait.request",
            "token": token,
            "workerIds": [worker_id],
            "timeoutSecs": 15
        }),
    )
    .await;
    let payload = &waited["payload"];
    assert_eq!(payload["timedOut"], false);
    assert_eq!(payload["waitingOnHuman"], json!([]));
    assert_eq!(payload["stillRunning"], json!([]));
    assert!(payload["pendingInbox"].is_null());
    let completed = payload["completed"].as_array().unwrap();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0]["workerId"], worker_id);
    assert_eq!(completed[0]["lastReply"], "WAIT_RESULT_OK");
    assert_eq!(completed[0]["toolSummary"]["totalCalls"], 1);
    assert!(
        completed[0]["diffStat"]["files"]
            .as_array()
            .is_some_and(|files| files.iter().any(|f| f == "wait_file.txt")),
        "{completed:?}"
    );
    assert!(
        payload["next"].as_str().unwrap().contains("apply"),
        "{payload}"
    );

    tokio::time::sleep(Duration::from_millis(400)).await;
    let parent_log = fs::read_to_string(&claude_log).unwrap_or_default();
    assert!(
        !parent_log.contains("Aries Worker Results") && !parent_log.contains("WAIT_RESULT_OK"),
        "wait must consume inbox without double-waking parent: {parent_log}"
    );
}

#[tokio::test]
async fn blocking_wait_returns_immediately_when_worker_needs_human_approval() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    install_mock_claude(dir.path(), &claude_log);
    install(
        dir.path(),
        "codex",
        &format!(
            r#"#!/bin/sh
LOG="{}"
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() {{ printf '%s\n' "$1"; }}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{{\"id\":$id,\"result\":{{}}}}" ;;
        *'"method":"thread/start"'*)
            case "$line" in
                *'"ephemeral":true'*) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-ephemeral\"}}}}}}" ;;
                *) say "{{\"id\":$id,\"result\":{{\"thread\":{{\"id\":\"codex-wait-ask\"}}}}}}" ;;
            esac ;;
        *'"method":"skills/list"'*) say "{{\"id\":$id,\"result\":{{\"data\":[]}}}}" ;;
        *'"method":"turn/start"'*)
            if printf '%s' "$line" | grep -q '"threadId":"codex-ephemeral"'; then
                say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t-title\"}}}}}}"
                say '{{"method":"turn/started","params":{{"turn":{{"id":"t-title"}}}}}}'
                say '{{"method":"item/completed","params":{{"item":{{"type":"agentMessage","id":"mt","text":"Ask Title"}}}}}}'
                say '{{"method":"turn/completed","params":{{"turn":{{"id":"t-title","status":"completed"}}}}}}'
                continue
            fi
            printf '%s\n' "$line" >> "$LOG"
            say "{{\"id\":$id,\"result\":{{\"turn\":{{\"id\":\"t1\"}}}}}}"
            say '{{"method":"turn/started","params":{{"turn":{{"id":"t1"}}}}}}'
            sleep 0.2
            say '{{"id":801,"method":"item/commandExecution/requestApproval","params":{{"command":"git push origin main","cwd":"/repo","reason":"Needs approval"}}}}' ;;
    esac
done
"#,
            codex_log.display()
        ),
    );

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Init wait ask test"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let worker_id = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "modeId": "auto-review",
            "notifyParent": true,
            "label": "approval-worker",
            "prompt": "ASK_APPROVAL"
        }),
    )
    .await["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();

    let started = std::time::Instant::now();
    let waited = ask(
        &mut sock,
        json!({
            "type": "agent.worker.wait.request",
            "token": token,
            "workerIds": [worker_id],
            "timeoutSecs": 60
        }),
    )
    .await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(10),
        "wait should return immediately on human approval instead of hanging: {elapsed:?}"
    );
    let payload = &waited["payload"];
    assert_eq!(payload["timedOut"], false);
    assert_eq!(payload["completed"], json!([]));
    let waiting = payload["waitingOnHuman"].as_array().unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0]["workerId"], worker_id);
    assert_eq!(waiting[0]["phase"], "waiting_human");
    assert!(
        payload["next"].as_str().unwrap().contains("approval"),
        "{payload}"
    );
}

#[tokio::test]
async fn unapplied_agent_worktree_becomes_actionable_when_parent_finishes_without_applying() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = dir.path().join("claude.log");
    let codex_log = dir.path().join("codex.log");
    let wake_started = dir.path().join("wake.started");
    let wake_release = dir.path().join("wake.release");
    install(
        dir.path(),
        "claude",
        &format!(
            r#"#!/bin/sh
LOG="{log}"
STARTED="{started}"
RELEASE="{release}"
say() {{ printf '%s\n' "$1"; }}
say '{{"type":"system","subtype":"init","session_id":"c-unapplied"}}'
while IFS= read -r line; do
    case "$line" in
        *'"type":"control_request"'*)
            rid=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"$rid\",\"response\":{{}}}}}}"
            ;;
        *'"type":"user"'*)
            printf '%s\n' "$line" >> "$LOG"
            if printf '%s' "$line" | grep -q "Aries Worker Results"; then
                touch "$STARTED"
                i=0
                while [ ! -f "$RELEASE" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Summarized without applying."}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-unapplied"}}'
            else
                say '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Parent ready."}}]}}}}'
                say '{{"type":"result","subtype":"success","session_id":"c-unapplied"}}'
            fi ;;
    esac
done
"#,
            log = claude_log.display(),
            started = wake_started.display(),
            release = wake_release.display(),
        ),
    );
    install_mock_codex(dir.path(), &codex_log);

    let svc = Service(dir);
    svc.start();
    let mut sock = svc.connect().await;
    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Init unapplied test"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;
    let state_json: Value =
        serde_json::from_slice(&fs::read(svc.0.path().join("state.json")).unwrap()).unwrap();
    let token = state_json["agents"][&parent_id]["agentToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let worker_id = ask(
        &mut sock,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "to": "codex",
            "role": "worker",
            "isolation": "worktree",
            "notifyParent": true,
            "label": "unapplied-worker",
            "prompt": "Edit worker1"
        }),
    )
    .await["payload"]["workerId"]
        .as_str()
        .unwrap()
        .to_owned();

    let start_deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    while !wake_started.exists() {
        assert!(tokio::time::Instant::now() < start_deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let log_during = fs::read_to_string(&claude_log).unwrap_or_default();
    assert!(
        log_during.contains("Unapplied changes exist in isolated worker worktree(s)"),
        "wake envelope must remind parent about unapplied worktree changes: {log_during}"
    );

    let during = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_id}),
    )
    .await;
    assert_eq!(
        during["payload"]["agent"]["workerState"]["deliverable"]["owner"],
        "agent"
    );
    assert_eq!(
        during["payload"]["agent"]["workerState"]["deliverable"]["actionable"],
        false
    );

    fs::write(&wake_release, "go").unwrap();
    wait_turn_done(&mut sock, &parent_id).await;

    let after = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_id}),
    )
    .await;
    assert_eq!(
        after["payload"]["agent"]["workerState"]["deliverable"]["kind"],
        "worktree"
    );
    assert_eq!(
        after["payload"]["agent"]["workerState"]["deliverable"]["owner"],
        "agent"
    );
    assert_eq!(
        after["payload"]["agent"]["workerState"]["deliverable"]["actionable"],
        true
    );

    let applied = ask(
        &mut sock,
        json!({"type": "agent.worker.apply.request", "workerId": worker_id}),
    )
    .await;
    assert_eq!(applied["payload"]["applied"], true);
    assert!(repo_dir.join("worker1.txt").is_file());
    let settled = ask(
        &mut sock,
        json!({"type": "fetch_agent_request", "agentId": worker_id}),
    )
    .await;
    assert_eq!(
        settled["payload"]["agent"]["workerState"]["deliverable"]["actionable"],
        false
    );
}

#[tokio::test]
async fn turn_subagents_rpc_timeline_pagination_origin_turn_key_and_live_ws_updates() {
    let svc = Service(tempfile::tempdir().unwrap());
    let repo_dir = svc.0.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    init_git_repo(&repo_dir);

    let claude_log = svc.0.path().join("claude.log");
    let codex_log = svc.0.path().join("codex.log");
    install_mock_claude(svc.0.path(), &claude_log);
    install_mock_codex(svc.0.path(), &codex_log);

    fs::write(
        svc.0.path().join("config.json"),
        json!({
            "providers": {
                "claude": {"enabled": true},
                "codex": {"enabled": true}
            },
            "orchestration": {"enabled": true}
        })
        .to_string(),
    )
    .unwrap();

    svc.start();
    let mut sock = svc.connect().await;

    let created = ask(
        &mut sock,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": repo_dir.display().to_string()},
            "agent": {"config": {"provider": "claude", "modeId": "auto"}, "initialPrompt": "Initial goal"}
        }),
    )
    .await;
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_turn_done(&mut sock, &parent_id).await;

    let send_resp = ask(
        &mut sock,
        json!({
            "type": "send_agent_message_request",
            "agentId": parent_id,
            "messageId": "msg-turn-2",
            "text": "DELEGATE_COHORT",
        }),
    )
    .await;
    assert_eq!(
        send_resp["type"], "send_agent_message_response",
        "{send_resp}"
    );

    let mut updates: Vec<Value> = Vec::new();
    let mut saw_settled = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = read_timeout(&mut sock, remaining).await;
        if frame.pointer("/message/type").and_then(Value::as_str)
            == Some("agent.turn_subagents.update")
            && frame
                .pointer("/message/payload/parentAgentId")
                .and_then(Value::as_str)
                == Some(parent_id.as_str())
        {
            let payload = frame["message"]["payload"].clone();
            let is_settled = payload.pointer("/live/phase").and_then(Value::as_str)
                == Some("settled")
                && payload
                    .pointer("/turns/u:msg-turn-2/entries")
                    .and_then(Value::as_array)
                    .is_some_and(|entries| entries.len() == 2);
            updates.push(payload);
            if is_settled {
                saw_settled = true;
                break;
            }
        }
    }
    assert!(
        saw_settled,
        "expected settled agent.turn_subagents.update for u:msg-turn-2, got: {updates:?}"
    );
    assert!(
        updates.len() >= 2,
        "expected multiple live updates: {updates:?}"
    );

    let mut prev_rev = 0u64;
    let mut saw_active = false;
    for update in &updates {
        let rev = update["revision"].as_u64().unwrap();
        assert!(rev > prev_rev, "non-monotonic revision {rev} <= {prev_rev}");
        prev_rev = rev;
        if update.pointer("/live/phase").and_then(Value::as_str) == Some("active") {
            saw_active = true;
        }
    }
    assert!(saw_active, "expected active phase update in {updates:?}");

    let fetched = ask(
        &mut sock,
        json!({
            "type": "agent.turn_subagents.get.request",
            "agentId": parent_id,
        }),
    )
    .await;
    assert_eq!(
        fetched["type"], "agent.turn_subagents.get.response",
        "{fetched}"
    );
    let snapshot = &fetched["payload"]["turnSubagents"];
    assert_eq!(snapshot["parentAgentId"], parent_id);
    assert_eq!(snapshot["revision"], prev_rev);
    assert_eq!(snapshot["live"]["phase"], "settled");
    let entries = snapshot["turns"]["u:msg-turn-2"]["entries"]
        .as_array()
        .unwrap();
    assert_eq!(entries.len(), 2, "{snapshot}");
    let worker_ids: Vec<&str> = entries
        .iter()
        .filter_map(|e| e["childId"].as_str())
        .collect();
    assert_eq!(worker_ids.len(), 2, "{entries:?}");

    for wid in &worker_ids {
        let worker = ask(
            &mut sock,
            json!({"type": "fetch_agent_request", "agentId": wid}),
        )
        .await;
        assert_eq!(
            worker["payload"]["agent"]["lineage"]["originTurnKey"], "u:msg-turn-2",
            "{worker}"
        );
    }

    let tail_page = ask(
        &mut sock,
        json!({
            "type": "fetch_agent_timeline_request",
            "agentId": parent_id,
            "direction": "tail",
            "limit": 2,
            "brief": true,
        }),
    )
    .await;
    assert_eq!(
        tail_page["type"], "fetch_agent_timeline_response",
        "{tail_page}"
    );
    assert_eq!(tail_page["payload"]["leadingTurnKey"], "u:msg-turn-2");
    assert_eq!(tail_page["payload"]["turnSubagents"]["revision"], prev_rev);
    assert_eq!(
        tail_page["payload"]["turnSubagents"]["turns"]["u:msg-turn-2"]["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
