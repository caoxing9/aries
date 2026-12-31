use crate::harness::{Service, Socket, ask_with_timeout, connect_ws, install, read_timeout, send};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tokio_tungstenite::tungstenite::Message;

trait SessionService {
    fn cli(&self, action: &str);
    fn cli_with_env(&self, action: &str, environment: &[(&str, &str)]);
    async fn connect(&self, authorized: bool) -> Socket;
}

impl SessionService for Service {
    fn cli(&self, action: &str) {
        self.cli_with_env(action, &[]);
    }

    fn cli_with_env(&self, action: &str, environment: &[(&str, &str)]) {
        let result = self
            .daemon_cmd(action, &[Path::new("/usr/bin"), Path::new("/bin")])
            .envs(environment.iter().copied())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    async fn connect(&self, authorized: bool) -> Socket {
        let mut socket = connect_ws(self.0.path()).await;
        let token = if authorized {
            self.local_credential()
        } else {
            "invalid".into()
        };
        send(
            &mut socket,
            json!({"type":"hello","protocolVersion":1,"auth":{"kind":"localCredential","token":token}}),
        )
        .await;
        let reply = read(&mut socket).await;
        if authorized {
            assert_eq!(
                reply.pointer("/message/payload/status").unwrap(),
                "server_info"
            );
        } else {
            assert_eq!(reply["type"], "hello.rejected");
        }
        socket
    }
}

static PATIENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(30);

fn patience() -> Duration {
    Duration::from_secs(PATIENCE.load(std::sync::atomic::Ordering::Relaxed))
}

async fn read(socket: &mut Socket) -> Value {
    read_timeout(socket, patience()).await
}

/// Where the manifest of `folder` goes, `kind` an `integration` or a
/// `plugin`: the folder it is kept in is made.
fn manifest(folder: &Path, kind: &str) -> PathBuf {
    let kept = folder.join(".aries-plugin");
    fs::create_dir_all(&kept).unwrap();
    kept.join(format!("{kind}.json"))
}

/// A row's item without when it was written, to compare with what it says.
fn without_time(item: &Value) -> Value {
    let mut item = item.clone();
    if let Some(item) = item.as_object_mut() {
        item.remove("at");
    }
    item
}

async fn ask(socket: &mut Socket, request: Value) -> Value {
    ask_with_timeout(socket, request, patience()).await
}

/// A `codex` that is its app server for one conversation: a thread
/// `session-123`, and for each turn a reply written in two pieces.
fn install_provider(dir: &Path) {
    install(
        dir,
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-123\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"thread/resume"'*)
            case "$line" in *'"threadId":"session-123"'*) ;; *) exit 3 ;; esac
            say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-123\"}}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"turn-1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"turn-1"}}}'
            say '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"m1","text":""}}}'
            say '{"method":"item/agentMessage/delta","params":{"itemId":"m1","delta":"re"}}'
            say '{"method":"item/agentMessage/delta","params":{"itemId":"m1","delta":"ply"}}'
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m1","text":"reply"}}}'
            say '{"method":"thread/tokenUsage/updated","params":{"tokenUsage":{"last":{"totalTokens":42},"modelContextWindow":1000}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}' ;;
    esac
done
"#,
    );
}

/// Reads until the turn underway completes; a failed one fails the test.
async fn finished(socket: &mut Socket) {
    until(socket, "turn_completed").await;
}

/// Reads until the agent's stream says `wanted`, and answers that event.
async fn until(socket: &mut Socket, wanted: &str) -> Value {
    loop {
        let frame = read(socket).await;
        let event = &frame["message"]["payload"]["event"];
        if let Some(kind) = event["type"].as_str() {
            assert_ne!(kind, "turn_failed", "{frame}");
            if kind == wanted {
                return event.clone();
            }
        }
    }
}

#[tokio::test]
async fn claude_runs_on_its_own_login_unless_its_provider_names_an_endpoint() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
set -eu
test -z "${ANTHROPIC_MODEL:-}${ANTHROPIC_API_KEY:-}${CLAUDECODE:-}${CLAUDE_CODE_CHILD_SESSION:-}"
test "${CLAUDE_CONFIG_DIR:-}" = /kept
case "${ANTHROPIC_BASE_URL:-}|${ANTHROPIC_AUTH_TOKEN:-}" in
    '|'|'https://explicit.invalid|explicit-token') ;;
    *) exit 3 ;;
esac
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        printf '%s\n' "${ANTHROPIC_BASE_URL:-native}" >> routes
        echo '{"type":"result","is_error":false}' ;;
    esac
done
"#,
    );
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"gateway":{"extends":"claude","env":{
            "ANTHROPIC_BASE_URL":"https://explicit.invalid","ANTHROPIC_AUTH_TOKEN":"explicit-token"
        }}}})
        .to_string(),
    )
    .unwrap();
    // As a service started from inside an agent's session is: that
    // session's endpoint, token and marks all around it.
    service.cli_with_env(
        "start",
        &[
            ("ANTHROPIC_BASE_URL", "https://inherited.invalid"),
            ("ANTHROPIC_AUTH_TOKEN", "inherited-token"),
            ("ANTHROPIC_API_KEY", "inherited-key"),
            ("ANTHROPIC_MODEL", "inherited-model"),
            ("CLAUDECODE", "1"),
            ("CLAUDE_CODE_CHILD_SESSION", "1"),
            ("CLAUDE_CONFIG_DIR", "/kept"),
        ],
    );
    let mut socket = service.connect(true).await;
    for provider in ["claude", "gateway"] {
        let response = ask(
            &mut socket,
            json!({"type":"workspace.create.request",
            "source":{"kind":"directory","path":service.0.path()},
            "agent":{"config":{"provider":provider},"initialPrompt":"hi"}}),
        )
        .await;
        assert_eq!(response["type"], "workspace.create.response");
        finished(&mut socket).await;
    }
    assert_eq!(
        fs::read_to_string(service.0.path().join("routes")).unwrap(),
        "native\nhttps://explicit.invalid\n"
    );
}

#[tokio::test]
async fn every_agent_gets_the_user_s_variables_a_secret_never_told_to_a_client() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
printf '%s|%s|%s\n' "${PLAIN:-}" "${TOKEN:-}" "${FROM_OP:-}" >> seen
printf '%s\n' "$*" >> args
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*) echo '{"type":"result","is_error":false}' ;; esac
done
"#,
    );
    // 1Password's CLI, as far as a read goes.
    install(
        service.0.path(),
        "op",
        r#"#!/bin/sh
for a; do last=$a; done
case "$last" in op://Teable/SigNoz/credential) printf 'from-1password' ;; *) exit 1 ;; esac
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    for (name, value, secret) in [
        ("PLAIN", "hello", false),
        ("TOKEN", "s3cr3t", true),
        ("FROM_OP", "op://Teable/SigNoz/credential", true),
    ] {
        let set = ask(
            &mut socket,
            json!({"type":"env/set","name":name,"value":value,"secret":secret}),
        )
        .await;
        assert_eq!(set["type"], "env/set/response", "{set}");
    }
    let refused = ask(
        &mut socket,
        json!({"type":"env/set","name":"ANTHROPIC_API_KEY","value":"x"}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error");
    let listed = ask(&mut socket, json!({"type":"env/list"})).await;
    assert!(!listed.to_string().contains("s3cr3t"), "{listed}");
    assert!(!listed.to_string().contains("from-1password"), "{listed}");
    let check = ask(&mut socket, json!({"type":"env/check","name":"FROM_OP"})).await;
    assert_eq!(check["payload"]["ok"], true, "{check}");
    assert!(!check.to_string().contains("from-1password"));
    // Nor is it in what any client may read of the config.
    let config = ask(&mut socket, json!({"type":"get_daemon_config_request"})).await;
    assert!(!config.to_string().contains("s3cr3t"));

    let response = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"hi"}}),
    )
    .await;
    assert_eq!(response["type"], "workspace.create.response");
    finished(&mut socket).await;
    assert_eq!(
        fs::read_to_string(service.0.path().join("seen")).unwrap(),
        "hello|s3cr3t|from-1password\n"
    );
    // Told their names, never their values.
    let args = fs::read_to_string(service.0.path().join("args")).unwrap();
    assert!(args.contains("PLAIN, TOKEN, FROM_OP"), "{args}");
    assert!(
        !args.contains("s3cr3t") && !args.contains("from-1password"),
        "{args}"
    );
}

/// A `claude` that writes a reply as it goes, asks before running a
/// command, and runs it or not by the answer.
const ASKING_CLAUDE: &str = r#"#!/bin/sh
printf '%s\n' "$*" >> args
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    case "$line" in
        *'"type":"user"'*)
            say '{"type":"system","subtype":"session_state_changed","state":"running"}'
            say '{"type":"system","subtype":"init","session_id":"claude-session","permissionMode":"acceptEdits"}'
            say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"msg1"}}}'
            say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_start","content_block":{"type":"text"}}}'
            say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}'
            say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}'
            say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"tool1","name":"Bash","input":{}}}}'
            say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg1","model":"m","content":[{"type":"text","text":"Hello"},{"type":"tool_use","id":"tool1","name":"Bash","input":{"command":"ls"}}],"usage":{"input_tokens":10,"output_tokens":5}}}'
            say '{"type":"control_request","request_id":"ask1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"tool_use_id":"tool1"}}' ;;
        *'"request_id":"ask1"'*)
            case "$line" in *'"behavior":"allow"'*) out=files; bad=false ;; *) out=refused; bad=true ;; esac
            say "{\"type\":\"user\",\"parent_tool_use_id\":null,\"message\":{\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"tool1\",\"content\":\"$out\",\"is_error\":$bad}]}}"
            say '{"type":"result","is_error":false,"total_cost_usd":0.5,"modelUsage":{"m":{"contextWindow":200}}}'
            say '{"type":"system","subtype":"session_state_changed","state":"idle"}' ;;
    esac
done
"#;

#[tokio::test]
async fn a_turn_streams_asks_before_a_command_and_keeps_what_happened() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "claude", ASKING_CLAUDE);
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude","modeId":"acceptEdits","model":"opus","featureValues":{"x":true}},
            "initialPrompt":"go"}})).await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let agent = created["payload"]["agent"].clone();
    assert_eq!(agent["currentModeId"], "acceptEdits");
    assert_eq!(agent["availableModes"].as_array().unwrap().len(), 5);
    send(&mut socket, json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent["id"]],"requestId":"s"}})).await;

    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(asked["request"]["name"], "Bash");
    let waiting = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent["id"]}),
    )
    .await;
    let waiting = &waiting["payload"]["agent"];
    assert_eq!(
        (&waiting["status"], &waiting["attentionReason"]),
        (&json!("running"), &json!("permission"))
    );
    assert_eq!(waiting["pendingPermissions"][0]["input"]["command"], "ls");
    let live = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    let rows = live["payload"]["entries"].as_array().unwrap();
    // A reply says when it began to be written.
    assert!(rows[1]["item"]["at"].is_string(), "{live}");
    assert_eq!(
        without_time(&rows[1]["item"]),
        json!({"type":"assistant_message","text":"Hello"})
    );
    assert_eq!(
        (&rows[1]["seqStart"], &rows[1]["seqEnd"]),
        (&json!(2), &json!(3))
    );
    assert_eq!(rows[2]["item"]["status"], "running");
    // Shown as it began to be written, then whole in the same row.
    assert_eq!(rows.len(), 3, "{live}");
    assert_eq!(rows[2]["item"]["detail"]["command"], "ls");

    // A client answers under the permission's own id.
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent["id"],
        "requestId":waiting["pendingPermissions"][0]["id"],"response":{"behavior":"allow"}}}),
    )
    .await;
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "{timeline}");
    assert_eq!(
        rows[2]["item"]["detail"],
        json!({"type":"shell","command":"ls","output":"files"})
    );
    assert_eq!(rows[2]["item"]["status"], "completed");
    let done = &timeline["payload"]["agent"];
    assert_eq!(
        (&done["status"], &done["attentionReason"]),
        (&json!("idle"), &json!("finished"))
    );
    assert_eq!(done["pendingPermissions"], json!([]));
    assert_eq!(done["persistence"]["sessionId"], "claude-session");
    assert_eq!(
        done["lastUsage"],
        json!({"contextWindowUsedTokens":15,"contextWindowMaxTokens":200,"totalCostUsd":0.5})
    );
    let args = fs::read_to_string(service.0.path().join("args")).unwrap();
    assert!(
        args.contains("--permission-mode acceptEdits") && args.contains("--model opus"),
        "{args}"
    );
    assert!(!args.contains("--resume"), "{args}");

    let refused = ask(
        &mut socket,
        json!({"type":"set_agent_mode_request","agentId":agent["id"],"modeId":"full-access"}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error");
    let planned = ask(
        &mut socket,
        json!({"type":"set_agent_mode_request","agentId":agent["id"],"modeId":"plan"}),
    )
    .await;
    assert_eq!(planned["payload"]["agent"]["currentModeId"], "plan");

    // The next service resumes the conversation Claude Code kept, in
    // the mode the agent was left in.
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    let sent = ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent["id"],"text":"again","messageId":"m2"})).await;
    // (The call shown as it began to be written was an event too.)
    assert_eq!(sent["payload"]["seq"], 7, "{sent}");
    let asked = until(&mut socket, "permission_requested").await;
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent["id"],
        "requestId":asked["request"]["id"],"response":{"behavior":"deny","message":"no"}}}),
    )
    .await;
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    // The stand-in gives every call the same id, so this is that row.
    let call = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["item"]["callId"] == "tool1")
        .unwrap();
    assert_eq!(
        (&call["item"]["status"], &call["item"]["error"]),
        (&json!("failed"), &json!("refused"))
    );
    let args = fs::read_to_string(service.0.path().join("args")).unwrap();
    let resumed = args.lines().last().unwrap();
    assert!(
        resumed.contains("--resume claude-session") && resumed.contains("--permission-mode plan"),
        "{args}"
    );
}

/// A `claude` that says what commands it has, starts an agent of its
/// own, and asks before a command with a rule on offer to keep.
const DELEGATING_CLAUDE: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    case "$line" in
        *'"subtype":"initialize"'*)
            id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{\"commands\":[{\"name\":\"review\",\"description\":\"Review a change\",\"argumentHint\":\"<pr>\"}]}}}" ;;
        *'"type":"user"'*)
            say '{"type":"system","subtype":"session_state_changed","state":"running"}'
            say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","content":[{"type":"tool_use","id":"task1","name":"Task","input":{"description":"Look around","subagent_type":"Explore","prompt":"look"}}]}}'
            say '{"type":"assistant","parent_tool_use_id":"task1","message":{"id":"s1","content":[{"type":"text","text":"Searching"},{"type":"tool_use","id":"sub1","name":"Bash","input":{"command":"ls"}}]}}'
            say '{"type":"user","parent_tool_use_id":"task1","message":{"content":[{"type":"tool_result","tool_use_id":"sub1","content":"found"}]}}'
            say '{"type":"control_request","request_id":"ask1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"make"},"permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"make"}],"behavior":"allow","destination":"localSettings"}]}}' ;;
        *'"request_id":"ask1"'*)
            case "$line" in *'"updatedPermissions":[{'*) : > kept-rule ;; esac
            say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"task1","content":"all found"}]}}'
            say '{"type":"result","is_error":false}'
            say '{"type":"system","subtype":"session_state_changed","state":"idle"}' ;;
    esac
done
"#;

/// A `claude` that asks a question each turn and keeps what it was
/// answered, in `answer-<turn>`.
const QUESTIONING_CLAUDE: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
n=0
while IFS= read -r line; do
    case "$line" in
        *'"subtype":"initialize"'*)
            id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{}}}" ;;
        *'"type":"user"'*)
            n=$((n + 1))
            say '{"type":"system","subtype":"session_state_changed","state":"running"}'
            say "{\"type\":\"control_request\",\"request_id\":\"ask$n\",\"request\":{\"subtype\":\"can_use_tool\",\"tool_name\":\"AskUserQuestion\",\"input\":{\"questions\":[{\"header\":\"Env\",\"question\":\"Which environment?\",\"options\":[{\"label\":\"Staging\",\"description\":\"Safe\"},{\"label\":\"Prod\",\"description\":\"Live\"}],\"multiSelect\":false}]}}}" ;;
        *'"request_id":"ask'*)
            printf '%s\n' "$line" > "answer-$n"
            say '{"type":"result","is_error":false}'
            say '{"type":"system","subtype":"session_state_changed","state":"idle"}' ;;
    esac
done
"#;

#[tokio::test]
async fn a_question_no_one_answers_lets_the_agent_go_on() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "claude", QUESTIONING_CLAUDE);
    service.cli_with_env("start", &[("ARIES_QUESTION_GRACE_MS", "1500")]);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},"agent":{"config":{"provider":"claude"}}})).await;
    let agent = created["payload"]["agent"]["id"].clone();

    // Unanswered, it is let go: the agent is told to go on by itself.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"one"}),
    )
    .await;
    let asked = until(&mut socket, "permission_requested").await;
    assert!(asked["request"]["autoResolveAt"].is_i64(), "{asked}");
    finished(&mut socket).await;
    let told = fs::read_to_string(service.0.path().join("answer-1")).unwrap();
    assert!(
        told.contains(r#""behavior":"deny""#) && told.contains("did not answer"),
        "{told}"
    );

    // Once someone starts on an answer, it waits for them.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"two"}),
    )
    .await;
    let asked = until(&mut socket, "permission_requested").await;
    let id = asked["request"]["id"].clone();
    // As a client says it, with no answer waited for (`requestId` is the question's).
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_snooze",
        "agentId":agent,"requestId":id}}),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
    assert!(!service.0.path().join("answer-2").exists());
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let pending = &timeline["payload"]["agent"]["pendingPermissions"];
    assert_eq!(pending[0]["id"], id, "{timeline}");
    assert!(pending[0]["autoResolveAt"].is_null(), "{timeline}");
    send(&mut socket, json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
        "requestId":id,"response":{"behavior":"allow","updatedInput":{"answers":{"Env":"Staging"}}}}})).await;
    finished(&mut socket).await;
    let told = fs::read_to_string(service.0.path().join("answer-2")).unwrap();
    assert!(told.contains(r#""behavior":"allow""#), "{told}");
}

#[tokio::test]
async fn codex_explains_an_approval_interruption_once_and_keeps_the_turn_canceled() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "codex",
        r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
n=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"main\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            n=$((n+1))
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t$n\"}}}"
            say "{\"method\":\"turn/started\",\"params\":{\"turn\":{\"id\":\"t$n\"}}}"
            if [ "$n" = 1 ]; then
                say '{"method":"item/started","params":{"item":{"type":"mcpToolCall","id":"tool","server":"github","tool":"resolve_review_thread"}}}'
                say '{"method":"guardianWarning","params":{"threadId":"main","message":"Denied"}}'
                say '{"method":"item/autoApprovalReview/completed","params":{"threadId":"main","turnId":"t1","review":{"status":"denied","rationale":"Only comments were authorized."}}}'
                say '{"method":"guardianWarning","params":{"threadId":"main","message":"Stopped after repeated denials."}}'
                say '{"method":"turn/completed","params":{"turn":{"id":"t1","status":"interrupted","error":null}}}'
            elif [ "$n" = 2 ]; then
                say '{"method":"guardianWarning","params":{"threadId":"child","message":"Unrelated"}}'
                say '{"method":"item/autoApprovalReview/completed","params":{"threadId":"main","turnId":"t1","review":{"status":"denied","rationale":"Stale"}}}'
                say '{"method":"turn/completed","params":{"turn":{"id":"t2","status":"interrupted","error":null}}}'
            else
                say '{"method":"guardianWarning","params":{"threadId":"main","message":"Earlier denial"}}'
                say '{"method":"item/started","params":{"item":{"type":"mcpToolCall","id":"pending","server":"github","tool":"get_pr_info"}}}'
            fi ;;
        *'"method":"turn/interrupt"'*)
            say '{"method":"turn/completed","params":{"turn":{"id":"t3","status":"interrupted","error":{"message":"User canceled"}}}}' ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},"agent":{"config":{"provider":"codex"}}})).await;
    let agent = &created["payload"]["agent"]["id"];
    for text in ["review", "next", "stop"] {
        ask(
            &mut socket,
            json!({"type":"send_agent_message_request","agentId":agent,"text":text}),
        )
        .await;
        if text == "stop" {
            loop {
                let frame = read(&mut socket).await;
                if frame["message"]["payload"]["event"]["item"]["callId"] == "pending" {
                    break;
                }
            }
            ask(
                &mut socket,
                json!({"type":"cancel_agent_request","agentId":agent}),
            )
            .await;
        }
        until(&mut socket, "turn_canceled").await;
    }
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    let errors: Vec<_> = rows
        .iter()
        .map(|row| &row["item"])
        .filter(|item| item["type"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{rows:?}");
    assert_eq!(
        errors[0]["message"],
        "Stopped after repeated denials.\nOnly comments were authorized."
    );
    assert!(
        rows.iter()
            .any(|row| row["item"]["callId"] == "tool" && row["item"]["status"] == "canceled")
    );
}

#[tokio::test]
async fn codex_s_question_that_need_not_block_goes_on_unanswered() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-123\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"turn-1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"turn-1"}}}'
            say '{"id":900,"method":"item/tool/requestUserInput","params":{"threadId":"session-123","turnId":"turn-1","itemId":"q1","isBlocking":false,"questions":[{"id":"env","header":"Env","question":"Which environment?","options":[{"label":"Staging","description":"Safe"}]}]}}' ;;
        *'"id":900'*)
            printf '%s\n' "$line" > answered
            say '{"method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}' ;;
    esac
done
"#,
    );
    service.cli_with_env("start", &[("ARIES_QUESTION_GRACE_MS", "500")]);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},"agent":{"config":{"provider":"codex"}}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"go"}),
    )
    .await;
    let asked = until(&mut socket, "permission_requested").await;
    assert!(asked["request"]["autoResolveAt"].is_i64(), "{asked}");
    finished(&mut socket).await;
    // As Codex's own client does: no answers, and Codex goes on by itself.
    let told = fs::read_to_string(service.0.path().join("answered")).unwrap();
    assert!(told.contains(r#""result":{"answers":{}}"#), "{told}");
}

/// A `grok` that asks a question by its ACP extension each turn and
/// keeps the answer it got, in `grok-answers`.
const QUESTIONING_GROK: &str = r#"#!/bin/sh
case "$1" in --version) echo "grok 1.0.112 (test) [stable]"; exit 0 ;; acp) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"id":900'*'"result"'*)
            printf '%s\n' "$line" >> grok-answers
            say "{\"jsonrpc\":\"2.0\",\"id\":$prompt,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{\"loadSession\":true}}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"grok-q\",\"modes\":{\"currentModeId\":\"default\",\"availableModes\":[{\"id\":\"default\",\"name\":\"Default\"}]}}}" ;;
        *'"method":"session/prompt"'*)
            prompt=$id
            say '{"jsonrpc":"2.0","id":900,"method":"_x.ai/ask_user_question","params":{"sessionId":"grok-q","toolCallId":"c1","questions":[{"question":"Which color?","options":[{"label":"Red","description":"Warm"},{"label":"Blue","description":"Cool"}],"multiSelect":null}],"mode":"default"}}' ;;
        *'"method"'*)
            [ -n "$id" ] && say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
    esac
done
"#;

#[tokio::test]
async fn grok_s_questions_are_shown_answered_and_go_on_unanswered() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "grok", QUESTIONING_GROK);
    service.cli_with_env("start", &[("ARIES_QUESTION_GRACE_MS", "1500")]);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},"agent":{"config":{"provider":"grok"}}})).await;
    let agent = created["payload"]["agent"]["id"].clone();

    // Shown as a question; answered under the question as asked.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"one"}),
    )
    .await;
    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(asked["request"]["kind"], "question", "{asked}");
    assert_eq!(
        asked["request"]["input"]["questions"][0]["options"][1]["label"], "Blue",
        "{asked}"
    );
    assert!(asked["request"]["autoResolveAt"].is_i64(), "{asked}");
    send(&mut socket, json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
        "requestId":asked["request"]["id"],"response":{"behavior":"allow","updatedInput":{"answers":{"Which color?":"Blue"}}}}})).await;
    finished(&mut socket).await;

    // Unanswered, Grok Build is told the user declined, and goes on by its own judgment.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"two"}),
    )
    .await;
    until(&mut socket, "permission_requested").await;
    finished(&mut socket).await;

    let answers = fs::read_to_string(service.0.path().join("grok-answers")).unwrap();
    let answers: Vec<_> = answers.lines().collect();
    assert!(
        answers[0].contains(r#""outcome":"accepted""#)
            && answers[0].contains(r#""answers":{"Which color?":"Blue"}"#),
        "{answers:?}"
    );
    assert!(
        answers[1].contains(r#""result":{"outcome":"cancelled"}"#),
        "{answers:?}"
    );
}

#[tokio::test]
async fn an_agent_s_own_agents_commands_and_kept_rules() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "claude", DELEGATING_CLAUDE);
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},"agent":{"config":{"provider":"claude"}}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    // Asked of the CLI itself, with no conversation started.
    let commands = ask(
        &mut socket,
        json!({"type":"list_commands_request","agentId":agent}),
    )
    .await;
    assert_eq!(
        commands["payload"]["commands"],
        json!([{"name":"review","description":"Review a change","argumentHint":"<pr>"}]),
        "{commands}"
    );
    // A new conversation's, by its provider and folder, answered as its key's.
    let draft = ask(
        &mut socket,
        json!({"type":"list_commands_request","agentId":"draft:claude","provider":"claude","cwd":service.0.path()}),
    )
    .await;
    assert_eq!(draft["payload"]["agentId"], "draft:claude", "{draft}");
    assert_eq!(
        draft["payload"]["commands"], commands["payload"]["commands"],
        "{draft}"
    );

    let sent = ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"go"}),
    )
    .await;
    let message_id = sent["payload"]["messageId"].as_str().unwrap();
    let asked = until(&mut socket, "permission_requested").await;
    let actions: Vec<_> = asked["request"]["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|action| action["id"].clone())
        .collect();
    assert_eq!(actions, ["allow", "allow_always", "deny"]);
    send(&mut socket, json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
        "requestId":asked["request"]["id"],"response":{"behavior":"allow","selectedActionId":"allow_always"}}})).await;
    finished(&mut socket).await;
    assert!(service.0.path().join("kept-rule").exists());

    let started = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.list.request","parentAgentId":agent}),
    )
    .await;
    assert_eq!(
        started["payload"]["subagents"],
        json!([{"id":"task1","parentAgentId":agent,
        "status":"completed","title":"Look around","subtitle":"Explore",
        "originTurnKey":format!("u:{message_id}")}]),
        "{started}"
    );
    let theirs = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.timeline.get.request",
        "parentAgentId":agent,"subagentId":"task1","direction":"tail","limit":300}),
    )
    .await;
    let rows = theirs["payload"]["rows"].as_array().unwrap();
    assert_eq!(
        rows[0]["item"],
        json!({"type":"assistant_message","text":"Searching"}),
        "{theirs}"
    );
    assert_eq!(
        (
            &rows[1]["item"]["status"],
            &rows[1]["item"]["detail"]["output"]
        ),
        (&json!("completed"), &json!("found"))
    );
    // Here, only the call that started it.
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "{timeline}");
    assert_eq!(
        (
            &rows[1]["item"]["detail"]["type"],
            &rows[1]["item"]["status"]
        ),
        (&json!("sub_agent"), &json!("completed"))
    );

    let removed = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.delete.request","parentAgentId":agent,"subagentId":"task1"}),
    )
    .await;
    assert_eq!(
        removed["payload"]["deletedIds"],
        json!(["task1"]),
        "{removed}"
    );
    assert_eq!(removed["payload"]["remaining"], 0, "{removed}");

    let after = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.list.request","parentAgentId":agent}),
    )
    .await;
    assert_eq!(after["payload"]["subagents"], json!([]), "{after}");
}

/// A `codex` that cannot list its skills the first time it is asked
/// (`skills/list` fails, as on a Codex without it), and lists one after:
/// how often it was asked is kept beside it, in `skills-asked`.
const SKILLS_LATE_CODEX: &str = r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
dir=$(dirname "$0")
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"skills/list"'*)
            asked=$(( $(cat "$dir/skills-asked" 2>/dev/null || echo 0) + 1 ))
            printf '%s' "$asked" > "$dir/skills-asked"
            if [ "$asked" = 1 ]; then
                say "{\"id\":$id,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}"
            else
                say "{\"id\":$id,\"result\":{\"data\":[{\"cwd\":\"/w\",\"skills\":[{\"name\":\"tidy\",\"description\":\"Tidy up\",\"enabled\":true,\"path\":\"/s/tidy/SKILL.md\"}]}]}}"
            fi ;;
    esac
done
"#;

#[tokio::test]
async fn codex_s_skills_not_listed_are_asked_for_again_and_once_listed_kept() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "codex", SKILLS_LATE_CODEX);
    service.cli("start");
    let mut socket = service.connect(true).await;
    let request = json!({"type":"list_commands_request","agentId":"draft:codex","provider":"codex","cwd":service.0.path()});
    // Codex could not say its skills: the commands Aries does for it, for now.
    let first = ask(&mut socket, request.clone()).await;
    let names: Vec<_> = first["payload"]["commands"]
        .as_array()
        .unwrap()
        .iter()
        .map(|command| command["name"].clone())
        .collect();
    assert_eq!(
        names,
        [
            "compact",
            "review",
            "model",
            "permissions",
            "new",
            "resume",
            "status",
            "memory"
        ],
        "{first}"
    );
    // Not kept, so asked again: now with its skill.
    let second = ask(&mut socket, request.clone()).await;
    assert_eq!(
        second["payload"]["commands"].as_array().unwrap().last(),
        Some(
            &json!({"name":"tidy","description":"Tidy up","kind":"skill","path":"/s/tidy/SKILL.md"})
        ),
        "{second}"
    );
    // Whole, so kept: answered without asking Codex a third time.
    let third = ask(&mut socket, request).await;
    assert_eq!(third["payload"]["commands"], second["payload"]["commands"]);
    assert_eq!(
        fs::read_to_string(service.0.path().join("skills-asked")).unwrap(),
        "2"
    );
}

/// A `codex` with no skills when a thread opens and one, `tidy`, once
/// they are read anew from disk (`forceReload`): a skill put in since.
/// Each turn's request is kept beside it, in `asked`.
const SKILL_PUT_IN_CODEX: &str = r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
dir=$(dirname "$0")
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-123\"}}}" ;;
        *'"method":"skills/list"'*'"forceReload":true'*)
            say "{\"id\":$id,\"result\":{\"data\":[{\"cwd\":\"/w\",\"skills\":[{\"name\":\"tidy\",\"description\":\"Tidy up\",\"enabled\":true,\"path\":\"/s/tidy/SKILL.md\"}]}]}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            printf '%s\n' "$line" >> "$dir/asked"
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"turn-1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"turn-1"}}}'
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m1","text":"tidied"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}' ;;
    esac
done
"#;

#[tokio::test]
async fn a_skill_put_in_since_the_conversation_opened_goes_as_a_skill() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "codex", SKILL_PUT_IN_CODEX);
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"/tidy the desk","clientMessageId":"m1"}})).await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    finished(&mut socket).await;
    let asked = fs::read_to_string(service.0.path().join("asked")).unwrap();
    let turn: Value = serde_json::from_str(asked.lines().next().unwrap()).unwrap();
    assert_eq!(
        turn["params"]["input"],
        json!([{"type":"text","text":"$tidy the desk","text_elements":[]},
            {"type":"skill","name":"tidy","path":"/s/tidy/SKILL.md"}]),
        "{turn}"
    );
}

#[tokio::test]
async fn stop_asked_twice_ends_a_turn_that_would_not_stop() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        echo '{"type":"system","subtype":"session_state_changed","state":"running"}'
        echo '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Bash","input":{"command":"sleep 99"}}]}}' ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"go"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    loop {
        let frame = read(&mut socket).await;
        if frame["message"]["payload"]["event"]["item"]["type"] == "tool_call" {
            break;
        }
    }
    ask(
        &mut socket,
        json!({"type":"cancel_agent_request","agentId":agent}),
    )
    .await;
    let asked = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await;
    assert_eq!(asked["payload"]["agent"]["status"], "running");
    ask(
        &mut socket,
        json!({"type":"cancel_agent_request","agentId":agent}),
    )
    .await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    assert_eq!(timeline["payload"]["agent"]["status"], "idle");
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    assert_eq!(
        rows.last().unwrap()["item"]["status"],
        "canceled",
        "{timeline}"
    );
}

#[tokio::test]
async fn a_cli_that_cannot_run_ends_the_turn_with_why() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        "#!/bin/sh\necho 'not signed in' >&2\nexit 7\n",
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"go"}}),
    )
    .await;
    let agent = &created["payload"]["agent"]["id"];
    loop {
        let frame = read(&mut socket).await;
        if frame["message"]["payload"]["event"]["type"] == "turn_failed" {
            break;
        }
    }
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let last = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(last["item"]["type"], "error");
    let why = last["item"]["message"].as_str().unwrap();
    assert!(
        why.contains("exit status: 7") && why.contains("not signed in"),
        "{why}"
    );
    assert_eq!(timeline["payload"]["agent"]["status"], "error");
    // On its record too, in a line.
    assert_eq!(
        timeline["payload"]["agent"]["lastError"],
        why.split_whitespace().collect::<Vec<_>>().join(" ")
    );
}

/// The desktop's menu bar says why a conversation failed without its
/// timeline: the agent's record has it, until a turn ends otherwise.
#[tokio::test]
async fn a_failed_turn_leaves_why_on_its_agent_until_one_ends_well() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "codex", "#!/bin/sh\nexit 7\n");
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"go"}}),
    )
    .await;
    let agent = &created["payload"]["agent"]["id"];
    let said = failed(&mut socket, agent).await;
    let record = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await["payload"]["agent"]
        .clone();
    assert_eq!(
        (&record["status"], &record["attentionReason"]),
        (&json!("error"), &json!("error"))
    );
    assert_eq!(record["lastError"], said.as_str());

    install_provider(service.0.path());
    ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,"text":"again","messageId":"m2"})).await;
    finished(&mut socket).await;
    let record = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await["payload"]["agent"]
        .clone();
    assert_eq!(
        (&record["status"], &record["attentionReason"]),
        (&json!("idle"), &json!("finished"))
    );
    assert!(record.get("lastError").is_none(), "{record}");
}

#[tokio::test]
async fn authenticated_conversation_survives_service_restart() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    service.cli("start");
    service.cli("start");
    drop(service.connect(false).await);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket,json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"first","clientMessageId":"m1"}})).await;
    assert_eq!(created["type"], "workspace.create.response");
    let agent = &created["payload"]["agent"]["id"];
    finished(&mut socket).await;
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    let mut request = json!({"type":"send_agent_message_request","agentId":agent,"text":"second","messageId":" m2 "});
    let sent = ask(&mut socket, request.clone()).await;
    assert_eq!(sent["type"], "send_agent_message_response");
    assert_eq!(sent["payload"]["messageId"], "m2");
    assert_eq!(sent["payload"]["seq"], 4);
    assert_eq!(&sent["payload"]["agent"]["id"], agent);
    assert_eq!(sent["payload"]["agent"]["status"], "running");
    finished(&mut socket).await;
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    request["messageId"] = json!("m2");
    let retry = ask(&mut socket, request).await;
    assert_eq!(retry["type"], "send_agent_message_response");
    assert_eq!(retry["payload"]["messageId"], sent["payload"]["messageId"]);
    assert_eq!(retry["payload"]["seq"], sent["payload"]["seq"]);
    assert_eq!(&retry["payload"]["agent"]["id"], agent);
    assert_eq!(retry["payload"]["agent"]["status"], "idle");
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    assert_eq!(timeline["payload"]["entries"].as_array().unwrap().len(), 4);
    assert_eq!(timeline["payload"]["entries"][2]["item"]["text"], "second");
    assert_eq!(
        without_time(&timeline["payload"]["entries"][3]["item"]),
        json!({"type":"assistant_message","text":"reply"})
    );
    assert_eq!(
        timeline["payload"]["agent"]["persistence"]["sessionId"],
        "session-123"
    );
    assert_eq!(
        timeline["payload"]["agent"]["lastUsage"]["contextWindowUsedTokens"],
        42
    );
    let unknown = ask(&mut socket, json!({"type":"unknown.request"})).await;
    assert_eq!(unknown["type"], "rpc_error");
}

#[tokio::test]
async fn terminal_replay_and_file_conflicts_use_the_workspace() {
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket,json!({"type":"workspace.create.request","source":{"kind":"directory","path":cwd},"agent":{"config":{"provider":"codex"}}})).await;
    assert_eq!(created["type"], "workspace.create.response");
    fs::write(cwd.join("test.txt"), "original").unwrap();
    let file = ask(
        &mut socket,
        json!({"type":"file_explorer_request","cwd":cwd,"path":"test.txt","mode":"file"}),
    )
    .await;
    assert_eq!(file["payload"]["file"]["content"], "original");
    let conflict = ask(&mut socket,json!({"type":"fs.file.write.request","cwd":cwd,"path":"test.txt","content":"changed","expectedRevision":"stale"})).await;
    assert_eq!(conflict["payload"]["result"]["status"], "conflict");
    assert_eq!(
        fs::read_to_string(cwd.join("test.txt")).unwrap(),
        "original"
    );
    std::os::unix::fs::symlink(service.0.path(), cwd.join("outside")).unwrap();
    let denied = ask(&mut socket,json!({"type":"file_explorer_request","cwd":cwd,"path":"outside/local-credential","mode":"file"})).await;
    assert!(denied["payload"]["error"].is_string());
    let created = ask(
        &mut socket,
        json!({"type":"create_terminal_request","cwd":cwd}),
    )
    .await;
    let terminal = created["payload"]["terminal"]["id"].as_str().unwrap();
    let attached = ask(
        &mut socket,
        json!({"type":"subscribe_terminal_request","terminalId":terminal}),
    )
    .await;
    assert_eq!(attached["type"], "subscribe_terminal_response");
    let replay = socket.next().await.unwrap().unwrap().into_data();
    assert_eq!(replay[0], 5);
    send(&mut socket,json!({"type":"session","message":{"type":"terminal_input","terminalId":terminal,
        "message":{"type":"input","data":"printf '\\101\\122\\111\\105\\123\\137\\120\\124\\131\\n'\n"}}})).await;
    let mut text = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !text.contains("ARIES_PTY") {
            let frame = socket.next().await.unwrap().unwrap();
            if let Message::Binary(bytes) = frame {
                text.push_str(&String::from_utf8_lossy(&bytes[2..]));
            }
        }
    })
    .await
    .expect("shell output");
    // `aries` is there to type: this service's, for a plugin's setup.
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"terminal_input","terminalId":terminal,
        "message":{"type":"input","data":"aries plugin list; echo ARIES_CLI_$?\n"}}}),
    )
    .await;
    let mut text = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !text.contains("ARIES_CLI_0") {
            let frame = socket.next().await.unwrap().unwrap();
            if let Message::Binary(bytes) = frame {
                text.push_str(&String::from_utf8_lossy(&bytes[2..]));
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("aries in a terminal: {text}"));
}

#[tokio::test]
async fn the_workspace_itself_is_not_an_entry_to_delete() {
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    fs::write(cwd.join("kept.txt"), "kept").unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":cwd},"agent":{"config":{"provider":"codex"}}})).await;
    for path in [json!(null), json!("."), json!("./")] {
        let reply = ask(
            &mut socket,
            json!({"type":"fs.entry.delete.request","cwd":cwd,"path":path}),
        )
        .await;
        assert!(reply["payload"]["error"].is_string(), "{reply}");
        assert_eq!(fs::read_to_string(cwd.join("kept.txt")).unwrap(), "kept");
    }
    let renamed = ask(
        &mut socket,
        json!({"type":"fs.entry.rename.request","cwd":cwd,"path":"kept.txt","name":"KEPT.txt"}),
    )
    .await;
    assert!(renamed["payload"]["error"].is_null(), "{renamed}");
    assert!(
        fs::read_dir(&cwd)
            .unwrap()
            .any(|entry| entry.unwrap().file_name() == "KEPT.txt")
    );
    let gone = ask(
        &mut socket,
        json!({"type":"fs.entry.delete.request","cwd":cwd,"path":"KEPT.txt"}),
    )
    .await;
    assert!(gone["payload"]["error"].is_null(), "{gone}");
    assert_eq!(fs::read_dir(&cwd).unwrap().count(), 0);
}

/// How many terminals the workspace at `cwd` has.
async fn terminals(socket: &mut Socket, cwd: &Path) -> usize {
    let list = ask(
        socket,
        json!({"type":"subscribe_terminals_request","cwd":cwd}),
    )
    .await;
    list["payload"]["terminals"].as_array().unwrap().len()
}

#[tokio::test]
async fn a_terminal_lasts_as_long_as_its_shell() {
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":cwd},"agent":{"config":{"provider":"codex"}}})).await;
    // Its shell gone, with a job of its own still holding the pty.
    let created = ask(
        &mut socket,
        json!({"type":"create_terminal_request","cwd":cwd}),
    )
    .await;
    let terminal = created["payload"]["terminal"]["id"].clone();
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"terminal_input","terminalId":terminal,
        "message":{"type":"input","data":"nohup sleep 30 >/dev/null 2>&1 &\ndisown\nexit\n"}}}),
    )
    .await;
    let mut left = 1;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        left = terminals(&mut socket, &cwd).await;
        if left == 0 {
            break;
        }
    }
    assert_eq!(left, 0, "the terminal outlived its shell");
    // Ended when asked, then and there.
    let created = ask(
        &mut socket,
        json!({"type":"create_terminal_request","cwd":cwd}),
    )
    .await;
    assert_eq!(terminals(&mut socket, &cwd).await, 1);
    ask(
        &mut socket,
        json!({"type":"kill_terminal_request","terminalId":created["payload"]["terminal"]["id"]}),
    )
    .await;
    assert_eq!(terminals(&mut socket, &cwd).await, 0);
}

fn git(dir: &Path, args: &[&str]) {
    let result = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[tokio::test]
async fn a_change_too_large_to_read_is_listed_with_its_counts() {
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    git(&cwd, &["init", "-b", "main"]);
    fs::write(cwd.join("small.txt"), "one\n").unwrap();
    fs::write(cwd.join("large.txt"), "").unwrap();
    fs::write(cwd.join("image.bin"), [0u8, 1, 2]).unwrap();
    git(&cwd, &["add", "."]);
    git(&cwd, &["commit", "-m", "initial"]);
    fs::write(cwd.join("small.txt"), "two\n").unwrap();
    fs::write(cwd.join("large.txt"), "line\n".repeat(25_000)).unwrap();
    fs::write(cwd.join("image.bin"), [0u8, 9, 9, 0]).unwrap();
    fs::write(cwd.join("huge-new.txt"), "x".repeat(600_000)).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":cwd},"agent":{"config":{"provider":"codex"}}})).await;
    let diff = ask(
        &mut socket,
        json!({"type":"subscribe_checkout_diff_request","cwd":cwd}),
    )
    .await;
    let file = |path: &str| {
        diff["payload"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["path"] == path)
            .unwrap_or_else(|| panic!("{path} in {diff}"))
            .clone()
    };
    let small = file("small.txt");
    assert_eq!(
        (&small["additions"], &small["deletions"]),
        (&json!(1), &json!(1))
    );
    assert_eq!(
        small["hunks"][0]["lines"][1],
        json!({"type":"add","content":"two"})
    );
    let large = file("large.txt");
    assert_eq!(
        (&large["status"], &large["additions"], &large["hunks"]),
        (&json!("too_large"), &json!(25_000), &json!([]))
    );
    assert_eq!(file("image.bin")["status"], "binary");
    assert_eq!(file("huge-new.txt")["status"], "too_large");
}

#[test]
fn import_preserves_ids_and_refuses_to_overwrite_existing_state() {
    let legacy = tempfile::tempdir().unwrap();
    let service = tempfile::tempdir().unwrap();
    fs::create_dir(legacy.path().join("agents")).unwrap();
    let original = json!({"id":"a1","provider":"codex","cwd":"/old/project","persistence":{"sessionId":"thread-1"}});
    let path = legacy.path().join("agents/a1.json");
    fs::write(&path, original.to_string()).unwrap();
    let import = || {
        Command::new(env!("CARGO_BIN_EXE_aries-service"))
            .arg("import")
            .arg(legacy.path())
            .arg("--home")
            .arg(service.path())
            .output()
            .unwrap()
    };
    assert!(import().status.success());
    let saved = fs::read(service.path().join("state.json")).unwrap();
    let state: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(
        state.pointer("/agents/a1/persistence/sessionId").unwrap(),
        "thread-1"
    );
    assert!(!import().status.success());
    assert_eq!(fs::read(service.path().join("state.json")).unwrap(), saved);
    assert_eq!(fs::read_to_string(path).unwrap(), original.to_string());
}

#[tokio::test]
async fn worktree_retry_reuses_agent_and_git_reads_the_new_checkout() {
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    for args in [
        vec!["init", "-b", "main"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
        ],
    ] {
        let result = Command::new("git")
            .current_dir(project.path())
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    service.cli("start");
    let mut socket = service.connect(true).await;
    let request = json!({"type":"workspace.create.request","idempotencyKey":"request-1",
        "source":{"kind":"worktree","branchName":"feature","baseBranch":"main","cwd":project.path()},
        "agent":{"config":{"provider":"codex"}}});
    let first = ask(&mut socket, request.clone()).await;
    assert_eq!(first["type"], "workspace.create.response", "{first}");
    let second = ask(&mut socket, request).await;
    assert_eq!(
        first["payload"]["agent"]["id"],
        second["payload"]["agent"]["id"]
    );
    let cwd = first["payload"]["workspace"]["workspaceDirectory"]
        .as_str()
        .unwrap();
    let status = ask(
        &mut socket,
        json!({"type":"checkout_status_request","cwd":cwd}),
    )
    .await;
    assert_eq!(status["payload"]["currentBranch"], "feature");
    fs::write(Path::new(cwd).join("new-file"), "untracked\n").unwrap();
    let diff = ask(
        &mut socket,
        json!({"type":"subscribe_checkout_diff_request","cwd":cwd}),
    )
    .await;
    assert_eq!(
        diff["payload"]["files"][0]["hunks"][0]["lines"][0]["content"],
        "untracked"
    );
}

#[tokio::test]
async fn paused_schedule_survives_restart_and_manual_run_is_logged() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket,json!({"type":"schedule/create","name":"Morning","prompt":"first",
        "cadence":{"type":"cron","expression":"15 9 * * 1-5","timezone":"Asia/Singapore"},
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":service.0.path(),"isolation":"local"}}})).await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    let id = &created["payload"]["schedule"]["id"];
    let paused = ask(
        &mut socket,
        json!({"type":"schedule/pause","scheduleId":id}),
    )
    .await;
    assert_eq!(paused["payload"]["schedule"]["status"], "paused");
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
    assert_eq!(list["payload"]["schedules"][0]["status"], "paused");
    let run = ask(
        &mut socket,
        json!({"type":"schedule/run-once","scheduleId":id}),
    )
    .await;
    assert_eq!(run["type"], "schedule/run-once/response");
    finished(&mut socket).await;
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(logs["payload"]["runs"][0]["status"], "completed");
    assert_eq!(logs["payload"]["runs"][0]["output"], "reply");
}

/// Reads `path` until it has `wanted` in it, and answers all of it.
async fn file_with(path: &Path, wanted: &str) -> String {
    for _ in 0..100 {
        let text = fs::read_to_string(path).unwrap_or_default();
        if text.contains(wanted) {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "{} never had {wanted:?}: {:?}",
        path.display(),
        fs::read_to_string(path).unwrap_or_default()
    );
}

#[tokio::test]
async fn a_probe_s_new_event_starts_a_run_that_answers_who_caused_it() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    // A `codex` that also keeps what it was asked and the token of its run.
    install_provider(service.0.path());
    let cli = service.0.path().join("codex");
    let script = fs::read_to_string(&cli).unwrap().replace(
        "*'\"method\":\"turn/start\"'*)",
        "*'\"method\":\"turn/start\"'*)\n            printf '%s\\n' \"$line\" >> \"$PWD/asked\"\n            printf '%s' \"$ARIES_RUN_TOKEN\" > \"$PWD/token\"\n            command -v aries > \"$PWD/aries\"",
    );
    assert!(script.contains("ARIES_RUN_TOKEN"));
    fs::write(&cli, script).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    // What was there before the automation is not its business.
    fs::write(
        work.join("events"),
        "{\"id\":\"old\",\"vars\":{\"url\":\"https://x/pull/1\"}}\n",
    )
    .unwrap();
    let created = ask(&mut socket,json!({"type":"schedule/create","name":"Reviews","prompt":"Review {{url}}",
        "cadence":{"type":"every","everyMs":300},
        "probe":"cat events","reply":"printf '%s|%s|%s\\n' \"$ARIES_ACTION\" \"$ARIES_EVENT_ID\" \"$ARIES_TEXT\" >> said",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    let id = created["payload"]["schedule"]["id"].clone();
    for _ in 0..100 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        if list["payload"]["schedules"][0]["primed"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(logs["payload"]["runs"], json!([]), "{logs}");
    // Kept apart, for a run asked for by hand.
    let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
    assert_eq!(
        list["payload"]["schedules"][0]["skipped"],
        json!(["old"]),
        "{list}"
    );

    // A new one starts a run, once, with what it carries in the prompt.
    let mut events = fs::OpenOptions::new()
        .append(true)
        .open(work.join("events"))
        .unwrap();
    std::io::Write::write_all(
        &mut events,
        b"{\"id\":\"new\",\"vars\":{\"url\":\"https://x/pull/2\"}}\n",
    )
    .unwrap();
    finished(&mut socket).await;
    let asked = file_with(&work.join("asked"), "pull/2").await;
    assert!(!asked.contains("pull/1"), "{asked}");
    assert!(asked.contains("aries reply"), "{asked}");
    assert_eq!(
        fs::read_to_string(work.join("aries")).unwrap().trim(),
        service.0.path().join("bin/aries").to_str().unwrap()
    );
    let said = file_with(&work.join("said"), "done|new|reply").await;
    assert!(said.starts_with("ack|new|\n"), "{said}");
    tokio::time::sleep(Duration::from_millis(700)).await;
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    let runs = logs["payload"]["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 1, "{logs}");
    assert_eq!(runs[0]["status"], "completed");
    assert_eq!(runs[0]["event"]["id"], "new");
    assert!(runs[0]["token"].is_null(), "{logs}");

    // Its agent answers through `aries`, with the token it was given.
    let token = fs::read_to_string(work.join("token")).unwrap();
    assert!(!token.is_empty());
    let aries = |args: &[&str], token: Option<&str>| {
        let mut command = Command::new(service.0.path().join("bin/aries"));
        command
            .args(args)
            .env("ARIES_SERVICE_HOME", service.0.path())
            .env_remove("ARIES_RUN_TOKEN");
        if let Some(token) = token {
            command.env("ARIES_RUN_TOKEN", token);
        }
        let output = command.output().unwrap();
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stdout).into_owned()
                + &String::from_utf8_lossy(&output.stderr),
        )
    };
    assert_eq!(
        aries(&["reply", "looks", "good"], Some(&token)),
        (true, "Sent\n".into())
    );
    assert_eq!(
        aries(&["react", "DONE"], Some(&token)),
        (true, "Sent\n".into())
    );
    let said = file_with(&work.join("said"), "react|new|DONE").await;
    assert!(said.contains("reply|new|looks good\n"), "{said}");
    assert!(!aries(&["reply", "hello"], Some("not-a-token")).0);
    assert!(!aries(&["reply", "hello"], None).0);
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(
        logs["payload"]["runs"][0]["replies"][0]["text"], "looks good",
        "{logs}"
    );

    // Another program causes a run by name; the same event twice is one.
    let (ok, out) = aries(
        &[
            "trigger",
            "Reviews",
            "--id",
            "pushed",
            "--var",
            "url=https://x/pull/9",
        ],
        None,
    );
    assert!(ok && out.starts_with("Started run "), "{out}");
    finished(&mut socket).await;
    file_with(&work.join("asked"), "pull/9").await;
    assert_eq!(
        aries(&["trigger", "Reviews", "--id", "pushed"], None),
        (true, "Already had this event\n".into())
    );
    assert!(!aries(&["trigger", "Nothing"], None).0);
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(
        logs["payload"]["runs"].as_array().unwrap().len(),
        2,
        "{logs}"
    );
}

/// The integration or plugin `id` in an answer that lists them.
fn installed<'a>(answer: &'a Value, id: &str) -> &'a Value {
    answer["payload"]["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|plugin| plugin["id"] == id)
        .unwrap_or_else(|| panic!("No plugin {id}: {answer}"))
}

#[tokio::test]
async fn a_reply_held_back_by_a_lost_sign_in_goes_out_once_signed_in_again() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    install_provider(service.0.path());
    let cli = service.0.path().join("codex");
    let script = fs::read_to_string(&cli).unwrap().replace(
        "*'\"method\":\"turn/start\"'*)",
        "*'\"method\":\"turn/start\"'*)\n            printf '%s' \"$ARIES_RUN_TOKEN\" > \"$PWD/token\"",
    );
    fs::write(&cli, script).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let author = tempfile::tempdir().unwrap();
    let chat = author.path().canonicalize().unwrap().join("chat");
    fs::create_dir(&chat).unwrap();
    install(
        &chat,
        "login",
        "#!/bin/sh\ntouch \"$ARIES_PLUGIN_DATA/signed-in\"\necho signed in\n",
    );
    install(
        &chat,
        "whoami",
        "#!/bin/sh\n[ -f \"$ARIES_PLUGIN_DATA/signed-in\" ] && echo ada && exit 0\necho 'signed out' >&2\nexit 77\n",
    );
    install(
        &chat,
        "say",
        "#!/bin/sh\n[ -f \"$ARIES_PLUGIN_DATA/signed-in\" ] || { echo 'signed out' >&2; exit 77; }\nprintf '%s\\n' \"$1\" >> \"$ARIES_PLUGIN_DATA/said\"\n",
    );
    fs::write(
        manifest(&chat, "integration"),
        r#"{"id":"chat","name":"Chat","setup":"./login","status":"./whoami","use":"./say"}"#,
    )
    .unwrap();
    let added = ask(&mut socket, json!({"type":"plugin/add","source":chat})).await;
    assert_eq!(installed(&added, "chat")["signedOut"], true, "{added}");
    let created = ask(&mut socket,json!({"type":"schedule/create","name":"Reviews","prompt":"Review it",
        "cadence":{"type":"every","everyMs":3600000},
        "reply":format!("[ \"$ARIES_ACTION\" = reply ] || exit 0\nARIES_SERVICE_HOME='{0}' '{0}/bin/aries' use chat \"$ARIES_TEXT\"", service.0.path().display()),
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    let id = created["payload"]["schedule"]["id"].clone();
    let aries = |args: &[&str], token: &str| {
        let output = Command::new(service.0.path().join("bin/aries"))
            .args(args)
            .env("ARIES_SERVICE_HOME", service.0.path())
            .env("ARIES_RUN_TOKEN", token)
            .output()
            .unwrap();
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stdout).into_owned()
                + &String::from_utf8_lossy(&output.stderr),
        )
    };
    assert!(aries(&["trigger", "Reviews"], "").0);
    finished(&mut socket).await;
    let token = file_with(&work.join("token"), "-").await;
    for text in ["first", "second"] {
        assert_eq!(
            aries(&["reply", text], &token),
            (
                true,
                "Kept, and sent by itself later: do not send it again (signed out)\n".into()
            )
        );
    }
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(
        logs["payload"]["runs"][0]["replies"][0]["waiting"], "signed out",
        "{logs}"
    );
    let set_up = ask(
        &mut socket,
        json!({"type":"plugin/setup","pluginId":"chat"}),
    )
    .await;
    assert_eq!(installed(&set_up, "chat")["signedOut"], false, "{set_up}");
    let said = service.0.path().join("plugin-data/chat/said");
    assert_eq!(file_with(&said, "second").await, "first\nsecond\n");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    let replies = &logs["payload"]["runs"][0]["replies"];
    assert!(
        replies[0]["waiting"].is_null() && replies[1]["waiting"].is_null(),
        "{logs}"
    );
}

#[tokio::test]
async fn an_integration_starts_what_a_plugin_s_automation_does() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    install_provider(service.0.path());
    // One that comes with the service: a folder of them it is told of.
    let shipped = tempfile::tempdir().unwrap();
    let shipped = shipped.path().canonicalize().unwrap();
    fs::create_dir(shipped.join("builtin")).unwrap();
    install(
        &shipped.join("builtin"),
        "look",
        "#!/bin/sh\nprintf '%s|%s\\n' \"$ARIES_PARAM_LOUD\" \"$ARIES_PARAM_TOKEN\" > \"$ARIES_PROJECT_DIR/builtin-saw\"\n",
    );
    fs::write(manifest(&shipped.join("builtin"), "integration"), r#"{"name":"Built in",
        "params":[{"name":"token","label":"Token","value":"kept"}],
        "triggers":[{"id":"look","label":"Something in the folder","probe":"./look","everyMs":3600000,
            "params":[{"name":"loud","label":"Loud","type":"switch","value":false}]}]}"#).unwrap();
    service.cli_with_env(
        "start",
        &[("ARIES_BUNDLED_PLUGINS", shipped.to_str().unwrap())],
    );
    let mut socket = service.connect(true).await;
    let aries = |args: &[&str]| {
        let output = Command::new(service.0.path().join("bin/aries"))
            .args(args)
            .env("ARIES_SERVICE_HOME", service.0.path())
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stdout).into_owned()
                + &String::from_utf8_lossy(&output.stderr),
        )
    };
    let author = tempfile::tempdir().unwrap();
    let author = author.path().canonicalize().unwrap();
    // An integration: a manifest beside the scripts it names. It signs in,
    // and says what it watches for; what to do then is not its to say.
    let hub = author.join("hub");
    fs::create_dir(&hub).unwrap();
    install(
        &hub,
        "probe",
        "#!/bin/sh\nprintf '%s' \"$ARIES_PARAM_ONLY\" > \"$ARIES_PLUGIN_DATA/only\"\ncat \"$ARIES_PROJECT_DIR/events\"\n",
    );
    install(
        &hub,
        "login",
        "#!/bin/sh\nprintf '%s' \"${1:-from the app}\" > \"$ARIES_PLUGIN_DATA/signed-in\"\necho signed in\n",
    );
    install(
        &hub,
        "whoami",
        "#!/bin/sh\ncat \"$ARIES_PLUGIN_DATA/signed-in\" 2>/dev/null || { echo 'not signed in' >&2; exit 1; }\n",
    );
    // How it answers for an automation that has no way of its own: through
    // another integration, which the service runs as the one it is.
    install(
        &hub,
        "thank",
        "#!/bin/sh\n[ \"$ARIES_ACTION\" = done ] && aries use chat \"about $ARIES_VAR_URL\" \"$ARIES_TEXT\"\nexit 0\n",
    );
    fs::write(manifest(&hub, "integration"), r#"{"id":"hub","name":"Hub","description":"Where the pull requests are","setup":"./login","status":"./whoami",
        "params":[{"name":"app_id","label":"App ID","value":"cli_shared"},{"name":"app_secret","label":"App Secret","value":"s3cret","secret":true},{"name":"repos","label":"Repositories"},{"name":"domain","label":"Domain","optional":true}],
        "triggers":[{"id":"quiet","label":"Nothing ever","probe":"true"},
            {"id":"sent","label":"Someone sends a pull request","probe":"./probe","reply":"./thank","everyMs":300,
                "params":[{"name":"only","label":"Only these","optional":true}]}]}"#).unwrap();
    assert!(
        !aries(&["plugin", "add", work.to_str().unwrap()]).0,
        "a folder without a manifest is neither"
    );
    let (ok, out) = aries(&["plugin", "add", hub.to_str().unwrap()]);
    // What its author filled in comes with it; what is left is asked for.
    assert_eq!(
        out,
        "Installed Hub (hub)\nNeeds Repositories: aries plugin set hub repos=…\nSet it up once: aries plugin setup hub\n"
    );
    assert!(ok);
    assert_eq!(
        aries(&["integration", "set", "hub", "repos=acme/*"]),
        (true, "Set\n".into())
    );
    assert!(!aries(&["plugin", "set", "hub", "nothing=1"]).0);
    assert!(
        !aries(&["plugin", "set", "hub", "only=x"]).0,
        "what a trigger asks is each automation's to say"
    );
    // Its setup from a client has no terminal: it is run, and how it
    // stands is said with the list.
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    assert!(installed(&listed, "hub")["account"].is_null(), "{listed}");
    let set_up = ask(&mut socket, json!({"type":"plugin/setup","pluginId":"hub"})).await;
    assert_eq!(set_up["payload"]["said"], "signed in", "{set_up}");
    assert_eq!(installed(&set_up, "hub")["account"], "from the app");
    let (ok, out) = aries(&["plugin", "setup", "hub", "ada"]);
    assert!(ok, "{out}");
    let kept = service.0.path().join("plugin-data/hub");
    assert_eq!(fs::read_to_string(kept.join("signed-in")).unwrap(), "ada");
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    let entry = installed(&listed, "hub");
    assert_eq!(
        (&entry["account"], &entry["uses"]),
        (&json!("ada"), &json!(0)),
        "{listed}"
    );
    assert_eq!(
        (&entry["kind"], &entry["source"]),
        (&json!("integration"), &json!("folder")),
        "{listed}"
    );
    assert!(entry["automations"].is_null(), "{listed}");
    // What it watches for has a name; its probe, and how it answers, are
    // not a client's to read.
    assert_eq!(
        entry["triggers"][1],
        json!({"id":"sent","label":"Someone sends a pull request","description":null,"everyMs":300,"replies":true,
            "params":[{"name":"only","label":"Only these","hint":null,"type":"text","options":null,"secret":false,"optional":true,"value":"","dynamic":false}]}),
        "{listed}"
    );
    assert_eq!(entry["triggers"][0]["replies"], false);
    // A secret is said to be there, and not what it is.
    let secret = &entry["params"][1];
    assert_eq!(
        (
            &secret["name"],
            &secret["secret"],
            &secret["filled"],
            &secret["value"]
        ),
        (
            &json!("app_secret"),
            &json!(true),
            &json!(true),
            &Value::Null
        ),
        "{listed}"
    );
    assert_eq!(entry["params"][2]["value"], "acme/*");

    // A plugin: what to do when that trigger fires, packed to hand on. It
    // answers its own way, in its own folder, with what is its own.
    let plugin = author.join("watch");
    fs::create_dir(&plugin).unwrap();
    // Its automation is a folder of its own: what it is told, and the rest.
    let review = plugin.join("automations/review");
    fs::create_dir_all(&review).unwrap();
    fs::write(review.join("prompt.md"), "Review {{url}}. {{tone}}\n").unwrap();
    install(
        &plugin,
        "reply",
        "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$ARIES_ACTION\" \"$ARIES_VAR_URL\" \"$PWD\" >> \"$ARIES_PLUGIN_DATA/said\"\nprintf '%s %s %s' \"$ARIES_PARAM_PEOPLE\" \"$ARIES_PARAM_TONE\" \"${ARIES_PARAM_APP_SECRET:-none of the hub}\" > \"$ARIES_PLUGIN_DATA/params\"\n",
    );
    fs::write(manifest(&plugin, "plugin"), r#"{"id":"watch","name":"Watch","description":"Reviews what it is sent","requires":["chat","mail"],
        "params":[{"name":"people","label":"People","value":"ada"}]}"#).unwrap();
    fs::write(review.join("automation.json"), r#"{"trigger":"hub/sent","reply":"./reply","modeId":"full-access","concurrency":2,
        "params":[{"name":"tone","label":"Kindly","type":"switch","value":true,"prompt":{"yes":"Be kind.","no":"Be brief."}}]}"#).unwrap();
    let (ok, out) = aries(&["plugin", "add", plugin.to_str().unwrap()]);
    assert_eq!(out, "Installed Watch (watch)\n");
    assert!(ok);
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    let entry = installed(&listed, "watch");
    assert_eq!(entry["kind"], "plugin", "{listed}");
    assert!(entry["triggers"].is_null(), "{listed}");
    let offered = &entry["automations"][0];
    assert_eq!(offered["prompt"], "Review {{url}}. {{tone}}");
    assert_eq!(offered["trigger"], json!({"integration":"hub","id":"sent"}));
    assert_eq!(offered["replies"], true);
    assert_eq!(offered["params"][0]["name"], "tone");
    assert!(offered["params"][0]["prompt"].is_null(), "{listed}");
    // What it counts on, and how each of those stands.
    assert_eq!(
        entry["requires"],
        json!([{"id":"chat","name":"chat","installed":false,"ready":false},{"id":"mail","name":"mail","installed":false,"ready":false},
            {"id":"hub","name":"Hub","installed":true,"ready":true}]),
        "{listed}"
    );

    // An automation of it needs only where to work: the rest is the
    // plugin's, and what starts it the integration's.
    fs::write(work.join("events"), "").unwrap();
    let created = ask(&mut socket,json!({"type":"schedule/create","plugin":"watch","triggerOptions":{"only":"acme/app"},"options":{"tone":"no"},
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    let schedule = &created["payload"]["schedule"];
    assert_eq!(schedule["name"], "Watch");
    assert_eq!(schedule["prompt"], "Review {{url}}. {{tone}}");
    assert_eq!(schedule["template"], "review");
    assert_eq!(
        (&schedule["integration"], &schedule["trigger"]),
        (&json!("hub"), &json!("sent")),
        "{schedule}"
    );
    assert_eq!(schedule["cadence"], json!({"type":"every","everyMs":300}));
    assert_eq!(schedule["target"]["config"]["modeId"], "full-access");
    assert!(
        schedule["probe"].is_null(),
        "the scripts stay whose they are: {schedule}"
    );
    let id = schedule["id"].clone();
    for _ in 0..100 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        if list["payload"]["schedules"][0]["primed"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    fs::write(
        work.join("events"),
        "{\"id\":\"m1\",\"vars\":{\"url\":\"https://x/pull/7\"}}\n",
    )
    .unwrap();
    finished(&mut socket).await;
    let data = service.0.path().join("plugin-data/watch");
    let said = file_with(&data.join("said"), "done|").await;
    let folder = plugin.to_str().unwrap();
    // Picked up and done are each said once (two scripts: in either order),
    // by the plugin's script in the plugin's folder.
    assert!(
        said.contains(&format!("ack|https://x/pull/7|{folder}\n")),
        "{said}"
    );
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(logs["payload"]["runs"][0]["event"]["id"], "m1", "{logs}");
    // It is told its own settings and this automation's choice, and
    // nothing of the integration's; the probe is told the trigger's.
    assert_eq!(
        fs::read_to_string(data.join("params")).unwrap(),
        "ada no none of the hub"
    );
    assert_eq!(fs::read_to_string(kept.join("only")).unwrap(), "acme/app");
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    assert_eq!(installed(&listed, "hub")["uses"], 1, "{listed}");
    assert_eq!(installed(&listed, "watch")["active"], 1, "{listed}");

    // In use either stays; the automation gone, each goes, and what it
    // kept with it.
    for used in ["hub", "watch"] {
        let (ok, out) = aries(&["plugin", "remove", used]);
        assert!(!ok && out.contains("automations use this"), "{out}");
    }
    ask(
        &mut socket,
        json!({"type":"schedule/delete","scheduleId":id}),
    )
    .await;
    assert!(aries(&["plugin", "remove", "watch"]).0);
    assert!(
        plugin.join("reply").exists(),
        "a linked folder is its author's"
    );
    assert!(!data.exists(), "what it kept goes with it");

    // An integration that is a connection and nothing else: a command to
    // use. Another's script calls it through the service, which runs it
    // as the one it is.
    let chat = author.join("chat");
    fs::create_dir(&chat).unwrap();
    install(
        &chat,
        "say",
        "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$1\" \"$2\" \"$ARIES_PARAM_LOUD\" >> \"$ARIES_PLUGIN_DATA/sent\"\necho sent\n[ \"$1\" != fail ] || { echo refused >&2; exit 7; }\n",
    );
    install(
        &chat,
        "rooms",
        "#!/bin/sh\necho general\necho '{\"value\":\"ops\",\"label\":\"Operations\"}'\n",
    );
    fs::write(manifest(&chat, "integration"), r#"{"id":"chat","name":"Chat","use":"./say",
        "params":[{"name":"loud","label":"Loud","type":"switch","value":true},{"name":"rooms","label":"Rooms","type":"multi","optional":true,"optionsFrom":"./rooms"}]}"#).unwrap();
    assert!(aries(&["plugin", "add", chat.to_str().unwrap()]).0);
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    let entry = installed(&listed, "chat");
    assert_eq!(
        (&entry["id"], &entry["triggers"]),
        (&json!("chat"), &json!([])),
        "{listed}"
    );
    assert_eq!(entry["params"][0]["type"], "switch");
    assert_eq!(entry["params"][0]["value"], "yes");
    assert_eq!(entry["params"][1]["dynamic"], true);
    assert!(entry["params"][1]["optionsFrom"].is_null(), "{listed}");
    let options = ask(
        &mut socket,
        json!({"type":"plugin/options","pluginId":"chat","name":"rooms"}),
    )
    .await;
    assert_eq!(
        options["payload"]["options"],
        json!([{"value":"general","label":"general","hint":null},{"value":"ops","label":"Operations","hint":null}]),
        "{options}"
    );
    // A trigger's own choices are asked for by naming the trigger.
    let refused = ask(
        &mut socket,
        json!({"type":"plugin/options","pluginId":"hub","name":"only"}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error", "{refused}");
    let options = ask(
        &mut socket,
        json!({"type":"plugin/options","pluginId":"hub","trigger":"sent","name":"only"}),
    )
    .await;
    assert_eq!(options["payload"]["options"], json!([]), "{options}");
    assert_eq!(
        aries(&["use", "chat", "to ada", "hello there"]),
        (true, "sent\n".into())
    );
    assert_eq!(
        fs::read_to_string(service.0.path().join("plugin-data/chat/sent")).unwrap(),
        "to ada|hello there|yes\n"
    );
    // Its failure is the caller's to hear, with what it said.
    let (ok, out) = aries(&["use", "chat", "fail", "x"]);
    assert!(!ok && out.contains("refused"), "{out}");
    assert!(
        !aries(&["use", "hub"]).0,
        "one that offers nothing cannot be used"
    );
    // The plugin back: what it counts on is there now, and ready.
    assert!(aries(&["plugin", "add", plugin.to_str().unwrap()]).0);
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    let watch = installed(&listed, "watch");
    assert_eq!(
        watch["requires"][0],
        json!({"id":"chat","name":"Chat","installed":true,"ready":true}),
        "{listed}"
    );
    assert_eq!(watch["uses"], 0);
    fs::write(work.join("events"), "").unwrap();
    // An automation of one's own on a trigger: one's own words to the
    // agent, the integration's probe behind them, as often as that says,
    // and no plugin in it. The integration answers for it.
    let created = ask(&mut socket,json!({"type":"schedule/create","integration":"hub","trigger":"sent","prompt":"Look at {{url}} for me",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    assert_eq!(
        created["payload"]["schedule"]["cadence"],
        json!({"type":"every","everyMs":300}),
        "{created}"
    );
    assert_eq!(
        created["payload"]["schedule"]["prompt"],
        "Look at {{url}} for me"
    );
    assert!(
        created["payload"]["schedule"]["plugin"].is_null(),
        "{created}"
    );
    let id = created["payload"]["schedule"]["id"].clone();
    for _ in 0..100 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        if list["payload"]["schedules"][0]["primed"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    fs::write(
        work.join("events"),
        "{\"id\":\"m2\",\"vars\":{\"url\":\"https://x/pull/8\"}}\n",
    )
    .unwrap();
    finished(&mut socket).await;
    file_with(
        &service.0.path().join("plugin-data/chat/sent"),
        "about https://x/pull/8|reply|yes",
    )
    .await;
    assert!(
        !service.0.path().join("plugin-data/watch/said").exists(),
        "the plugin has no part in an automation not made from it"
    );
    ask(
        &mut socket,
        json!({"type":"schedule/delete","scheduleId":id}),
    )
    .await;
    // Neither is what the other is asked for as.
    for wrong in [
        json!({"plugin":"hub"}),
        json!({"integration":"watch"}),
        json!({"plugin":"missing"}),
        json!({"integration":"hub","trigger":"never"}),
        json!({"plugin":"watch","template":"never"}),
    ] {
        let mut request = json!({"type":"schedule/create","prompt":"Do it",
            "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}});
        for (key, value) in wrong.as_object().unwrap() {
            request[key] = value.clone();
        }
        let refused = ask(&mut socket, request).await;
        assert_eq!(refused["type"], "rpc_error", "{wrong}: {refused}");
    }
    assert!(aries(&["plugin", "remove", "watch"]).0);
    assert!(aries(&["plugin", "remove", "chat"]).0);
    assert!(aries(&["plugin", "remove", "hub"]).0);
    assert!(!kept.exists(), "what it kept goes with it");

    // Some come with Aries: there without being installed, and not to be
    // removed. An automation on its trigger says its own for what the
    // trigger asks, and never for what is the integration's own.
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    let own = installed(&listed, "builtin");
    assert_eq!(
        (&own["source"], &own["name"], &own["kind"]),
        (&json!("builtin"), &json!("Built in"), &json!("integration")),
        "{listed}"
    );
    assert_eq!(own["triggers"][0]["params"][0]["name"], "loud");
    let created = ask(&mut socket,json!({"type":"schedule/create","integration":"builtin","name":"Watch the folder","prompt":"Look",
        "triggerOptions":{"loud":"yes","token":"not an automation's"},
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    assert_eq!(created["payload"]["schedule"]["trigger"], "look");
    let id = created["payload"]["schedule"]["id"].clone();
    ask(
        &mut socket,
        json!({"type":"schedule/run-once","scheduleId":id}),
    )
    .await;
    assert_eq!(
        file_with(&work.join("builtin-saw"), "|").await,
        "yes|kept\n"
    );
    // Turned off, it stays and nothing of it runs: its automation says why.
    let off = ask(
        &mut socket,
        json!({"type":"plugin/enable","pluginId":"builtin","enabled":false}),
    )
    .await;
    assert_eq!(installed(&off, "builtin")["enabled"], false, "{off}");
    let refused = ask(
        &mut socket,
        json!({"type":"schedule/run-once","scheduleId":id}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error", "{refused}");
    assert!(
        refused["payload"]["error"]
            .as_str()
            .unwrap()
            .starts_with("Built in is turned off"),
        "{refused}"
    );
    let on = ask(
        &mut socket,
        json!({"type":"plugin/enable","pluginId":"builtin","enabled":true}),
    )
    .await;
    assert_eq!(installed(&on, "builtin")["enabled"], true, "{on}");
    // In use it stays.
    assert!(!aries(&["plugin", "remove", "builtin"]).0);
    ask(
        &mut socket,
        json!({"type":"schedule/delete","scheduleId":id}),
    )
    .await;

    // Its own settings are handed on as a line, and taken in from one: the
    // secret with them.
    assert!(aries(&["plugin", "set", "builtin", "token=handed-on"]).0);
    let (ok, line) = aries(&["plugin", "export", "builtin"]);
    assert!(ok && line.starts_with("aries-integration:"), "{line}");
    assert!(aries(&["plugin", "set", "builtin", "token=changed"]).0);
    assert_eq!(
        aries(&["plugin", "import", line.trim()]),
        (true, "Set\n".into())
    );
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    assert_eq!(
        installed(&listed, "builtin")["params"][0]["value"],
        "handed-on",
        "{listed}"
    );
    assert!(!aries(&["plugin", "import", "aries-integration:bm90IGpzb24"]).0);
    assert!(!aries(&["plugin", "import", "https://example.com/x.git"]).0);
    // No automation uses it now: it is put away with what it kept, and can
    // be brought back as it comes.
    let gone = ask(
        &mut socket,
        json!({"type":"plugin/remove","pluginId":"builtin"}),
    )
    .await;
    assert!(
        gone["payload"]["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .all(|plugin| plugin["id"] != "builtin"),
        "{gone}"
    );
    assert_eq!(gone["payload"]["away"][0]["id"], "builtin", "{gone}");
    assert_eq!(gone["payload"]["away"][0]["kind"], "integration", "{gone}");
    assert!(!service.0.path().join("plugin-data/builtin").exists());
    let back = ask(
        &mut socket,
        json!({"type":"plugin/restore","pluginId":"builtin"}),
    )
    .await;
    assert_eq!(
        installed(&back, "builtin")["params"][0]["value"],
        "kept",
        "{back}"
    );
    assert_eq!(back["payload"]["away"], json!([]));
    // Its settings pasted where it was put away or turned off bring it
    // back themselves, on, whatever was said around the line.
    ask(
        &mut socket,
        json!({"type":"plugin/remove","pluginId":"builtin"}),
    )
    .await;
    let taken = ask(
        &mut socket,
        json!({"type":"plugin/import","config":format!("Here it is:\n{}\nthanks", line.trim())}),
    )
    .await;
    assert_eq!(
        installed(&taken, "builtin")["params"][0]["value"],
        "handed-on",
        "{taken}"
    );
    assert_eq!(taken["payload"]["away"], json!([]));
    ask(
        &mut socket,
        json!({"type":"plugin/enable","pluginId":"builtin","enabled":false}),
    )
    .await;
    let taken = ask(
        &mut socket,
        json!({"type":"plugin/import","config":line.trim()}),
    )
    .await;
    assert_eq!(installed(&taken, "builtin")["enabled"], true, "{taken}");

    // A plugin from a git address is a copy of its own, and what it
    // brings with it is there while it is.
    let brought = plugin.join("integrations/mail");
    fs::create_dir_all(&brought).unwrap();
    install(&brought, "send", "#!/bin/sh\necho mailed \"$1\"\n");
    fs::write(
        manifest(&brought, "integration"),
        r#"{"name":"Mail","use":"./send"}"#,
    )
    .unwrap();
    git(&plugin, &["init", "-q"]);
    git(&plugin, &["add", "."]);
    git(
        &plugin,
        &[
            "-c",
            "user.name=a",
            "-c",
            "user.email=a@b",
            "commit",
            "-qm",
            "plugin",
        ],
    );
    let (ok, out) = aries(&["plugin", "add", &format!("file://{folder}")]);
    assert!(ok, "{out}");
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    assert_eq!(installed(&listed, "watch")["source"], "git", "{listed}");
    assert!(service.0.path().join("plugins/watch/reply").is_file());
    let mail = installed(&listed, "mail");
    assert_eq!(
        (&mail["kind"], &mail["source"], &mail["from"]),
        (&json!("integration"), &json!("plugin"), &json!("watch")),
        "{listed}"
    );
    assert_eq!(
        installed(&listed, "watch")["requires"][1],
        json!({"id":"mail","name":"Mail","installed":true,"ready":true}),
        "{listed}"
    );
    assert_eq!(
        aries(&["use", "mail", "ada"]),
        (true, "mailed ada\n".into())
    );
    // All of it handed on as a file: the plugin's folder, the
    // integration it brings riding in it. Read back it is shown first,
    // and installed only when that is asked.
    let packed = ask(
        &mut socket,
        json!({"type":"plugin/pack","pluginId":"watch"}),
    )
    .await;
    assert_eq!(packed["payload"]["fileName"], "watch.aries", "{packed}");
    assert!(
        !packed["payload"]["about"].to_string().contains("s3cret"),
        "{packed}"
    );
    let read = ask(
        &mut socket,
        json!({"type":"plugin/unpack","archive":packed["payload"]["archive"]}),
    )
    .await;
    let about = &read["payload"]["about"];
    assert_eq!(about["root"], "watch", "{read}");
    assert_eq!(about["packages"][0]["here"], "installed", "{read}");
    assert!(
        about["packages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|package| package["id"] == "mail" && package["included"] == true),
        "{read}"
    );
    let token = read["payload"]["token"].clone();
    let done = ask(&mut socket, json!({"type":"plugin/install","token":token})).await;
    assert_eq!(done["payload"]["installed"]["root"], "watch", "{done}");
    assert_eq!(installed(&done, "watch")["source"], "file", "{done}");
    assert!(service.0.path().join("plugins/watch/reply").is_file());
    assert_eq!(
        aries(&["use", "mail", "ada"]),
        (true, "mailed ada\n".into())
    );
    // A file is installed once: its token is gone with what was read.
    let again = ask(&mut socket, json!({"type":"plugin/install","token":token})).await;
    assert_eq!(again["type"], "rpc_error", "{again}");
    let refused = ask(
        &mut socket,
        json!({"type":"plugin/unpack","archive":"bm90IGEgZmlsZQ=="}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error", "{refused}");
    // The same from a terminal: a file written, then added from.
    let handed = author.join("handed.aries");
    let (ok, out) = aries(&[
        "plugin",
        "pack",
        "watch",
        "--no-settings",
        handed.to_str().unwrap(),
    ]);
    assert!(
        ok && out.contains("watch\tplugin\tWatch\tin the file"),
        "{out}"
    );
    let (ok, out) = aries(&["plugin", "add", handed.to_str().unwrap()]);
    assert!(ok && out.contains("Installed Watch"), "{out}");
    // It goes when its plugin does, and not before.
    let (ok, out) = aries(&["plugin", "remove", "mail"]);
    assert!(!ok && out.contains("came with the plugin watch"), "{out}");
    assert!(aries(&["plugin", "remove", "watch"]).0);
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    assert!(
        listed["payload"]["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .all(|package| package["id"] != "mail"),
        "{listed}"
    );
}

#[tokio::test]
async fn a_command_runs_with_no_agent_and_only_so_often_a_day() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    // No `codex` here at all: a command needs no agent's CLI.
    service.cli("start");
    let mut socket = service.connect(true).await;
    let aries = |args: &[&str]| {
        let output = Command::new(service.0.path().join("bin/aries"))
            .args(args)
            .env("ARIES_SERVICE_HOME", service.0.path())
            .output()
            .unwrap();
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stdout).into_owned()
                + &String::from_utf8_lossy(&output.stderr),
        )
    };
    let nothing = ask(&mut socket,json!({"type":"schedule/create","name":"Empty",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    assert_eq!(nothing["type"], "rpc_error", "{nothing}");
    let created = ask(&mut socket,json!({"type":"schedule/create","name":"Sync","dailyLimit":2,
        "command":"echo \"synced $ARIES_VAR_WHAT in $PWD\"; echo ran >> ran",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    let id = created["payload"]["schedule"]["id"].clone();
    assert!(created["payload"]["schedule"]["nextRunAt"].is_null());
    let run = |what: &str| aries(&["trigger", "Sync", "--var", &format!("what={what}")]);
    assert!(run("one").0);
    assert!(run("two").0);
    file_with(&work.join("ran"), "ran\nran\n").await;
    // The day's two are had: a third is refused, and said so.
    let (ok, out) = run("three");
    assert!(!ok && out.contains("had its runs for today"), "{out}");
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    let runs = logs["payload"]["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 2, "{logs}");
    assert_eq!(runs[1]["status"], "completed", "{logs}");
    assert_eq!(
        runs[1]["output"],
        format!("synced one in {}", work.display())
    );
    assert!(runs[1]["agentId"].is_null(), "{logs}");
    let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
    assert_eq!(list["payload"]["schedules"][0]["runsToday"], 2, "{list}");
    // Asked for by hand it runs all the same; a command that fails says why.
    ask(
        &mut socket,
        json!({"type":"schedule/update","scheduleId":id,"command":"echo broken >&2; exit 4"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"schedule/run-once","scheduleId":id}),
    )
    .await;
    for _ in 0..100 {
        let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
        let last = &logs["payload"]["runs"][0];
        if last["status"] == "failed" {
            assert!(
                last["error"].as_str().unwrap().ends_with("broken"),
                "{logs}"
            );
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("The failing command never ended");
}

#[tokio::test]
async fn a_command_is_tried_before_it_is_kept() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    // Run where an automation would run it, and told what one is told.
    let tried = ask(
        &mut socket,
        json!({"type":"automation/try","command":"echo \"in $PWD\"; echo \"dir $ARIES_PROJECT_DIR\"; command -v aries >/dev/null && echo reaches","cwd":work}),
    )
    .await;
    assert_eq!(tried["type"], "automation/try/response", "{tried}");
    assert_eq!(tried["payload"]["ok"], true, "{tried}");
    let folder = work.to_str().unwrap();
    assert_eq!(
        tried["payload"]["output"],
        format!("in {folder}\ndir {folder}\nreaches"),
        "{tried}"
    );
    // One that fails says so, with the end of what it complained of.
    let failed = ask(
        &mut socket,
        json!({"type":"automation/try","command":"echo nearly; echo broken >&2; exit 3","cwd":work}),
    )
    .await;
    assert_eq!(failed["payload"]["ok"], false, "{failed}");
    assert!(
        failed["payload"]["output"]
            .as_str()
            .unwrap()
            .ends_with("broken"),
        "{failed}"
    );
    // Nothing is kept of either: no automation, no run.
    let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
    assert_eq!(list["payload"]["schedules"], json!([]), "{list}");
    // And it needs words to run, and somewhere to run them.
    for wrong in [
        json!({"type":"automation/try","command":"  ","cwd":work}),
        json!({"type":"automation/try","command":"true","cwd":"/nowhere/at/all"}),
    ] {
        let refused = ask(&mut socket, wrong.clone()).await;
        assert_eq!(refused["type"], "rpc_error", "{wrong}: {refused}");
    }
}

/// The runs of the automation `id`, newest first.
async fn runs_of(socket: &mut Socket, id: &Value) -> Vec<Value> {
    ask(socket, json!({"type":"schedule/logs","scheduleId":id})).await["payload"]["runs"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

#[tokio::test]
async fn a_run_the_service_stopped_under_is_started_again() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    // A `codex` whose turn never ends: the run is underway when the
    // service stops.
    install_provider(service.0.path());
    let cli = service.0.path().join("codex");
    let script = fs::read_to_string(&cli).unwrap();
    let hanging: String = script
        .lines()
        .filter(|line| !line.contains("turn/completed"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_ne!(hanging.len(), script.len());
    fs::write(&cli, hanging).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    fs::write(work.join("events"), "").unwrap();
    let created = ask(&mut socket,json!({"type":"schedule/create","name":"Reviews","prompt":"Review {{url}}",
        "cadence":{"type":"every","everyMs":300},"probe":"cat events",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    let id = created["payload"]["schedule"]["id"].clone();
    for _ in 0..100 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        if list["payload"]["schedules"][0]["primed"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    fs::write(
        work.join("events"),
        "{\"id\":\"pr-1\",\"vars\":{\"url\":\"https://x/pull/1\"}}\n",
    )
    .unwrap();
    for _ in 0..100 {
        if runs_of(&mut socket, &id).await.len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(runs_of(&mut socket, &id).await[0]["status"], "running");
    // The service stops under it, and starts again (an update does this).
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    // The one cut off is said to be, and what caused it starts another.
    for _ in 0..100 {
        if runs_of(&mut socket, &id).await.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let all = runs_of(&mut socket, &id).await;
    assert_eq!(all.len(), 2, "{all:?}");
    assert_eq!(all[1]["status"], "failed");
    assert_eq!(all[1]["error"], "The service stopped while it ran");
    assert_eq!(all[0]["event"]["id"], "pr-1");
    assert_eq!(all[0]["status"], "running");
}

#[tokio::test]
async fn a_probe_that_fails_is_not_paused_but_looks_later_with_why() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    let refused = ask(&mut socket,json!({"type":"schedule/create","prompt":"x","probe":"true",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":service.0.path(),"isolation":"local"}}})).await;
    assert_eq!(refused["type"], "rpc_error", "{refused}");
    let created = ask(&mut socket,json!({"type":"schedule/create","prompt":"x",
        "cadence":{"type":"every","everyMs":100},"probe":"echo gone >&2; exit 3",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":service.0.path(),"isolation":"local"}}})).await;
    assert_eq!(created["type"], "schedule/create/response", "{created}");
    for _ in 0..200 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        let schedule = &list["payload"]["schedules"][0];
        if schedule["probeFailures"] == 1 {
            assert_eq!(schedule["status"], "active", "{schedule}");
            assert!(
                schedule["probeError"].as_str().unwrap().ends_with("gone"),
                "{schedule}"
            );
            // Its cadence is a tenth of a second; it waits a minute now.
            let next = schedule["nextRunAt"].as_str().unwrap();
            let next = chrono::DateTime::parse_from_rfc3339(next).unwrap();
            let wait = next.signed_duration_since(chrono::Utc::now()).num_seconds();
            assert!((50..=60).contains(&wait), "{schedule}");
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("The probe was not run");
}

/// The real `claude`, signed in on this machine, through a whole turn:
/// `cargo test -p aries-service --test session live -- --ignored`.
#[tokio::test]
#[ignore = "runs the host's own Claude Code, on its account"]
async fn live_claude_asks_runs_and_stops() {
    PATIENCE.store(120, std::sync::atomic::Ordering::Relaxed);
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    // Started as from inside a session routed somewhere that answers
    // nothing: the agent must not go there.
    service.cli_with_env(
        "start",
        &[
            ("ANTHROPIC_BASE_URL", "http://127.0.0.1:9"),
            ("ANTHROPIC_AUTH_TOKEN", "not-a-token"),
            ("CLAUDECODE", "1"),
        ],
    );
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":cwd},
        "agent":{"config":{"provider":"claude","model":"haiku","modeId":"default"},
            "initialPrompt":"Run the shell command `echo aries-live > live.txt`, then reply with the single word done."}})).await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let agent = created["payload"]["agent"]["id"].clone();
    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(asked["request"]["name"], "Bash", "{asked}");
    assert!(!cwd.join("live.txt").exists());
    let commands = ask(
        &mut socket,
        json!({"type":"list_commands_request","agentId":agent}),
    )
    .await;
    assert!(
        commands["payload"]["commands"]
            .as_array()
            .is_some_and(|list| !list.is_empty()),
        "{commands}"
    );
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
        "requestId":asked["request"]["id"],"response":{"behavior":"allow"}}}),
    )
    .await;
    finished(&mut socket).await;
    assert_eq!(
        fs::read_to_string(cwd.join("live.txt")).unwrap().trim(),
        "aries-live"
    );
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    let call = rows
        .iter()
        .find(|row| row["item"]["type"] == "tool_call")
        .unwrap();
    assert_eq!(
        (&call["item"]["status"], &call["item"]["detail"]["type"]),
        (&json!("completed"), &json!("shell")),
        "{timeline}"
    );
    assert!(
        rows.last().unwrap()["item"]["text"]
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("done"),
        "{timeline}"
    );
    let record = &timeline["payload"]["agent"];
    assert!(record["persistence"]["sessionId"].is_string(), "{record}");
    assert!(
        record["lastUsage"]["contextWindowMaxTokens"]
            .as_u64()
            .unwrap()
            > 0,
        "{record}"
    );

    // In a mode that takes edits, a file is written without asking.
    let mode = ask(
        &mut socket,
        json!({"type":"set_agent_mode_request","agentId":agent,"modeId":"acceptEdits"}),
    )
    .await;
    assert_eq!(
        mode["payload"]["agent"]["currentModeId"], "acceptEdits",
        "{mode}"
    );
    let sent = ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,
        "text":"Use the Write tool to create note.txt containing the word hi. Then reply done."}),
    )
    .await;
    assert_eq!(sent["type"], "send_agent_message_response", "{sent}");
    loop {
        let frame = read(&mut socket).await;
        let kind = &frame["message"]["payload"]["event"]["type"];
        assert!(
            kind != "permission_requested" && kind != "turn_failed",
            "{frame}"
        );
        if kind == "turn_completed" {
            break;
        }
    }
    assert_eq!(
        fs::read_to_string(cwd.join("note.txt")).unwrap().trim(),
        "hi"
    );

    // Stopped while it waits to be allowed a command: nothing runs.
    ask(
        &mut socket,
        json!({"type":"set_agent_mode_request","agentId":agent,"modeId":"default"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,
        "text":"Run the shell command `echo second > second.txt`."}),
    )
    .await;
    until(&mut socket, "permission_requested").await;
    ask(
        &mut socket,
        json!({"type":"cancel_agent_request","agentId":agent}),
    )
    .await;
    until(&mut socket, "turn_canceled").await;
    assert!(!cwd.join("second.txt").exists());
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    let stopped = rows
        .iter()
        .rev()
        .find(|row| row["item"]["type"] == "tool_call")
        .unwrap();
    assert_eq!(stopped["item"]["status"], "canceled", "{timeline}");
    let record = &timeline["payload"]["agent"];
    assert_eq!(
        (&record["status"], &record["pendingPermissions"]),
        (&json!("idle"), &json!([])),
        "{record}"
    );
}

/// The real `codex`, as this machine has it set up.
#[tokio::test]
#[ignore = "runs the host's own Codex, on its account"]
async fn live_codex_replies() {
    PATIENCE.store(120, std::sync::atomic::Ordering::Relaxed);
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    service.cli_with_env(
        "start",
        &[
            ("CODEX_SANDBOX_NETWORK_DISABLED", "1"),
            ("CODEX_THREAD_ID", "not-a-thread"),
        ],
    );
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":fs::canonicalize(project.path()).unwrap()},
        "agent":{"config":{"provider":"codex"},
            "initialPrompt":"Run the shell command `echo aries-live` and then reply with the single word done."}})).await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    assert!(
        rows.iter()
            .any(|row| row["item"]["detail"]["type"] == "shell"
                && row["item"]["status"] == "completed"),
        "{timeline}"
    );
    assert!(
        rows.last().unwrap()["item"]["text"]
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("done"),
        "{timeline}"
    );
    assert!(timeline["payload"]["agent"]["persistence"]["sessionId"].is_string());
}

/// What the old service kept, in a home made for the test: a project
/// with a conversation whose words are in Claude Code's record, a
/// schedule that fell due while nothing ran, a relay, and another space.
#[tokio::test]
async fn the_first_start_brings_over_what_the_old_service_kept() {
    let user = tempfile::tempdir().unwrap();
    let home = user.path();
    let old = home.join(".paseo");
    fs::create_dir_all(old.join("projects")).unwrap();
    fs::create_dir_all(old.join("agents/p")).unwrap();
    fs::create_dir_all(old.join("schedules")).unwrap();
    fs::create_dir_all(home.join(".paseo-spaces/lin/agents")).unwrap();
    fs::create_dir_all(home.join(".claude/projects/-old-project")).unwrap();
    fs::create_dir_all(home.join(".aries")).unwrap();
    fs::write(
        old.join("projects/projects.json"),
        json!([{"projectId":"p1","rootPath":"/old/project","displayName":"project","kind":"git"}])
            .to_string(),
    )
    .unwrap();
    fs::write(old.join("projects/workspaces.json"),
        json!([{"workspaceId":"w1","projectId":"p1","cwd":"/old/project","kind":"local_checkout","title":"main"}]).to_string()).unwrap();
    fs::write(old.join("agents/p/a1.json"), json!({"id":"a1","provider":"claude","cwd":"/old/project","workspaceId":"w1",
        "title":"Fix it","lastModeId":"acceptEdits","config":{"model":"claude-opus-5-5","thinkingOptionId":"high"},
        "persistence":{"sessionId":"session-1"},"updatedAt":"2026-01-01T00:00:00Z"}).to_string()).unwrap();
    fs::write(
        old.join("agents/p/a2.json"),
        json!({"id":"a2","provider":"claude","cwd":"/old/project","internal":true}).to_string(),
    )
    .unwrap();
    fs::write(
        old.join("schedules/s1.json"),
        json!({"id":"s1","name":"Nightly","prompt":"check","status":"active",
        "cadence":{"type":"every","everyMs":3_600_000},"nextRunAt":"2020-01-01T00:00:00Z",
        "target":{"type":"new-agent","config":{"provider":"claude","cwd":"/old/project"}},
        "runs":[{"id":"r1","status":"completed"}]})
        .to_string(),
    )
    .unwrap();
    fs::write(old.join("config.json"), json!({"daemon":{"listen":"127.0.0.1:6767","relay":{"endpoint":"relay.example:8443","useTls":false}},
        "agents":{"providers":{"work":{"extends":"claude","env":{"CLAUDE_CONFIG_DIR":"/h/.claude-work"}},"opencode":{"enabled":false}}}}).to_string()).unwrap();
    fs::write(home.join(".paseo-spaces/lin/agents/b1.json"),
        json!({"id":"b1","provider":"codex","cwd":"/lin/project","persistence":{"sessionId":"thread-9"}}).to_string()).unwrap();
    fs::write(home.join(".claude/projects/-old-project/session-1.jsonl"), [
        json!({"type":"user","uuid":"u1","message":{"content":"fix it"}}),
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Fixed."}]}}),
        // Another conversation of Claude Code's, never one of Aries's.
    ].map(|entry| entry.to_string()).join("\n")).unwrap();
    fs::write(
        home.join(".claude/projects/-old-project/session-other.jsonl"),
        json!({"type":"user","message":{"content":"not Aries's"}}).to_string(),
    )
    .unwrap();
    let before = fs::read(old.join("agents/p/a1.json")).unwrap();

    let service = Service(
        tempfile::Builder::new()
            .prefix("service")
            .rand_bytes(0)
            .tempdir_in(home.join(".aries"))
            .unwrap(),
    );
    assert_eq!(service.0.path(), home.join(".aries/service"));
    let own = [("HOME", home.to_str().unwrap())];
    service.cli_with_env("start", &own);
    let mut socket = service.connect(true).await;
    let projects = ask(&mut socket, json!({"type":"project.list.request"})).await;
    assert_eq!(
        projects["payload"]["projects"][0]["projectRootPath"],
        "/old/project"
    );
    let agents = ask(&mut socket, json!({"type":"fetch_agents_request"})).await;
    let agents = agents["payload"]["entries"].as_array().unwrap();
    assert_eq!(agents.len(), 1, "{agents:?}");
    let agent = &agents[0];
    assert_eq!(
        (&agent["id"], &agent["title"], &agent["workspaceId"]),
        (&json!("a1"), &json!("Fix it"), &json!("w1"))
    );
    assert_eq!(
        (
            &agent["model"],
            &agent["thinkingOptionId"],
            &agent["currentModeId"]
        ),
        (
            &json!("claude-opus-5-5"),
            &json!("high"),
            &json!("acceptEdits")
        )
    );
    // What was said, from Claude Code's record of that session alone.
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":"a1"}),
    )
    .await;
    let said: Vec<_> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["item"]["text"].clone())
        .collect();
    assert_eq!(said, ["fix it", "Fixed."]);
    let schedules = ask(&mut socket, json!({"type":"schedule/list"})).await;
    let schedule = &schedules["payload"]["schedules"][0];
    assert_eq!(
        (&schedule["name"], &schedule["status"]),
        (&json!("Nightly"), &json!("active"))
    );
    assert!(
        schedule["nextRunAt"].as_str().unwrap() > "2026",
        "{schedule}"
    );
    let logs = ask(
        &mut socket,
        json!({"type":"schedule/logs","scheduleId":"s1"}),
    )
    .await;
    assert_eq!(logs["payload"]["runs"][0]["id"], "r1");
    let config = ask(&mut socket, json!({"type":"get_daemon_config_request"})).await;
    let config = &config["payload"]["config"];
    assert_eq!(
        config["daemon"],
        json!({"relay":{"endpoint":"relay.example:8443","useTls":false}})
    );
    assert_eq!(
        config["providers"],
        json!({"work":{"extends":"claude","env":{"CLAUDE_CONFIG_DIR":"/h/.claude-work"}}})
    );
    // The other space, in its own folder; the old folders as they were.
    let lin: Value =
        serde_json::from_slice(&fs::read(home.join(".aries/spaces/lin/state.json")).unwrap())
            .unwrap();
    assert_eq!(lin["agents"]["b1"]["persistence"]["sessionId"], "thread-9");
    assert_eq!(fs::read(old.join("agents/p/a1.json")).unwrap(), before);

    // Once: what is changed here since is not replaced by the old again.
    ask(
        &mut socket,
        json!({"type":"update_agent_request","agentId":"a1","name":"Renamed"}),
    )
    .await;
    service.cli_with_env("stop", &own);
    service.cli_with_env("start", &own);
    let mut socket = service.connect(true).await;
    let agents = ask(&mut socket, json!({"type":"fetch_agents_request"})).await;
    assert_eq!(agents["payload"]["entries"][0]["title"], "Renamed");
}

/// Whether the conversation `agent` waits to be looked at.
async fn attention(socket: &mut Socket, agent: &Value) -> Value {
    ask(
        socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await["payload"]["agent"]["requiresAttention"]
        .clone()
}

#[tokio::test]
async fn a_workspace_is_seen_put_away_and_brought_back() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"first"}})).await;
    let (agent, workspace) = (
        created["payload"]["agent"]["id"].clone(),
        created["payload"]["workspace"]["id"].clone(),
    );
    finished(&mut socket).await;
    assert_eq!(attention(&mut socket, &agent).await, true);
    let seen = ask(
        &mut socket,
        json!({"type":"workspace.clear_attention.request","workspaceId":workspace}),
    )
    .await;
    assert_eq!(seen["type"], "workspace.clear_attention.response", "{seen}");
    assert_eq!(attention(&mut socket, &agent).await, false);

    let count = |reply: Value| reply["payload"]["entries"].as_array().unwrap().len();
    let away = ask(
        &mut socket,
        json!({"type":"archive_workspace_request","workspaceId":workspace}),
    )
    .await;
    assert_eq!(away["type"], "archive_workspace_response", "{away}");
    assert_eq!(
        count(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        0
    );
    assert_eq!(
        count(ask(&mut socket, json!({"type":"fetch_agents_request"})).await),
        0
    );
    let back = ask(
        &mut socket,
        json!({"type":"workspace.archive.undo.request","workspaceId":workspace}),
    )
    .await;
    assert_eq!(back["type"], "workspace.archive.undo.response", "{back}");
    assert_eq!(
        count(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        1
    );
    assert_eq!(
        count(ask(&mut socket, json!({"type":"fetch_agents_request"})).await),
        1
    );
}

#[tokio::test]
async fn a_worktree_goes_with_its_last_conversation() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    git(&cwd, &["init", "-b", "main"]);
    fs::write(cwd.join("a.txt"), "a\n").unwrap();
    git(&cwd, &["add", "."]);
    git(&cwd, &["commit", "-m", "initial"]);
    service.cli("start");
    let mut socket = service.connect(true).await;
    let made = ask(
        &mut socket,
        json!({"type":"workspace.create.request","idempotencyKey":"k",
        "source":{"kind":"worktree","branchName":"feature","baseBranch":"main","cwd":cwd},
        "agent":{"config":{"provider":"codex"}}}),
    )
    .await;
    let workspace = made["payload"]["workspace"]["id"].clone();
    let first = made["payload"]["agent"]["id"].clone();
    let second = ask(
        &mut socket,
        json!({"type":"create_agent_request","workspaceId":workspace,"config":{"provider":"codex"}}),
    )
    .await["payload"]["agent"]["id"]
        .clone();
    let workspaces = |reply: Value| reply["payload"]["entries"].as_array().unwrap().len();

    // One of two put away: the worktree stays, with the other.
    ask(
        &mut socket,
        json!({"type":"archive_agent_request","agentId":first}),
    )
    .await;
    assert_eq!(
        workspaces(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        1
    );

    // The last one: the worktree goes with it, not left as a row with only its branch.
    ask(
        &mut socket,
        json!({"type":"archive_agent_request","agentId":second}),
    )
    .await;
    assert_eq!(
        workspaces(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        0
    );

    // Brought back out of the archive, it brings its worktree back.
    ask(
        &mut socket,
        json!({"type":"refresh_agent_request","agentId":second,"restore":true}),
    )
    .await;
    assert_eq!(
        workspaces(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        1
    );
}

#[tokio::test]
async fn copies_merges_and_a_restart() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    let project = tempfile::tempdir().unwrap();
    fs::create_dir(project.path().join("repo")).unwrap();
    let cwd = fs::canonicalize(project.path().join("repo")).unwrap();
    git(&cwd, &["init", "-b", "main"]);
    fs::write(cwd.join("notes.txt"), "one\n").unwrap();
    fs::create_dir(cwd.join("docs")).unwrap();
    fs::write(cwd.join("docs/a.md"), "a").unwrap();
    git(&cwd, &["add", "."]);
    git(&cwd, &["commit", "-m", "initial"]);
    service.cli("start");
    let mut socket = service.connect(true).await;
    let made = ask(
        &mut socket,
        json!({"type":"workspace.create.request","idempotencyKey":"k",
        "source":{"kind":"worktree","branchName":"feature","baseBranch":"main","cwd":cwd},
        "agent":{"config":{"provider":"codex"}}}),
    )
    .await;
    let tree = made["payload"]["workspace"]["workspaceDirectory"]
        .as_str()
        .unwrap()
        .to_owned();

    // A copy of a file, and of a folder with what is in it.
    for path in ["notes.txt", "notes.txt", "docs"] {
        let copied = ask(
            &mut socket,
            json!({"type":"fs.entry.duplicate.request","cwd":tree,"path":path}),
        )
        .await;
        assert!(copied["payload"]["error"].is_null(), "{copied}");
    }
    assert_eq!(
        fs::read_to_string(Path::new(&tree).join("notes copy.txt")).unwrap(),
        "one\n"
    );
    assert!(Path::new(&tree).join("notes copy 2.txt").exists());
    assert_eq!(
        fs::read_to_string(Path::new(&tree).join("docs copy/a.md")).unwrap(),
        "a"
    );

    // The worktree's branch into its base, which the project's folder has checked out.
    fs::write(Path::new(&tree).join("feature.txt"), "new\n").unwrap();
    git(Path::new(&tree), &["add", "feature.txt"]);
    git(Path::new(&tree), &["commit", "-m", "feature"]);
    let merged = ask(
        &mut socket,
        json!({"type":"checkout_merge_request","cwd":tree,"strategy":"merge"}),
    )
    .await;
    assert!(merged["payload"]["error"].is_null(), "{merged}");
    assert_eq!(
        fs::read_to_string(cwd.join("feature.txt")).unwrap(),
        "new\n"
    );

    // No install is under way, and stopping one that is not asks nothing.
    let installs = ask(&mut socket, json!({"type":"provider.installs.request"})).await;
    assert_eq!(installs["type"], "provider.installs.response", "{installs}");
    assert_eq!(installs["payload"]["installs"], json!([]), "{installs}");
    let stopped = ask(
        &mut socket,
        json!({"type":"provider.install.cancel.request","provider":"codex"}),
    )
    .await;
    assert_eq!(stopped["payload"]["provider"], "codex", "{stopped}");

    let said = ask(
        &mut socket,
        json!({"type":"provider_diagnostic_request","provider":"codex"}),
    )
    .await;
    assert!(
        said["payload"]["diagnostic"]
            .as_str()
            .unwrap()
            .contains("Binary:"),
        "{said}"
    );

    // The worktree's folder gone, and back from its branch.
    fs::remove_dir_all(&tree).unwrap();
    let back = ask(&mut socket, json!({"type":"workspace.recovery.restore.request","workspaceId":made["payload"]["workspace"]["id"]})).await;
    assert_eq!(
        back["type"], "workspace.recovery.restore.response",
        "{back}"
    );
    assert_eq!(
        fs::read_to_string(Path::new(&tree).join("feature.txt")).unwrap(),
        "new\n"
    );

    // Started again when asked, with what it had.
    let before = fs::read_to_string(service.0.path().join("aries.pid")).unwrap();
    let restarting = ask(
        &mut socket,
        json!({"type":"restart_server_request","reason":"test"}),
    )
    .await;
    assert_eq!(
        restarting["type"], "restart_server_response",
        "{restarting}"
    );
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if fs::read_to_string(service.0.path().join("aries.pid")).is_ok_and(|now| now != before) {
            break;
        }
    }
    assert_ne!(
        fs::read_to_string(service.0.path().join("aries.pid")).unwrap(),
        before
    );
    let mut socket = service.connect(true).await;
    let projects = ask(&mut socket, json!({"type":"project.list.request"})).await;
    assert_eq!(projects["payload"]["projects"].as_array().unwrap().len(), 1);
}

/// A `claude` with something running in the background, which stops it
/// when told and gives files back when asked.
const REWINDING_CLAUDE: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
    case "$line" in
        *'"subtype":"rewind_files"'*)
            printf '%s\n' "$line" >> rewound
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{}}}" ;;
        *'"subtype":"stop_task"'*) printf '%s\n' "$line" >> stopped ;;
        *'"type":"user"'*)
            printf '%s\n' "$line" >> prompts
            say '{"type":"system","subtype":"session_state_changed","state":"running"}'
            say '{"type":"system","subtype":"init","session_id":"session-1"}'
            say '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bg1","task_type":"local_bash","description":"Dev server"},{"task_id":"a1","task_type":"local_agent","subagent_type":"general-purpose","description":"Build W1"}]}'
            say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","model":"m","content":[{"type":"text","text":"ok"}]}}'
            say '{"type":"result","is_error":false}'
            say '{"type":"system","subtype":"session_state_changed","state":"idle"}' ;;
    esac
done
"#;

#[tokio::test]
async fn background_work_a_fork_and_going_back() {
    let user = tempfile::tempdir().unwrap();
    let home = user.path();
    let record = home.join(".claude/projects/-p");
    fs::create_dir_all(&record).unwrap();
    let first = "11111111-1111-4111-8111-111111111111";
    let second = "22222222-2222-4222-8222-222222222222";
    // Claude Code's record of the session, as it would have written it.
    fs::write(record.join("session-1.jsonl"), [
        json!({"type":"user","uuid":first,"sessionId":"session-1","message":{"content":"one"}}),
        json!({"type":"assistant","uuid":"a1","sessionId":"session-1","message":{"model":"m","content":[{"type":"text","text":"ok"}]}}),
        json!({"type":"user","uuid":second,"sessionId":"session-1","message":{"content":"two"}}),
        json!({"type":"assistant","uuid":"a2","sessionId":"session-1","message":{"model":"m","content":[{"type":"text","text":"ok"}]}}),
    ].map(|entry| entry.to_string()).join("\n")).unwrap();
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "claude", REWINDING_CLAUDE);
    let own = [("HOME", home.to_str().unwrap())];
    service.cli_with_env("start", &own);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"one","clientMessageId":first}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;
    ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,"text":"two","messageId":second})).await;
    finished(&mut socket).await;
    // Each message went to Claude Code under its own id.
    let prompts = fs::read_to_string(service.0.path().join("prompts")).unwrap();
    assert!(
        prompts.contains(&format!("\"uuid\":\"{first}\""))
            && prompts.contains(&format!("\"uuid\":\"{second}\"")),
        "{prompts}"
    );

    let running = ask(
        &mut socket,
        json!({"type":"agent.background_work.list.request","agentId":agent}),
    )
    .await;
    assert_eq!(
        running["payload"]["items"],
        json!([{"id":"bg1","kind":"local_bash","description":"Dev server",
        "command":null,"canStop":true,"stopToken":"bg1"}]),
        "{running}"
    );
    ask(&mut socket, json!({"type":"agent.background_work.stop.request","agentId":agent,"itemId":"bg1","stopToken":"bg1"})).await;

    let fork = ask(
        &mut socket,
        json!({"type":"agent.fork_context.request","agentId":agent}),
    )
    .await;
    let attachment = &fork["payload"]["attachment"];
    let words = fs::read_to_string(attachment["path"].as_str().unwrap()).unwrap();
    assert!(
        words.contains("## User\n\ntwo") && words.contains("## Assistant\n\nok"),
        "{words}"
    );
    // What a new conversation is given to read is taken as an upload is.
    let next = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"go on","attachments":[attachment]}})).await;
    assert_eq!(next["type"], "workspace.create.response", "{next}");
    finished(&mut socket).await;

    // Where a client that has it all open stands in its stream.
    let place = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await["payload"]["endCursor"]
        .clone();

    // Back to before the second message, files and conversation both.
    let id = "rewind-1";
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent.rewind.request","requestId":id,
        "agentId":agent,"messageId":second,"mode":"both"}}),
    )
    .await;
    let done = loop {
        let frame = read(&mut socket).await;
        if frame["message"]["type"] == "agent.rewind.response" {
            break frame["message"]["payload"].clone();
        }
    };
    assert_eq!(
        (&done["requestId"], &done["error"]),
        (&json!(id), &Value::Null),
        "{done}"
    );
    assert!(
        fs::read_to_string(service.0.path().join("rewound"))
            .unwrap()
            .contains(&format!("\"user_message_id\":\"{second}\""))
    );
    assert!(
        fs::read_to_string(service.0.path().join("stopped"))
            .unwrap()
            .contains("\"task_id\":\"bg1\"")
    );
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let said: Vec<_> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["item"]["text"].clone())
        .collect();
    assert_eq!(said, ["one", "ok"]);
    // A client that kept its place from before the rewind, in what was taken
    // away, is given the conversation as it now is: "what came after" would
    // leave the message taken back on its screen.
    let kept = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent,"direction":"after","cursor":place}),
    )
    .await;
    assert_eq!(kept["payload"]["reset"], true, "{kept}");
    let said: Vec<_> = kept["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["item"]["text"].clone())
        .collect();
    assert_eq!(said, ["one", "ok"]);
    // A session of its own, Claude Code's record of it ending where the conversation now does.
    let session = timeline["payload"]["agent"]["persistence"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(session, "session-1");
    let kept = fs::read_to_string(record.join(format!("{session}.jsonl"))).unwrap();
    assert_eq!(kept.lines().count(), 2);
    assert!(
        kept.contains(&session) && !kept.contains("session-1"),
        "{kept}"
    );
    assert_eq!(
        fs::read_to_string(record.join("session-1.jsonl"))
            .unwrap()
            .lines()
            .count(),
        4
    );

    // A session the CLI has and Aries does not, listed and taken in.
    fs::write(record.join("other-9.jsonl"),
        json!({"type":"user","uuid":"u","sessionId":"other-9","cwd":service.0.path(),"message":{"content":"from a terminal"}}).to_string()).unwrap();
    let recent = ask(
        &mut socket,
        json!({"type":"fetch_recent_provider_sessions_request","limit":50,"providers":["claude"]}),
    )
    .await;
    let listed: Vec<_> = recent["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["providerHandleId"].clone())
        .collect();
    assert!(
        listed.contains(&json!("other-9")) && !listed.contains(&json!(session)),
        "{recent}"
    );
    // Asked of every agent, as Aries asks: only Claude Code gives it, not
    // Antigravity or Gemini CLI under their names too.
    let everyone = ask(
        &mut socket,
        json!({"type":"fetch_recent_provider_sessions_request","limit":50,"providers":["claude","antigravity","gemini"]}),
    )
    .await;
    let given: Vec<_> = everyone["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["providerHandleId"] == "other-9")
        .map(|entry| entry["providerId"].clone())
        .collect();
    assert_eq!(given, [json!("claude")], "{everyone}");
    // As a project to bring in: its folder, with the session Aries does
    // not have, not the one it has.
    let scanned = ask(&mut socket, json!({"type":"import.projects.request"})).await;
    let projects = scanned["payload"]["projects"].as_array().unwrap();
    let here = projects
        .iter()
        .find(|project| project["path"] == json!(service.0.path()))
        .unwrap_or_else(|| panic!("{scanned}"));
    let handles: Vec<_> = here["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["providerHandleId"].clone())
        .collect();
    assert!(
        handles.contains(&json!("other-9")) && !handles.contains(&json!(session)),
        "{scanned}"
    );
    assert_eq!(here["threads"], json!(handles.len()));
    assert_eq!(here["sources"], json!(["claude"]));
    let taken = ask(&mut socket, json!({"type":"import_agent_request","providerId":"claude","providerHandleId":"other-9","cwd":service.0.path()})).await;
    assert_eq!(
        (
            &taken["payload"]["status"],
            &taken["payload"]["agent"]["title"]
        ),
        (&json!("agent_created"), &json!("from a terminal")),
        "{taken}"
    );
    let theirs = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":taken["payload"]["agent"]["id"]}),
    )
    .await;
    assert_eq!(
        theirs["payload"]["entries"][0]["item"]["text"],
        "from a terminal"
    );
}

/// A conversation resumed in a terminal: what is said there comes into
/// Aries, once and in its place, and the next message from here goes to a
/// process that knows of it.
#[tokio::test]
async fn what_is_said_in_a_terminal_comes_into_the_conversation() {
    let user = tempfile::tempdir().unwrap();
    let folder = user.path().join(".claude/projects/-p");
    fs::create_dir_all(&folder).unwrap();
    let record = folder.join("session-1.jsonl");
    let write = |entries: &[Value]| {
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&record)
            .unwrap();
        for entry in entries {
            writeln!(file, "{entry}").unwrap();
        }
    };
    let person = |id: &str, at: &str, text: &str| json!({"type":"user","uuid":id,"timestamp":at,"message":{"content":text}});
    let reply = |text: &str| json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":text}]}});
    let (first, second) = (
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    );
    // Before any turn the test runs ended, and after all of them.
    let (before, after) = ("2020-01-01T00:00:00Z", "2099-01-01T00:00:00Z");

    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
printf '%s\n' "$*" >> args
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        say '{"type":"system","subtype":"init","session_id":"session-1"}'
        say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[{"type":"text","text":"ok"}]}}'
        say '{"type":"result","is_error":false}' ;;
    esac
done
"#,
    );
    service.cli_with_env("start", &[("HOME", user.path().to_str().unwrap())]);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"one","clientMessageId":first}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;

    async fn refresh(socket: &mut Socket, agent: &Value) {
        let done = ask(
            socket,
            json!({"type":"refresh_agent_request","agentId":agent}),
        )
        .await;
        assert_eq!(done["type"], "refresh_agent_response", "{done}");
    }
    /// What the conversation says, a call by how it stands.
    async fn said(socket: &mut Socket, agent: &Value) -> Vec<String> {
        let timeline = ask(
            socket,
            json!({"type":"fetch_agent_timeline_request","agentId":agent}),
        )
        .await;
        timeline["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                let item = &row["item"];
                item["text"]
                    .as_str()
                    .or(item["status"].as_str())
                    .unwrap()
                    .to_owned()
            })
            .collect()
    }

    // What ran here is in the record too, and is not read again.
    write(&[person(first, before, "one"), reply("ok")]);
    refresh(&mut socket, &agent).await;
    assert_eq!(said(&mut socket, &agent).await, ["one", "ok"]);

    // A turn in a terminal, read in the middle of a command.
    write(&[
        person("t1", after, "from a terminal"),
        json!({"type":"assistant","message":{"model":"m","content":[{"type":"tool_use","id":"c1","name":"Bash","input":{"command":"ls"}}]}}),
    ]);
    send(&mut socket, json!({"type":"session","message":{"type":"refresh_agent_request","agentId":agent,"requestId":"r"}})).await;
    // A client with it open is told to load it again.
    let told = loop {
        let frame = read(&mut socket).await;
        if frame["message"]["type"] == "agent.timeline.replacement" {
            break frame["message"]["payload"]["agentId"].clone();
        }
    };
    assert_eq!(told, agent);
    assert_eq!(
        said(&mut socket, &agent).await,
        ["one", "ok", "from a terminal", "running"]
    );

    // The rest of it, the service having started again meanwhile.
    service.cli("stop");
    write(&[
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"c1","content":"a.txt"}]}}),
        reply("One file."),
    ]);
    service.cli_with_env("start", &[("HOME", user.path().to_str().unwrap())]);
    let mut socket = service.connect(true).await;
    for _ in 0..2 {
        refresh(&mut socket, &agent).await;
        assert_eq!(
            said(&mut socket, &agent).await,
            ["one", "ok", "from a terminal", "completed", "One file."]
        );
    }

    // From here: the process that takes it stays for the next message.
    ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,"text":"two","messageId":second})).await;
    finished(&mut socket).await;
    let starts = || {
        fs::read_to_string(service.0.path().join("args"))
            .unwrap()
            .lines()
            .count()
    };
    assert_eq!(starts(), 2);

    // Said in the terminal and not read yet when the next message is sent
    // from here: it goes before it, and a new process resumes them both.
    write(&[
        person(second, before, "two"),
        reply("ok"),
        person("t2", after, "again"),
        reply("yes"),
    ]);
    // As if written well after the last turn here ended.
    let later = std::time::SystemTime::now() + Duration::from_secs(60);
    fs::File::options()
        .append(true)
        .open(&record)
        .unwrap()
        .set_modified(later)
        .unwrap();
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"three"}),
    )
    .await;
    finished(&mut socket).await;
    let all = [
        "one",
        "ok",
        "from a terminal",
        "completed",
        "One file.",
        "two",
        "ok",
        "again",
        "yes",
        "three",
        "ok",
    ];
    assert_eq!(said(&mut socket, &agent).await, all);
    assert_eq!(starts(), 3);
    let args = fs::read_to_string(service.0.path().join("args")).unwrap();
    assert!(
        args.lines().last().unwrap().contains("--resume session-1"),
        "{args}"
    );

    // All of it is here: nothing is read twice.
    refresh(&mut socket, &agent).await;
    assert_eq!(said(&mut socket, &agent).await, all);
}

/// Codex's record names messages its own way: a turn the service stopped
/// under is not taken for one of a terminal's, and one of a terminal's is.
#[tokio::test]
async fn a_codex_turn_cut_short_is_not_read_as_a_terminal_s() {
    let user = tempfile::tempdir().unwrap();
    let folder = user.path().join(".codex/sessions/2026/01/01");
    fs::create_dir_all(&folder).unwrap();
    let record = folder.join("rollout-2026-01-01-thread-1.jsonl");
    let done = |at: &str, kind: &str, id: &str, text: &str| {
        json!({"type":"event_msg","timestamp":at,"payload":{"type":"item_completed",
            "item":{"type":kind,"id":id,"content":[{"type":"text","text":text}]}}})
        .to_string()
            + "\n"
    };
    let here = done("2026-01-01T00:00:01Z", "UserMessage", "item-1", "go");
    fs::write(&record, &here).unwrap();

    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    fs::write(
        home.join("state.json"),
        json!({"projects":{},"workspaces":{},"agents":{"a1":{"id":"a1","provider":"codex","cwd":home,
            "status":"running","persistence":{"sessionId":"thread-1"},"updatedAt":"2026-01-01T00:00:00Z"}}})
        .to_string(),
    )
    .unwrap();
    fs::create_dir_all(home.join("timelines")).unwrap();
    fs::write(
        home.join("timelines/a1.jsonl"),
        json!({"s":1,"e":1,"i":{"type":"user_message","text":"go","messageId":"m1"}}).to_string()
            + "\n",
    )
    .unwrap();
    service.cli_with_env("start", &[("HOME", user.path().to_str().unwrap())]);
    let mut socket = service.connect(true).await;
    let there =
        here + &done(
            "2099-01-01T00:00:00Z",
            "UserMessage",
            "item-2",
            "from a terminal",
        ) + &done("2099-01-01T00:00:01Z", "AgentMessage", "item-3", "yes");
    for (written, wanted) in [
        (None, vec!["go"]),
        (Some(there), vec!["go", "from a terminal", "yes"]),
    ] {
        if let Some(written) = written {
            fs::write(&record, written).unwrap();
        }
        ask(
            &mut socket,
            json!({"type":"refresh_agent_request","agentId":"a1"}),
        )
        .await;
        let timeline = ask(
            &mut socket,
            json!({"type":"fetch_agent_timeline_request","agentId":"a1"}),
        )
        .await;
        let said: Vec<_> = timeline["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["item"]["text"].as_str().unwrap())
            .collect();
        assert_eq!(said, wanted, "{timeline}");
    }
}

/// Going back, with the real Claude Code: its files and its memory.
#[tokio::test]
#[ignore = "runs the host's own Claude Code, on its account"]
async fn live_claude_goes_back_to_before_a_message() {
    PATIENCE.store(120, std::sync::atomic::Ordering::Relaxed);
    let service = Service(tempfile::tempdir().unwrap());
    let project = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(project.path()).unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let (first, second) = (
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    );
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":cwd},
        "agent":{"config":{"provider":"claude","model":"haiku","modeId":"acceptEdits"},"clientMessageId":first,
            "initialPrompt":"Use the Write tool to create a.txt containing exactly the word one. Then reply done."}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;
    assert_eq!(fs::read_to_string(cwd.join("a.txt")).unwrap().trim(), "one");
    ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,"messageId":second,
        "text":"Use the Write tool to overwrite a.txt so it contains exactly the word two. Then reply done."})).await;
    finished(&mut socket).await;
    assert_eq!(fs::read_to_string(cwd.join("a.txt")).unwrap().trim(), "two");

    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent.rewind.request","requestId":"r",
        "agentId":agent,"messageId":second,"mode":"both"}}),
    )
    .await;
    let done = loop {
        let frame = read(&mut socket).await;
        if frame["message"]["type"] == "agent.rewind.response" {
            break frame["message"]["payload"].clone();
        }
    };
    assert_eq!(done["error"], Value::Null, "{done}");
    assert_eq!(fs::read_to_string(cwd.join("a.txt")).unwrap().trim(), "one");
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let asked: Vec<_> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["item"]["type"] == "user_message")
        .collect();
    assert_eq!(asked.len(), 1, "{timeline}");

    // It goes on from there, with no memory of what was taken back.
    ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,
        "text":"Without using any tools: how many times have I asked you to write a.txt in this conversation? Reply with just the number."})).await;
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let last = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["item"]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(last.contains('1') && !last.contains('2'), "{last}");
}

/// A phone lists a project by its workspaces and starts a conversation in
/// one: a folder added as a project has its own from the start, and one
/// added before that was so gets it when the service next starts.
#[tokio::test]
async fn a_project_added_has_its_folder_s_workspace() {
    let service = Service(tempfile::tempdir().unwrap());
    let added = service.0.path().join("added");
    let earlier = service.0.path().join("earlier");
    fs::create_dir_all(&added).unwrap();
    fs::create_dir_all(&earlier).unwrap();
    let earlier = fs::canonicalize(&earlier).unwrap();
    // As the service kept a project added before: no workspace with it.
    fs::write(
        service.0.path().join("state.json"),
        json!({"projects":{"p-earlier":{"projectId":"p-earlier","projectRootPath":earlier,
            "projectDisplayName":"earlier","projectKind":"directory"}},"workspaces":{},"agents":{}})
        .to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let folders = |reply: Value| -> Vec<String> {
        let mut list: Vec<String> = reply["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|workspace| workspace["name"].as_str().unwrap().to_owned())
            .collect();
        list.sort();
        list
    };
    assert_eq!(
        folders(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        ["earlier"]
    );
    let reply = ask(
        &mut socket,
        json!({"type":"project.add.request","cwd":added}),
    )
    .await;
    assert_eq!(reply["type"], "project.add.response", "{reply}");
    let project = reply["payload"]["project"]["projectId"].clone();
    let listed = ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await;
    let workspace = listed["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|workspace| workspace["projectId"] == project)
        .expect("the added folder's workspace")
        .clone();
    assert_eq!(
        workspace["workspaceDirectory"],
        reply["payload"]["project"]["projectRootPath"]
    );
    // Added again: the same project, the same workspace.
    ask(
        &mut socket,
        json!({"type":"project.add.request","cwd":added}),
    )
    .await;
    assert_eq!(
        folders(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        ["added", "earlier"]
    );
    service.cli("stop");
}

/// A conversation taken out of the archive comes back where a client can
/// show it: its workspace was archived with it, and is listed again.
#[tokio::test]
async fn a_conversation_restored_brings_its_workspace_back() {
    let service = Service(tempfile::tempdir().unwrap());
    let folder = service.0.path().join("project");
    fs::create_dir_all(&folder).unwrap();
    let folder = fs::canonicalize(&folder).unwrap();
    let at = "2026-11-12T08:58:53.000Z";
    let conversation = |id: &str| {
        json!({"id":id,"provider":"claude","cwd":folder,"workspaceId":"w1","status":"idle","title":id,
            "archivedAt":at,"persistence":{},"createdAt":at,"updatedAt":at})
    };
    fs::write(
        service.0.path().join("state.json"),
        json!({
            "projects":{"p1":{"projectId":"p1","projectRootPath":folder,"projectDisplayName":"project","projectKind":"directory"}},
            "workspaces":{"w1":{"id":"w1","projectId":"p1","projectRootPath":folder,"workspaceDirectory":folder,
                "name":"project","workspaceKind":"directory","archivedAt":at}},
            "agents":{"kept":conversation("kept"),"other":conversation("other")}
        })
        .to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let ids = |reply: Value| -> Vec<String> {
        reply["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap().to_owned())
            .collect()
    };
    // Archived: neither is listed, both are in the history.
    assert!(ids(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await).is_empty());
    assert!(ids(ask(&mut socket, json!({"type":"fetch_agents_request"})).await).is_empty());
    assert_eq!(
        ids(ask(&mut socket, json!({"type":"fetch_agent_history_request"})).await).len(),
        2
    );
    let restored = ask(
        &mut socket,
        json!({"type":"refresh_agent_request","agentId":"kept","restore":true}),
    )
    .await;
    assert!(
        restored["payload"]["agent"]["archivedAt"].is_null(),
        "{restored}"
    );
    assert_eq!(
        ids(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await),
        ["w1"]
    );
    // The one asked for, not the workspace's other conversations.
    assert_eq!(
        ids(ask(&mut socket, json!({"type":"fetch_agents_request"})).await),
        ["kept"]
    );
    service.cli("stop");
}

/// Codex as far as its archive goes: a thread taken out of it is listed again.
const ARCHIVING_CODEX: &str = r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) ;;
        *'"method":"thread/unarchive"'*)
            thread=$(printf '%s' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
            mv "$HOME/.codex/archived_sessions/rollout-1-$thread.jsonl" "$HOME/.codex/sessions/2026/01/01/" ;;
        *) continue ;;
    esac
    printf '{"id":%s,"result":{}}\n' "$id"
done
"#;

/// A conversation deleted out of the archive takes with it all that Aries
/// kept of it, and leaves its CLI's own session, which is then one to import.
#[tokio::test]
async fn an_archived_conversation_deleted_can_be_imported_again() {
    let user = tempfile::tempdir().unwrap();
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    install(home, "codex", ARCHIVING_CODEX);
    let folder = home.join("project");
    fs::create_dir_all(&folder).unwrap();
    let folder = fs::canonicalize(&folder).unwrap();

    let claude = user.path().join(".claude/projects/-p");
    fs::create_dir_all(&claude).unwrap();
    for session in ["s-gone", "s-worker", "s-kept"] {
        fs::write(
            claude.join(format!("{session}.jsonl")),
            json!({"type":"user","uuid":"u","sessionId":session,"cwd":folder,"message":{"content":session}}).to_string(),
        )
        .unwrap();
    }
    let codex = user.path().join(".codex");
    fs::create_dir_all(codex.join("sessions/2026/01/01")).unwrap();
    fs::create_dir_all(codex.join("archived_sessions")).unwrap();
    fs::write(
        codex.join("archived_sessions/rollout-1-t-gone.jsonl"),
        [
            json!({"type":"session_meta","payload":{"id":"t-gone","cwd":folder}}),
            json!({"type":"event_msg","timestamp":"2026-01-01T00:00:00Z","payload":{"type":"user_message","message":"t-gone"}}),
        ]
        .map(|line| line.to_string() + "\n")
        .concat(),
    )
    .unwrap();

    let at = "2026-11-12T08:58:53.000Z";
    let agent = |id: &str, provider: &str, session: &str, archived: bool, more: Value| {
        let mut agent = json!({"id":id,"provider":provider,"cwd":folder,"workspaceId":"w1","status":"idle","title":id,
            "archivedAt":if archived { json!(at) } else { Value::Null },
            "persistence":{"sessionId":session},"createdAt":at,"updatedAt":at});
        for (key, value) in more.as_object().unwrap() {
            agent[key] = value.clone();
        }
        (id.to_owned(), agent)
    };
    let under = |visibility: &str| json!({"parentAgentId":"gone","lineage":{"parentAgentId":"gone","rootAgentId":"gone","visibility":visibility}});
    let agents: serde_json::Map<String, Value> = [
        agent("gone", "claude", "s-gone", true, json!({})),
        agent("worker", "claude", "s-worker", true, under("supervised")),
        agent("promoted", "claude", "s-promoted", true, under("promoted")),
        agent("thread", "codex", "t-gone", true, json!({})),
        agent("kept", "claude", "s-kept", false, json!({})),
    ]
    .into_iter()
    .collect();
    fs::write(
        home.join("state.json"),
        json!({
            "projects":{"p1":{"projectId":"p1","projectRootPath":folder,"projectDisplayName":"project","projectKind":"directory"}},
            "workspaces":{"w1":{"id":"w1","projectId":"p1","projectRootPath":folder,"workspaceDirectory":folder,
                "name":"project","workspaceKind":"directory"}},
            "agents":agents,
            "creations":{"key":"gone"},
            "subagents":{"gone":[{"id":"sub","parentAgentId":"gone"}]}
        })
        .to_string(),
    )
    .unwrap();
    let kept_files = |agent: &str| {
        [
            home.join(format!("timelines/{agent}.jsonl")),
            home.join(format!("timelines/{agent}.subs/sub.jsonl")),
            home.join(format!("pictures/{agent}/m1-0.png")),
        ]
    };
    for path in kept_files("gone").into_iter().chain(kept_files("kept")) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            path,
            json!({"s":1,"e":1,"i":{"type":"user_message","text":"hi"}}).to_string() + "\n",
        )
        .unwrap();
    }

    let own = [("HOME", user.path().to_str().unwrap())];
    service.cli_with_env("start", &own);
    let mut socket = service.connect(true).await;
    let recent = json!({"type":"fetch_recent_provider_sessions_request","limit":50,"providers":["claude","codex"]});
    let importable = |reply: Value| -> Vec<String> {
        let mut ids: Vec<String> = reply["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["providerHandleId"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        ids
    };
    // Archived, a conversation is in Aries all the same.
    assert!(importable(ask(&mut socket, recent.clone()).await).is_empty());

    // With one that is not archived among them, none goes.
    let refused = ask(
        &mut socket,
        json!({"type":"delete_agents_request","agentIds":["gone","kept"]}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error", "{refused}");
    assert!(kept_files("gone").iter().all(|path| path.exists()));

    let mut other = service.connect(true).await;
    let deleted = ask(
        &mut socket,
        json!({"type":"delete_agents_request","agentIds":["gone","thread","never-was"]}),
    )
    .await;
    assert_eq!(
        deleted["payload"]["agentIds"],
        json!(["gone", "worker", "thread"]),
        "{deleted}"
    );
    // Every client hears of each.
    for id in ["gone", "worker", "thread"] {
        let heard = loop {
            let frame = read(&mut other).await;
            if frame["message"]["type"] == "agent_update" {
                break frame["message"]["payload"].clone();
            }
        };
        assert_eq!(heard, json!({"kind":"remove","agentId":id}));
    }
    assert!(kept_files("gone").iter().all(|path| !path.exists()));
    assert!(!home.join("timelines/gone.subs").exists() && !home.join("pictures/gone").exists());
    assert!(kept_files("kept").iter().all(|path| path.exists()));

    // Codex is told in the background.
    let wanted = ["s-gone", "s-worker", "t-gone"];
    let mut found = Vec::new();
    for _ in 0..100 {
        found = importable(ask(&mut socket, recent.clone()).await);
        if found == wanted {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(found, wanted);

    // Gone for good, and back as a conversation of its own when imported.
    service.cli("stop");
    let state: Value = serde_json::from_slice(&fs::read(home.join("state.json")).unwrap()).unwrap();
    let left: Vec<&String> = state["agents"].as_object().unwrap().keys().collect();
    assert_eq!(left, ["kept", "promoted"]);
    assert_eq!(
        (&state["creations"], &state["subagents"]),
        (&json!({}), &json!({}))
    );
    service.cli_with_env("start", &own);
    let mut socket = service.connect(true).await;
    let taken = ask(
        &mut socket,
        json!({"type":"import_agent_request","providerId":"claude","providerHandleId":"s-gone","cwd":folder}),
    )
    .await;
    assert_eq!(taken["payload"]["status"], "agent_created", "{taken}");
    assert_ne!(taken["payload"]["agent"]["id"], "gone");
}

/// Choosing a folder to add as a project: a folder that is no project yet
/// says which folders it holds, and nothing of its files.
#[tokio::test]
async fn a_folder_that_is_no_project_lists_its_folders_alone() {
    let service = Service(tempfile::tempdir().unwrap());
    let outside = tempfile::tempdir().unwrap();
    let outside = fs::canonicalize(outside.path()).unwrap();
    fs::create_dir_all(outside.join("code")).unwrap();
    fs::create_dir_all(outside.join("docs")).unwrap();
    fs::write(outside.join("notes.txt"), "private").unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let listed = ask(
        &mut socket,
        json!({"type":"file_explorer_request","cwd":outside,"path":".","mode":"list"}),
    )
    .await;
    assert_eq!(listed["type"], "file_explorer_response", "{listed}");
    assert_eq!(listed["payload"]["cwd"], json!(outside));
    let names: Vec<&str> = listed["payload"]["directory"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["code", "docs"]);
    // Nothing else of it: not a file's text, not a folder under it by a
    // path of the request's, not a change.
    for refused in [
        json!({"type":"file_explorer_request","cwd":outside,"path":"notes.txt","mode":"file"}),
        json!({"type":"file_explorer_request","cwd":outside,"path":"code","mode":"list"}),
        json!({"type":"fs.entry.create.request","cwd":outside,"path":".","name":"made","kind":"directory"}),
    ] {
        let reply = ask(&mut socket, refused.clone()).await;
        assert_eq!(reply["type"], "rpc_error", "{refused} → {reply}");
    }
    assert!(!outside.join("made").exists());
    service.cli("stop");
}

#[tokio::test]
async fn a_conversation_s_artifacts_are_the_files_it_made_that_are_there() {
    let service = Service(tempfile::tempdir().unwrap());
    // A `codex` whose turn writes a page and says where a picture is.
    install(
        service.0.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"t-1\"}}}" ;;
        *'"method":"turn/start"'*)
            mkdir -p out && printf '<p>hi</p>' > out/page.html && printf 'x' > shot.png
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"turn-1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"turn-1"}}}'
            say "{\"method\":\"item/completed\",\"params\":{\"item\":{\"type\":\"fileChange\",\"id\":\"f1\",\"status\":\"completed\",\"changes\":[{\"path\":\"$PWD/out/page.html\",\"kind\":{\"type\":\"add\"},\"diff\":\"<p>hi</p>\"}]}}}"
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"m1","text":"Saved `shot.png` and the page; see also missing.png"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}' ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"make it"}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;
    for scope in ["agent", "project"] {
        let answer = ask(
            &mut socket,
            json!({"type":"agent.artifacts.request","agentId":agent,"scope":scope}),
        )
        .await;
        assert_eq!(answer["type"], "agent.artifacts.response", "{answer}");
        let mut names: Vec<_> = answer["payload"]["artifacts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| {
                (
                    a["name"].as_str().unwrap().to_owned(),
                    a["kind"].as_str().unwrap().to_owned(),
                    a["source"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                (
                    "page.html".to_owned(),
                    "page".to_owned(),
                    "written".to_owned()
                ),
                (
                    "shot.png".to_owned(),
                    "image".to_owned(),
                    "named".to_owned()
                ),
            ],
            "{answer}"
        );
    }
    // What it made is read by its folder and name, as the phone does for a
    // file that may be outside every workspace; nothing else beside it is.
    let listed = ask(
        &mut socket,
        json!({"type":"agent.artifacts.request","agentId":agent,"scope":"agent"}),
    )
    .await;
    let page = listed["payload"]["artifacts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "page.html")
        .unwrap()["path"]
        .as_str()
        .unwrap()
        .to_owned();
    let folder = std::path::Path::new(&page).parent().unwrap();
    std::fs::write(folder.join("secret.txt"), "no").unwrap();
    let read = ask(
        &mut socket,
        json!({"type":"file_explorer_request","cwd":folder,"path":"page.html",
        "mode":"file","artifactOf":agent}),
    )
    .await;
    assert_eq!(read["payload"]["file"]["content"], "<p>hi</p>", "{read}");
    for (path, by) in [
        ("secret.txt", agent.clone()),
        ("page.html", json!("someone-else")),
    ] {
        let refused = ask(
            &mut socket,
            json!({"type":"file_explorer_request","cwd":folder,"path":path,
            "mode":"file","artifactOf":by}),
        )
        .await;
        assert_eq!(refused["type"], "rpc_error", "{path} → {refused}");
    }
}

#[tokio::test]
async fn a_session_claude_code_no_longer_has_goes_on_in_a_new_one() {
    let service = Service(tempfile::tempdir().unwrap());
    // A `claude` that resumes no session: asked to, it says it has none
    // and stops; started afresh, it begins `fresh-N` and replies.
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
printf '%s\n' "$*" >> args
say() { printf '%s\n' "$1"; }
n=$(cat starts 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > starts
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        printf '%s\n' "$line" >> sent
        case " $* " in
            *" --resume "*)
                say '{"type":"result","is_error":true,"errors":["No conversation found with session ID: gone"]}'
                exit 1 ;;
        esac
        say "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"fresh-$n\"}"
        say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[{"type":"text","text":"ok"}]}}'
        say '{"type":"result","is_error":false}' ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"first"}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;
    // Its process gone, the next message resumes `fresh-1`, which it has not.
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"second"}),
    )
    .await;
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let kinds: Vec<_> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["item"]["type"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        kinds,
        [
            "user_message",
            "assistant_message",
            "user_message",
            "notification",
            "assistant_message"
        ],
        "{timeline}"
    );
    assert_eq!(
        timeline["payload"]["agent"]["persistence"]["sessionId"],
        "fresh-3"
    );
    let args = fs::read_to_string(service.0.path().join("args")).unwrap();
    assert_eq!(args.matches("--resume fresh-1").count(), 1, "{args}");
    // The new session is told what was said before, as T3 Code hands over.
    let sent = fs::read_to_string(service.0.path().join("sent")).unwrap();
    let last: Value = serde_json::from_str(sent.lines().last().unwrap()).unwrap();
    let told = last["message"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(
        told.contains("User: first\n\nAssistant: ok\n</earlier_conversation>"),
        "{last}"
    );
    assert!(!told.contains("second"), "{last}");
}

async fn suggested(socket: &mut Socket, agent: &Value) -> String {
    for _ in 0..50 {
        if let Some(text) = record(socket, agent).await["promptSuggestion"].as_str() {
            return text.to_owned();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("no suggestion came");
}

async fn experiment(socket: &mut Socket, name: &str, family: &str, value: Value) {
    let response = ask(
        socket,
        json!({"type":"experiments.set.request",
        "experiment":name,"family":family,"value":value}),
    )
    .await;
    assert_eq!(response["type"], "experiments.set.response", "{response}");
    assert_eq!(response["payload"]["experiments"][name][family], value);
    assert!(response["payload"].get("config").is_none());
}

#[tokio::test]
async fn codex_experiments_use_the_live_thread_and_drop_late_samples() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
n=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"experimentalFeature/list"'*)
            say "{\"id\":$id,\"result\":{\"data\":[{\"name\":\"async_compaction\"}]}}" ;;
        *'"method":"thread/start"'*|*'"method":"thread/resume"'*)
            printf '%s\n' "$line" >> opened
            say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-1\",\"name\":\"test\"}}}" ;;
        *'"method":"turn/start"'*)
            n=$((n+1))
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t$n\"}}}"
            say "{\"method\":\"turn/started\",\"params\":{\"turn\":{\"id\":\"t$n\"}}}"
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"reply"}}}'
            say "{\"method\":\"turn/completed\",\"params\":{\"turn\":{\"id\":\"t$n\",\"status\":\"completed\"}}}"
            if [ -n "$late" ]; then
                say "{\"id\":$late,\"result\":{\"sourceTurnId\":\"t3\",\"text\":\"stale\"}}"
            fi ;;
        *'"method":"thread/sample"'*)
            printf '%s\n' "$line" >> samples
            case "$n" in
                2) say "{\"id\":$id,\"result\":{\"sourceTurnId\":\"t2\",\"text\":\"run tests\"}}" ;;
                3) late=$id ;;
                *) say "{\"id\":$id,\"error\":{\"code\":-32601,\"message\":\"unavailable\"}}" ;;
            esac ;;
        *) [ -n "$id" ] && say "{\"id\":$id,\"result\":{}}" ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    experiment(&mut socket, "backgroundCompaction", "codex", json!(true)).await;
    let made = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"one"}}),
    )
    .await;
    let agent = &made["payload"]["agent"]["id"];
    finished(&mut socket).await;
    let read_log = |path| fs::read_to_string(service.0.path().join(path)).unwrap();
    assert!(read_log("opened").contains(r#""features.async_compaction.enabled":true"#));
    experiment(&mut socket, "promptSuggestions", "codex", json!(true)).await;
    for text in ["two", "three", "four"] {
        ask(
            &mut socket,
            json!({"type":"send_agent_message_request","agentId":agent,"text":text}),
        )
        .await;
        finished(&mut socket).await;
        if text == "two" {
            assert_eq!(suggested(&mut socket, agent).await, "run tests");
            let sample: Value = serde_json::from_str(&read_log("samples")).unwrap();
            assert_eq!(sample["params"]["expectedTurnId"], "t2");
            assert_eq!(sample["params"]["threadId"], "session-1");
        }
    }
    for _ in 0..50 {
        if read_log("samples").lines().count() == 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let state = record(&mut socket, agent).await;
    assert_eq!(state["status"], "idle");
    assert!(state["promptSuggestion"].is_null(), "{state}");
    assert_eq!(read_log("samples").lines().count(), 3);
    experiment(&mut socket, "backgroundCompaction", "codex", Value::Null).await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"five"}),
    )
    .await;
    finished(&mut socket).await;
    let reopened = read_log("opened");
    let last = reopened.lines().last().unwrap();
    assert!(
        last.contains("thread/resume") && !last.contains("async_compaction"),
        "{last}"
    );
}

/// Restored, a conversation's thread is taken out of Codex's archive by
/// another Codex while its own opens it: that may land right after the
/// thread was refused as archived, with nothing left to take out.
#[tokio::test]
async fn a_codex_thread_unarchived_by_another_while_it_opens_is_carried_on() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-1\"}}}" ;;
        *'"method":"thread/resume"'*)
            if [ -e in-archive ]; then
                rm in-archive
                say "{\"id\":$id,\"error\":{\"code\":-32600,\"message\":\"session session-1 is archived.\"}}"
            else
                say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"session-1\"}}}"
            fi ;;
        *'"method":"thread/unarchive"'*)
            say "{\"id\":$id,\"error\":{\"code\":-32600,\"message\":\"no archived rollout found\"}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"t1\"}}}"
            say '{"method":"turn/started","params":{"turn":{"id":"t1"}}}'
            say '{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"reply"}}}'
            say '{"method":"turn/completed","params":{"turn":{"id":"t1","status":"completed"}}}' ;;
        *) [ -n "$id" ] && say "{\"id\":$id,\"result\":{}}" ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let made = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"one"}}),
    )
    .await;
    let agent = &made["payload"]["agent"]["id"];
    finished(&mut socket).await;
    ask(
        &mut socket,
        json!({"type":"archive_agent_request","agentId":agent}),
    )
    .await;
    let marker = service.0.path().join("in-archive");
    fs::write(&marker, "").unwrap();
    ask(
        &mut socket,
        json!({"type":"refresh_agent_request","agentId":agent,"restore":true}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"two"}),
    )
    .await;
    finished(&mut socket).await;
    assert!(!marker.exists(), "the thread was never refused as archived");
    service.cli("stop");
}

#[tokio::test]
async fn grok_experiments_set_compaction_and_use_its_acp_suggestion() {
    let service = Service(tempfile::tempdir().unwrap());
    let config = service.0.path().join("config.json");
    fs::write(
        &config,
        json!({"providers":{"grok":{"env":{"GROK_TWO_PASS_COMPACTION":"true"}}}}).to_string(),
    )
    .unwrap();
    install(
        service.0.path(),
        "grok",
        r#"#!/bin/sh
case "$1" in --version) echo "grok 2.1.0"; exit 0 ;; acp) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"session/new"'*) say "{\"id\":$id,\"result\":{\"sessionId\":\"s\"}}" ;;
        *'"method":"session/prompt"'*)
            generation=$id
            say '{"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}'
            say "{\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
        *'"method":"_x.ai/suggestPrompt"'*)
            say "{\"id\":$id,\"result\":{\"generation\":$generation,\"suggestion\":\"compact $GROK_TWO_PASS_COMPACTION\"}}" ;;
        *) [ -n "$id" ] && say "{\"id\":$id,\"result\":{}}" ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    experiment(&mut socket, "backgroundCompaction", "grok", json!(false)).await;
    experiment(&mut socket, "promptSuggestions", "grok", json!(true)).await;
    let made = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"grok"},"initialPrompt":"one"}}),
    )
    .await;
    let agent = &made["payload"]["agent"]["id"];
    finished(&mut socket).await;
    assert_eq!(suggested(&mut socket, agent).await, "compact false");
    let saved: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    assert_eq!(
        saved["providers"]["grok"]["env"]["GROK_TWO_PASS_COMPACTION"],
        "true"
    );
    experiment(&mut socket, "promptSuggestions", "grok", json!(false)).await;
    assert!(record(&mut socket, agent).await["promptSuggestion"].is_null());
}

fn install_predicting_claude(dir: &Path) {
    // A `claude` that, once a turn is over, guesses the next message as
    // Claude Code's prompt suggestions do (when asked to at initialize).
    install(
        dir,
        "claude",
        r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
n=0
while IFS= read -r line; do
    case "$line" in
        *'"subtype":"initialize"'*) printf '%s\n' "$line" >> initialized ;;
        *'"type":"user"'*)
            n=$((n + 1))
            say '{"type":"system","subtype":"init","session_id":"s-1"}'
            say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[{"type":"text","text":"ok"}]}}'
            say '{"type":"result","is_error":false}'
            say "{\"type\":\"prompt_suggestion\",\"suggestion\":\"go on with step $n\",\"session_id\":\"s-1\"}" ;;
    esac
done
"#,
    );
}

#[tokio::test]
async fn switching_providers_in_place_removes_the_previous_prediction() {
    let service = Service(tempfile::tempdir().unwrap());
    install_predicting_claude(service.0.path());
    install_provider(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
            "source":{"kind":"directory","path":service.0.path()},
            "agent":{"config":{"provider":"claude"},"initialPrompt":"first"}}),
    )
    .await;
    let agent = &created["payload"]["agent"]["id"];
    finished(&mut socket).await;
    assert_eq!(suggested(&mut socket, agent).await, "go on with step 1");
    let handed = ask(
        &mut socket,
        json!({"type":"agent.handoff.request","agentId":agent,
            "mode":"in_place","provider":"codex","brief":"Continue here"}),
    )
    .await;
    assert_eq!(handed["payload"]["agent"]["provider"], "codex", "{handed}");
    assert!(handed["payload"]["agent"]["promptSuggestion"].is_null());
    assert!(record(&mut socket, agent).await["promptSuggestion"].is_null());
}

#[tokio::test]
async fn claude_code_s_guess_at_the_next_message_is_offered_until_one_is_sent() {
    let service = Service(tempfile::tempdir().unwrap());
    install_predicting_claude(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"first"}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;
    assert_eq!(suggested(&mut socket, &agent).await, "go on with step 1");
    let asked = fs::read_to_string(service.0.path().join("initialized")).unwrap();
    assert!(asked.contains(r#""promptSuggestions":true"#), "{asked}");
    // A message sent: the guess is gone, and the next turn's comes.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"go on with step 1"}),
    )
    .await;
    finished(&mut socket).await;
    assert_eq!(suggested(&mut socket, &agent).await, "go on with step 2");
    experiment(&mut socket, "promptSuggestions", "claude", json!(false)).await;
    assert!(record(&mut socket, &agent).await["promptSuggestion"].is_null());
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"next"}),
    )
    .await;
    finished(&mut socket).await;
    let asked = fs::read_to_string(service.0.path().join("initialized")).unwrap();
    assert!(
        asked
            .lines()
            .last()
            .unwrap()
            .contains(r#""promptSuggestions":false"#)
    );
    assert!(record(&mut socket, &agent).await["promptSuggestion"].is_null());
}

#[tokio::test]
async fn habit_suggestions_learn_generate_dismiss_delete_and_clear() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
case "$*" in
    *"--no-session-persistence"*)
        body=$(cat)
        case "$body" in
            *"RECENT_CONVERSATIONS:"*)
                printf '%s\n' '{"habits":[{"summary":"改完代码先 review 并提 PR，CI 过了合并","scope":null},{"summary":"修完 bug 顺手补回归单测","scope":null}]}'
                exit 0 ;;
            *"USER_HABITS:"*)
                printf '%s\n' '{"suggestions":[{"label":"Review 并提 PR 合并","prompt":"review 一下刚才的改动，没问题就提 PR，CI 过了合并"},{"label":"补回归单测","prompt":"顺手补两条边界回归单测"}]}'
                exit 0 ;;
        esac
        printf '%s\n' '{}'
        exit 0 ;;
esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    case "$line" in
        *'"type":"user"'*)
            say '{"type":"system","subtype":"init","session_id":"s-h"}'
            say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[{"type":"text","text":"已修复边界问题并跑通测试"}]}}'
            say '{"type":"result","is_error":false}' ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;

    // Start an interactive conversation so history has a usable user message.
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
            "agent":{"config":{"provider":"claude"},"initialPrompt":"帮我修一下边界问题，review 后提 PR"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;

    // Enable habit suggestions and configure model via experiments RPC.
    ask(
        &mut socket,
        json!({"type":"experiments.set.request","experiment":"habitSuggestions","field":"model","value":{"provider":"claude","model":"claude-haiku-4-5"}}),
    )
    .await;
    let set = ask(
        &mut socket,
        json!({"type":"experiments.set.request","experiment":"habitSuggestions","field":"enabled","value":true}),
    )
    .await;
    assert_eq!(
        set["payload"]["experiments"]["habitSuggestions"]["enabled"],
        true
    );
    assert_eq!(
        set["payload"]["experiments"]["habitSuggestions"]["model"],
        "claude-haiku-4-5"
    );

    // Wait for background habit induction to finish and store 2 habits.
    let mut habits = Vec::new();
    for _ in 0..60 {
        let listed = ask(&mut socket, json!({"type":"habits/list"})).await;
        if listed["payload"]["analyzing"] == false
            && let Some(arr) = listed["payload"]["habits"].as_array()
            && !arr.is_empty()
        {
            habits = arr.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(habits.len(), 2, "expected 2 induced habits");

    // Next completed turn triggers live contextual habit suggestions.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"测试跑完了吗"}),
    )
    .await;
    finished(&mut socket).await;

    let mut suggestions = Vec::new();
    for _ in 0..60 {
        let rec = record(&mut socket, &agent).await;
        if let Some(arr) = rec["habitSuggestions"].as_array()
            && !arr.is_empty()
        {
            suggestions = arr.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(suggestions.len(), 2);
    assert_eq!(suggestions[0]["label"], "Review 并提 PR 合并");

    // Dismissing one suggestion removes only that pill.
    let first_id = suggestions[0]["id"].as_str().unwrap().to_owned();
    ask(
        &mut socket,
        json!({"type":"habits/dismiss","agentId":agent,"suggestionId":first_id}),
    )
    .await;
    let after_dismiss = record(&mut socket, &agent).await;
    assert_eq!(
        after_dismiss["habitSuggestions"].as_array().unwrap().len(),
        1
    );

    // Deleting a habit removes it, clears stale live suggestions, and blocks re-learning it.
    let deleted_id = habits[0]["id"].as_str().unwrap().to_owned();
    let after_delete = ask(&mut socket, json!({"type":"habits/delete","id":deleted_id})).await;
    assert_eq!(
        after_delete["payload"]["habits"].as_array().unwrap().len(),
        1
    );
    assert!(record(&mut socket, &agent).await["habitSuggestions"].is_null());

    // Re-analyzing must NOT re-add the deleted habit.
    ask(&mut socket, json!({"type":"habits/analyze"})).await;
    for _ in 0..60 {
        let listed = ask(&mut socket, json!({"type":"habits/list"})).await;
        if listed["payload"]["analyzing"] == false {
            assert_eq!(listed["payload"]["habits"].as_array().unwrap().len(), 1);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Disabling clears everything cleanly.
    ask(
        &mut socket,
        json!({"type":"experiments.set.request","experiment":"habitSuggestions","field":"enabled","value":false}),
    )
    .await;
    assert!(record(&mut socket, &agent).await["habitSuggestions"].is_null());
}

#[tokio::test]
async fn a_workspace_tells_its_branch_and_uncommitted_lines() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    let repo = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let done = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(
            done.status.success(),
            "{}",
            String::from_utf8_lossy(&done.stderr)
        );
    };
    git(&["init"]);
    fs::write(repo.path().join("a.txt"), "one\ntwo\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "first"]);
    // One line changed, one added.
    fs::write(repo.path().join("a.txt"), "one\n2\nthree\n").unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":repo.path()},"agent":{"config":{"provider":"codex"}}}),
    )
    .await;
    loop {
        let frame = read(&mut socket).await;
        let workspace = &frame["message"]["payload"]["workspace"];
        if frame["message"]["type"] == "workspace_update" && !workspace["diffStat"].is_null() {
            assert_eq!(
                workspace["gitRuntime"]["currentBranch"], "main",
                "{workspace}"
            );
            assert_eq!(
                workspace["diffStat"],
                json!({"additions":2,"deletions":1}),
                "{workspace}"
            );
            break;
        }
    }
}

#[tokio::test]
async fn a_message_claude_code_lets_fall_as_a_turn_ends_is_sent_again() {
    let service = Service(tempfile::tempdir().unwrap());
    // A `claude` that, as its first turn ends, takes no message sent into
    // it (as Claude Code once did): it neither queues it nor says it back.
    // Sent again, it answers it.
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
printf '%s\n' "$*" >> args
say() { printf '%s\n' "$1"; }
turns=0
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        printf '%s\n' "$line" >> sent
        case "$line" in
            *'"second"'*)
                if [ ! -f dropped ]; then touch dropped; continue; fi
                id=$(printf '%s' "$line" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p')
                say "{\"type\":\"user\",\"isReplay\":true,\"uuid\":\"$id\",\"message\":{\"role\":\"user\",\"content\":\"second\"}}"
                say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m2","content":[{"type":"text","text":"two"}]}}'
                say '{"type":"result","is_error":false}' ;;
            *)
                say '{"type":"system","subtype":"init","session_id":"s-1"}'
                sleep 1
                say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","content":[{"type":"text","text":"one"}]}}'
                say '{"type":"result","is_error":false}' ;;
        esac ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request","source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"first"}})).await;
    let agent = created["payload"]["agent"]["id"].clone();
    // Into the turn underway, which ends without it.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"second",
        "messageId":"8f2c1d7e-0000-4000-8000-000000000002"}),
    )
    .await;
    let mut answered = false;
    for _ in 0..80 {
        let timeline = ask(
            &mut socket,
            json!({"type":"fetch_agent_timeline_request","agentId":agent}),
        )
        .await;
        let said: Vec<String> = timeline["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["item"]["type"] == "assistant_message")
            .map(|row| row["item"]["text"].as_str().unwrap_or_default().to_owned())
            .collect();
        if said.iter().any(|t| t.ends_with("two")) {
            answered = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let sent = fs::read_to_string(service.0.path().join("sent")).unwrap_or_default();
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    assert!(
        answered,
        "the dropped message was not sent again: {sent}\n{timeline}"
    );
    assert_eq!(sent.matches(r#""second""#).count(), 2, "{sent}");
    let args = fs::read_to_string(service.0.path().join("args")).unwrap();
    assert!(args.contains("--replay-user-messages"), "{args}");
}

/// A `gemini` that speaks the Agent Client Protocol: signed in only the
/// way its settings name and with the key of its `.env`; its first turn
/// replies, asks before a command and runs it; a later one replies.
const ACP_GEMINI: &str = r#"#!/bin/sh
case " $* " in *" --acp "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
note() { printf '%s\n' "$1" >> gemini-calls; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"gem-1\",\"update\":$1}}"; }
modes='{"availableModes":[{"id":"default","name":"Default"},{"id":"autoEdit","name":"Auto Edit"},{"id":"yolo","name":"YOLO"},{"id":"plan","name":"Plan"}],"currentModeId":"default"}'
authed=no
turns=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"id":900'*'"result"'*)
            note "answer $(printf '%s' "$line" | sed -n 's/.*"optionId":"\([a-z_]*\)".*/\1/p')"
            update '{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"files"}}]}'
            update '{"sessionUpdate":"usage_update","used":42,"size":1000}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$prompt,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"authMethods\":[{\"id\":\"oauth-personal\",\"name\":\"Google\"},{\"id\":\"gemini-api-key\",\"name\":\"Key\"}],\"agentCapabilities\":{\"loadSession\":true}}}" ;;
        *'"method":"authenticate"'*)
            case "$line" in *'"methodId":"gemini-api-key"'*) authed=yes ;; esac
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/new"'*)
            if [ "$authed" = yes ] && [ "${GEMINI_API_KEY:-}" = k-1 ]; then
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"gem-1\",\"modes\":$modes}}"
            else
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32000,\"message\":\"Gemini API key is missing or not configured.\"}}"
            fi ;;
        *'"method":"session/load"'*)
            note "load $*"
            update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"OLD"}}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"modes\":$modes}}" ;;
        *'"method":"session/set_mode"'*)
            note "mode $(printf '%s' "$line" | sed -n 's/.*"modeId":"\([A-Za-z]*\)".*/\1/p')"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/prompt"'*)
            prompt=$id
            turns=$((turns + 1))
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"re"}}'
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"ply"}}'
            if [ "$turns" = 1 ] && [ ! -f answered ]; then
                touch answered
                update '{"sessionUpdate":"tool_call","toolCallId":"t1","title":"ls","kind":"execute","status":"pending","rawInput":{"command":"ls"}}'
                say '{"jsonrpc":"2.0","id":900,"method":"session/request_permission","params":{"sessionId":"gem-1","toolCall":{"toolCallId":"t1"},"options":[{"optionId":"proceed_once","name":"Allow","kind":"allow_once"},{"optionId":"proceed_always","name":"Always","kind":"allow_always"},{"optionId":"cancel","name":"No","kind":"reject_once"}]}}'
            else
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            fi ;;
    esac
done
"#;

#[tokio::test]
async fn gemini_runs_over_acp_signs_in_as_its_settings_say_and_asks_before_a_command() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "gemini", ACP_GEMINI);
    // Its folder: the way it signs in, and the key of its `.env`.
    let folder = service.0.path().join("gemini-home");
    fs::create_dir_all(folder.join(".gemini")).unwrap();
    fs::write(folder.join(".gemini/.env"), "GEMINI_API_KEY=\"k-1\"\n").unwrap();
    fs::write(
        folder.join(".gemini/settings.json"),
        json!({"security":{"auth":{"selectedType":"gemini-api-key"}}}).to_string(),
    )
    .unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"gemini":{"env":{"GEMINI_CLI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"gemini","modeId":"autoEdit","model":"gemini-2.5-pro"},"initialPrompt":"go"}})).await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let agent = created["payload"]["agent"].clone();
    assert_eq!(agent["currentModeId"], "autoEdit");
    assert_eq!(agent["availableModes"].as_array().unwrap().len(), 4);
    send(&mut socket, json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent["id"]],"requestId":"s"}})).await;

    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(asked["request"]["name"], "ls", "{asked}");
    assert_eq!(asked["request"]["input"]["command"], "ls");
    let waiting = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent["id"]}),
    )
    .await;
    let permission = waiting["payload"]["agent"]["pendingPermissions"][0].clone();
    assert_eq!(
        permission["actions"].as_array().unwrap().len(),
        3,
        "{permission}"
    );
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent["id"],
        "requestId":permission["id"],"response":{"behavior":"allow","selectedActionId":"allow_always"}}}),
    )
    .await;
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    let rows = timeline["payload"]["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "{timeline}");
    assert_eq!(
        without_time(&rows[1]["item"]),
        json!({"type":"assistant_message","text":"reply"})
    );
    assert_eq!(rows[2]["item"]["status"], "completed");
    assert_eq!(
        (
            &rows[2]["item"]["detail"]["type"],
            &rows[2]["item"]["detail"]["command"],
            &rows[2]["item"]["detail"]["output"]
        ),
        (&json!("shell"), &json!("ls"), &json!("files"))
    );
    let done = &timeline["payload"]["agent"];
    assert_eq!(done["persistence"]["sessionId"], "gem-1");
    assert_eq!(done["lastUsage"]["contextWindowUsedTokens"], 42);
    let calls = fs::read_to_string(service.0.path().join("gemini-calls")).unwrap();
    assert!(
        calls.contains("mode autoEdit") && calls.contains("answer proceed_always"),
        "{calls}"
    );

    // Started again, it goes on in the session it had, on its model; what
    // the session says again as it loads is not said twice.
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent["id"],"text":"again"}),
    )
    .await;
    finished(&mut socket).await;
    let calls = fs::read_to_string(service.0.path().join("gemini-calls")).unwrap();
    assert!(
        calls.contains("load --acp --model gemini-2.5-pro"),
        "{calls}"
    );
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    let said: Vec<_> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["item"]["text"].as_str())
        .collect();
    assert_eq!(said, ["go", "reply", "again", "reply"], "{timeline}");
}

/// A `dsh` that serves ACP on its `acp` profile as DeepSeek Harness does:
/// no modes, the model and effort as options, calls named by their tool
/// with no kind, and a permission asked only for a call that wants out of
/// its sandbox. What it was started and told with goes to `dsh-calls`.
const ACP_DSH: &str = r#"#!/bin/sh
[ "$*" = "--profile acp" ] || exit 2
say() { printf '%s\n' "$1"; }
note() { printf '%s\n' "$1" >> dsh-calls; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"dsh-1\",\"update\":$1}}"; }
note "sandbox ${DSH_PERMISSION_MODE:-none}"
options='[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"[\"deepseek-official\",\"deepseek-flash\"]","options":[{"group":"deepseek-official","name":"DeepSeek API","options":[{"value":"[\"deepseek-official\",\"deepseek-flash\"]","name":"DeepSeek-V4.1-Flash"},{"value":"[\"deepseek-official\",\"deepseek-v4-pro\"]","name":"DeepSeek-V4-Pro"}]}]},{"id":"reasoning_effort","name":"Reasoning effort","category":"thought_level","type":"select","currentValue":"high","options":[{"value":"off","name":"Off"},{"value":"high","name":"High"},{"value":"max","name":"Max"}]}]'
turns=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"id":900'*'"result"'*)
            note "answer $(printf '%s' "$line" | sed -n 's/.*"optionId":"\([a-z-]*\)".*/\1/p')"
            update '{"sessionUpdate":"tool_call_update","toolCallId":"t2","status":"completed","content":[{"type":"content","content":{"type":"text","text":"(no output)"}}]}'
            update '{"sessionUpdate":"usage_update","used":7000,"size":1000000}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$prompt,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"deepseek-harness-acp\"},\"agentCapabilities\":{\"promptCapabilities\":{\"image\":false},\"sessionCapabilities\":{\"close\":{},\"list\":{},\"resume\":{}}},\"authMethods\":[]}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"dsh-1\",\"configOptions\":$options}}" ;;
        *'"method":"session/resume"'*)
            note "resume"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"configOptions\":$options}}" ;;
        *'"method":"session/set_config_option"'*)
            case "$line" in *deepseek-v4-pro*) note "set pro" ;; *) note "set other" ;; esac
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/prompt"'*)
            prompt=$id
            turns=$((turns + 1))
            case "$line" in *'does not take pictures'*) note "picture left out" ;; esac
            if [ "$turns" = 1 ] && [ ! -f dsh-asked ]; then
                touch dsh-asked
                update '{"sessionUpdate":"agent_thought_chunk","messageId":"m1","content":{"type":"text","text":"Thinking."}}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Working."}}'
                update '{"sessionUpdate":"tool_call","toolCallId":"t0","title":"todo_write","kind":"other","status":"in_progress","rawInput":{"todos":[{"content":"Write it","status":"in_progress"}]}}'
                update '{"sessionUpdate":"tool_call_update","toolCallId":"t0","status":"completed","content":[]}'
                update '{"sessionUpdate":"tool_call","toolCallId":"t1","title":"write","kind":"other","status":"in_progress","rawInput":{"file_path":"/w/a.txt","content":"one\n"}}'
                update '{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"Created file"}}]}'
                update '{"sessionUpdate":"tool_call","toolCallId":"t2","title":"bash","kind":"other","status":"in_progress","rawInput":{"description":"Touch outside","command":"touch /elsewhere","sandbox_permissions":"danger-full-access","justification":"Needs a file outside"}}'
                say '{"jsonrpc":"2.0","id":900,"method":"session/request_permission","params":{"sessionId":"dsh-1","toolCall":{"toolCallId":"t2"},"options":[{"optionId":"allow-once","name":"Allow once","kind":"allow_once"},{"optionId":"reject-once","name":"Reject","kind":"reject_once"}]}}'
            else
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{"type":"text","text":"Again."}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            fi ;;
    esac
done
"#;

#[tokio::test]
async fn deepseek_harness_runs_over_acp_in_its_sandbox_and_asks_only_to_leave_it() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "dsh", ACP_DSH);
    let home = service.0.path().join("dsh-home");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join(".credentials.yaml"),
        "DEEPSEEK_API_KEY: sk-test-key\n",
    )
    .unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"dsh":{"env":{"DSH_HOME":home}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let listed = ask(
        &mut socket,
        json!({"type":"get_providers_snapshot_request"}),
    )
    .await;
    let entry = listed["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["provider"] == "dsh")
        .unwrap_or_else(|| panic!("{listed}"));
    assert_eq!(entry["label"], "DeepSeek Harness", "{entry}");
    assert_eq!(
        (&entry["status"], &entry["signedIn"]),
        (&json!("ready"), &json!(true)),
        "{entry}"
    );
    assert_eq!(entry["defaultModeId"], "auto");
    let pro = r#"["deepseek-official","deepseek-v4-pro"]"#;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"dsh","modeId":"auto","model":pro},"initialPrompt":"go"}}),
    )
    .await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let agent = created["payload"]["agent"].clone();
    assert_eq!(agent["currentModeId"], "auto");
    assert_eq!(agent["availableModes"].as_array().unwrap().len(), 3);
    send(&mut socket, json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent["id"]],"requestId":"s"}})).await;

    // The write inside its sandbox ran unasked; the command that wants out is asked.
    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(
        asked["request"]["input"]["command"], "touch /elsewhere",
        "{asked}"
    );
    assert_eq!(
        asked["request"]["input"]["justification"],
        "Needs a file outside"
    );
    let waiting = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent["id"]}),
    )
    .await;
    let permission = waiting["payload"]["agent"]["pendingPermissions"][0].clone();
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent["id"],
        "requestId":permission["id"],"response":{"behavior":"allow"}}}),
    )
    .await;
    finished(&mut socket).await;
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    let rows: Vec<&Value> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| &row["item"])
        .collect();
    let kinds: Vec<_> = rows
        .iter()
        .map(|item| {
            item["detail"]["type"]
                .as_str()
                .or(item["type"].as_str())
                .unwrap_or_default()
        })
        .collect();
    assert_eq!(
        kinds,
        [
            "user_message",
            "reasoning",
            "assistant_message",
            "todo",
            "write",
            "shell"
        ],
        "{timeline}"
    );
    assert_eq!(rows[3]["items"][0]["text"], "Write it");
    assert_eq!(rows[4]["detail"]["filePath"], "/w/a.txt");
    assert_eq!(
        (&rows[5]["status"], &rows[5]["detail"]["command"]),
        (&json!("completed"), &json!("touch /elsewhere"))
    );
    let done = &timeline["payload"]["agent"];
    assert_eq!(done["persistence"]["sessionId"], "dsh-1");
    assert_eq!(done["lastUsage"]["contextWindowMaxTokens"], 1_000_000);
    let calls = fs::read_to_string(service.0.path().join("dsh-calls")).unwrap();
    assert!(calls.contains("sandbox workspace-write"), "{calls}");
    assert!(
        calls.contains("set pro") && calls.contains("answer allow-once"),
        "{calls}"
    );
    // The models its session offered are now the provider's.
    let listed = ask(
        &mut socket,
        json!({"type":"get_providers_snapshot_request"}),
    )
    .await;
    let models = listed["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["provider"] == "dsh")
        .unwrap()["models"]
        .clone();
    assert!(
        models
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["id"] == pro),
        "{models}"
    );

    // Another mode is another sandbox: started again under it, on the
    // session it kept.
    ask(
        &mut socket,
        json!({"type":"set_agent_mode_request","agentId":agent["id"],"modeId":"full-access"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent["id"],"text":"again"}),
    )
    .await;
    finished(&mut socket).await;
    let calls = fs::read_to_string(service.0.path().join("dsh-calls")).unwrap();
    let after = calls.split("answer allow-once").nth(1).unwrap_or_default();
    assert!(
        after.contains("sandbox danger-full-access") && after.contains("resume"),
        "{calls}"
    );
}

/// An `agy` that is Antigravity's ACP server, as far as Aries drives it:
/// of the version `agy-version` names (1.5.14 else), signed in when its
/// folder holds a credentials file, its session offering two models; its
/// first turn reads a file, then asks before a command; a later one
/// replies. What it was given goes to `agy-calls`.
const ACP_ANTIGRAVITY: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
note() { printf '%s\n' "$1" >> agy-calls; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"agy-1\",\"update\":$1}}"; }
note "args $*"
note "env FS=$AGY_ACP_FORCE_FILE_STORAGE FTOK=${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-none} UPD=${AGY_CLI_DISABLE_AUTO_UPDATE:-none} SSH=${SSH_CONNECTION:-none} KEY=${GEMINI_API_KEY:-none} HOME=$GEMINI_HOME BROWSER=${BROWSER:-} TMP=$TMPDIR"
version=$(cat agy-version 2>/dev/null || echo 1.5.14)
opened='{"sessionId":"agy-1","modes":{"availableModes":[{"id":"default","name":"Default"},{"id":"plan","name":"Plan"}],"currentModeId":"default"},"configOptions":[{"id":"model","category":"model","type":"select","currentValue":"gemini-3-pro","options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"},{"value":"claude-sonnet","name":"Claude Sonnet"}]}]}'
turns=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"id":901'*'"result"'*)
            note "read $(printf '%s' "$line" | sed -n 's/.*"optionId":"\([a-z_]*\)".*/\1/p')"
            update '{"sessionUpdate":"tool_call","toolCallId":"t1","title":"ls","kind":"execute","status":"pending","rawInput":{"command":"ls"}}'
            say '{"jsonrpc":"2.0","id":902,"method":"session/request_permission","params":{"sessionId":"agy-1","toolCall":{"toolCallId":"t1"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"always","name":"Always","kind":"allow_always"},{"optionId":"reject","name":"No","kind":"reject_once"}]}}' ;;
        *'"id":902'*'"result"'*)
            note "exec $(printf '%s' "$line" | sed -n 's/.*"optionId":"\([a-z_]*\)".*/\1/p')"
            update '{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"files"}}]}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$prompt,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
        *'"method":"initialize"'*)
            note "initialize $line"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"Antigravity ACP Server\",\"version\":\"$version\"},\"authMethods\":[{\"id\":\"oauth-personal\",\"name\":\"Google\"}],\"agentCapabilities\":{\"loadSession\":true,\"auth\":{\"logout\":{}},\"sessionCapabilities\":{\"resume\":{}}}}}" ;;
        *'"method":"authenticate"'*)
            note "authenticate $(printf '%s' "$line" | sed -n 's/.*"methodId":"\([a-z-]*\)".*/\1/p')"
            if [ -f "$GEMINI_HOME/antigravity-acp/antigravity-oauth-token" ] || [ -f "$GEMINI_HOME/antigravity-acp/acp_token.json" ]; then
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}"
            else
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32603,\"message\":\"No browser is available here (this is a remote (SSH) session)\"}}"
            fi ;;
        *'"method":"session/new"'*)
            note "new"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}" ;;
        *'"method":"session/resume"'*)
            note "resume $(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([a-z0-9-]*\)".*/\1/p')"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}" ;;
        *'"method":"session/set_config_option"'*)
            note "set $(printf '%s' "$line" | sed -n 's/.*"configId":"\([a-z_]*\)".*"value":"\([a-z0-9-]*\)".*/\1 \2/p')"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/set_mode"'*)
            note "mode"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/prompt"'*)
            prompt=$id
            turns=$((turns + 1))
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"reply"}}'
            if [ "$turns" = 1 ] && [ ! -f answered ]; then
                touch answered
                update '{"sessionUpdate":"tool_call","toolCallId":"t0","title":"Read a.txt","kind":"read","status":"pending","rawInput":{"path":"a.txt"}}'
                say '{"jsonrpc":"2.0","id":901,"method":"session/request_permission","params":{"sessionId":"agy-1","toolCall":{"toolCallId":"t0"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"reject","name":"No","kind":"reject_once"}]}}'
            else
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            fi ;;
    esac
done
"#;

#[tokio::test]
async fn antigravity_uses_the_selected_models_levels_before_prompting() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    let profile = home.join("profile");
    let data = profile.join("antigravity-acp");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("antigravity-oauth-token"), "{}").unwrap();
    let polluted = ["claude-opus-5-5", "gemini-4-neon"].map(|model| {
        json!({
            "id":model,"isDefault":model == "claude-opus-5-5",
            "thinkingOptions":[{"id":"low"},{"id":"medium"},{"id":"high"}],
            "defaultThinkingOptionId":"high"
        })
    });
    fs::write(
        data.join("aries-models.json"),
        serde_json::to_vec(&polluted).unwrap(),
    )
    .unwrap();
    fs::write(
        home.join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":profile}}}}).to_string(),
    )
    .unwrap();
    install(
        home,
        "agy",
        r#"#!/bin/sh
model=claude-opus-5-5
level=high
reply() { printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$1"; }
options() {
    extra=''
    if [ "$model" = gemini-4-neon ]; then extra=',{"value":"xhigh","name":"Extra"}'; fi
    config='[{"id":"model","currentValue":"'"$model"'","options":[{"value":"claude-opus-5-5"},{"value":"gemini-4-neon"}]},{"id":"thought_level","currentValue":"'"$level"'","options":[{"value":"low"},{"value":"medium"},{"value":"high"}'"$extra"']}]'
    if [ "$1" = switch ] && [ -f "$GEMINI_HOME/defer" ]; then
        reply '{}'
    else
        reply '{"sessionId":"agy-1","configOptions":'"$config"'}'
    fi
    if [ -f "$GEMINI_HOME/notify" ] || { [ "$1" = switch ] && [ -f "$GEMINI_HOME/defer" ]; }; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-1","update":{"sessionUpdate":"config_option_update","configOptions":%s}}}\n' "$config"
    fi
}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) reply '{"protocolVersion":1,"agentInfo":{"version":"1.5.30"}}' ;;
        *'"method":"authenticate"'*) reply '{}' ;;
        *'"method":"session/new"'*) options ;;
        *'"configId":"model"'*)
            model=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
            if [ "$model" = gemini-4-neon ] && [ -f "$GEMINI_HOME/fail" ]; then
                printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32603,"message":"temporarily unavailable"}}\n' "$id"
                continue
            fi
            level=high
            options switch ;;
        *'"configId":"thought_level"'*)
            level=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
            options ;;
        *'"method":"session/prompt"'*)
            printf '%s %s\n' "$model" "$level" >> "$GEMINI_HOME/turns"
            reply '{"stopReason":"end_turn"}' ;;
        *) reply '{}' ;;
    esac
done
"#,
    );
    service.cli_with_env("start", &[("HOME", home.to_str().unwrap())]);
    let mut socket = service.connect(true).await;
    ask(
        &mut socket,
        json!({"type":"get_providers_snapshot_request"}),
    )
    .await;
    let refreshed = loop {
        let frame = read(&mut socket).await;
        if frame["message"]["type"] == "providers_snapshot_update" {
            break frame["message"]["payload"].clone();
        }
    };
    let entry = refreshed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["provider"] == "antigravity")
        .unwrap();
    assert_eq!(entry["models"][0]["isDefault"], true);
    assert_eq!(
        entry["models"][0]["thinkingOptions"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(entry["models"][1]["thinkingOptions"][3]["label"], "Extra");
    assert!(!profile.join("turns").exists());
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":home},
        "agent":{"config":{"provider":"antigravity","model":"gemini-4-neon","thinkingOptionId":"xhigh"},
            "initialPrompt":"go"}})).await;
    let agent = &created["payload"]["agent"]["id"];
    send(
        &mut socket,
        json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent],"requestId":"s"}}),
    )
    .await;
    finished(&mut socket).await;
    assert_eq!(
        fs::read_to_string(profile.join("turns")).unwrap(),
        "gemini-4-neon xhigh\n"
    );

    ask(
        &mut socket,
        json!({"type":"set_agent_model_request","agentId":agent,"modelId":"claude-opus-5-5"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"again"}),
    )
    .await;
    finished(&mut socket).await;
    let fetched = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await;
    assert_eq!(fetched["payload"]["agent"]["thinkingOptionId"], "high");
    assert_eq!(
        fs::read_to_string(profile.join("turns")).unwrap(),
        "gemini-4-neon xhigh\nclaude-opus-5-5 high\n"
    );
    fs::write(profile.join("notify"), "").unwrap();
    ask(
        &mut socket,
        json!({"type":"set_agent_thinking_request","agentId":agent,"thinkingOptionId":"low"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"set_agent_model_request","agentId":agent,"modelId":"gemini-4-neon"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"last"}),
    )
    .await;
    finished(&mut socket).await;
    let fetched = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await;
    assert_eq!(fetched["payload"]["agent"]["thinkingOptionId"], "low");
    assert_eq!(
        fs::read_to_string(profile.join("turns"))
            .unwrap()
            .lines()
            .last(),
        Some("gemini-4-neon low")
    );
    let cached: Value =
        serde_json::from_slice(&fs::read(data.join("aries-models.json")).unwrap()).unwrap();
    assert_eq!(cached[0]["thinkingOptions"].as_array().unwrap().len(), 3);
    assert_eq!(cached[1]["thinkingOptions"][3]["label"], "Extra");
    assert_eq!(cached[1]["defaultThinkingOptionId"], "high");
    fs::remove_file(profile.join("notify")).unwrap();
    fs::write(profile.join("defer"), "").unwrap();
    ask(
        &mut socket,
        json!({"type":"set_agent_model_request","agentId":agent,"modelId":"claude-opus-5-5"}),
    )
    .await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"deferred"}),
    )
    .await;
    finished(&mut socket).await;
    let turns = fs::read_to_string(profile.join("turns")).unwrap();
    assert_eq!(turns.lines().last(), Some("claude-opus-5-5 low"));

    let refresh = json!({"type":"refresh_providers_snapshot_request","provider":"antigravity"});
    fs::write(profile.join("fail"), "").unwrap();
    let failed = ask(&mut socket, refresh.clone()).await;
    assert_eq!(failed["type"], "rpc_error", "{failed}");
    let checked: Value =
        serde_json::from_slice(&fs::read(home.join("model-clis.json")).unwrap()).unwrap();
    assert!(checked.get("antigravity").is_none());
    fs::remove_file(profile.join("fail")).unwrap();
    fs::write(
        data.join("aries-models.json"),
        serde_json::to_vec(&polluted).unwrap(),
    )
    .unwrap();
    let refreshed = ask(&mut socket, refresh).await;
    let entry = refreshed["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["provider"] == "antigravity")
        .unwrap();
    assert_eq!(entry["models"][1]["thinkingOptions"][3]["label"], "Extra");
}

fn agy_with_levels(effort: &str) -> String {
    let level = if effort == "xhigh" {
        json!({"id":"thought_level","currentValue":"high","options":[{"value":"xhigh"},{"value":"high"}]})
    } else {
        json!({"id":"thought_level","currentValue":effort,"options":[{"value":effort}]})
    };
    ACP_ANTIGRAVITY
        .replace(">> agy-calls", ">> \"$GEMINI_HOME/calls\"")
        .replace("cat agy-version", "cat \"$GEMINI_HOME/version\"")
        .replace(r#",{"value":"claude-sonnet","name":"Claude Sonnet"}"#, "")
        .replace(
            r#""configOptions":["#,
            &format!(r#""configOptions":[{level},"#),
        )
}

#[tokio::test]
async fn replacing_the_cli_path_during_a_turn_retires_the_old_catalog_writer() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    let profile = home.join("profile");
    let data = profile.join("antigravity-acp");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("antigravity-oauth-token"), "{}").unwrap();
    let old = agy_with_levels("high").replace(
        "note \"exec ",
        r#"update '{"sessionUpdate":"config_option_update","configOptions":[{"id":"thought_level","currentValue":"low","options":[{"value":"low"}]}]}'
            note "exec "#,
    );
    install(home, "old", &old);
    install(home, "new", &agy_with_levels("xhigh"));
    let point_at = |program: &str| {
        let settings = json!({"command":[home.join(program)],"env":{"GEMINI_HOME":profile}});
        fs::write(
            home.join("config.json"),
            json!({"providers":{"antigravity":settings}}).to_string(),
        )
        .unwrap();
    };
    point_at("old");
    service.cli_with_env("start", &[("HOME", home.to_str().unwrap())]);
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":home},
        "agent":{"config":{"provider":"antigravity","modeId":"acceptEdits","thinkingOptionId":"high"},
            "initialPrompt":"before"}})).await;
    let agent = &created["payload"]["agent"]["id"];
    send(
        &mut socket,
        json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent],"requestId":"s"}}),
    )
    .await;
    let permission = until(&mut socket, "permission_requested").await;
    point_at("new");
    let refreshed = ask(
        &mut socket,
        json!({"type":"refresh_providers_snapshot_request","provider":"antigravity"}),
    )
    .await;
    assert_eq!(
        refreshed["type"], "refresh_providers_snapshot_response",
        "{refreshed}"
    );
    send(&mut socket, json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
        "requestId":permission["request"]["id"],"response":{"behavior":"allow","selectedActionId":"allow"}}})).await;
    finished(&mut socket).await;
    let cached: Value =
        serde_json::from_slice(&fs::read(data.join("aries-models.json")).unwrap()).unwrap();
    assert_eq!(cached[0]["thinkingOptions"][0]["id"], "xhigh");
    let fetched = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await;
    assert_eq!(fetched["payload"]["agent"]["thinkingOptionId"], "high");
}

/// Claude Code as it keeps its catalog: fetched again only once stale, with
/// a model more each time (`m1`, `m2`, …), all of them long ago.
const CLAUDE_WITH_A_CATALOG: &str = r#"#!/bin/sh
case "$*" in *--strict-mcp-config*) ;; *) exit 0 ;; esac
cd "$CLAUDE_CONFIG_DIR/cache/model-catalog" || exit 1
grep -q '"staleAt":0' me-cc.json || exec sleep 30
n=$(($(cat fetches) + 1))
echo $n > fetches
echo '{"fetchedAt":'$n'000,"staleAt":9999999999999,"catalog":{"config":{"models":[{"id":"m'$n'","name":"M"}]}}}' > new
mv new me-cc.json
exec sleep 30
"#;

#[tokio::test]
async fn claude_s_new_models_are_listed_after_an_update_when_a_picker_opens_and_on_refresh() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    let profile = home.join("claude-home");
    let catalogs = profile.join("cache/model-catalog");
    fs::create_dir_all(&catalogs).unwrap();
    fs::write(catalogs.join("fetches"), "0").unwrap();
    fs::write(
        catalogs.join("me-cc.json"),
        r#"{"fetchedAt":1,"staleAt":9999999999999,"catalog":{"config":{"models":[{"id":"m0","name":"M"}]}}}"#,
    )
    .unwrap();
    install(home, "claude", CLAUDE_WITH_A_CATALOG);
    let settings = json!({"env":{"CLAUDE_CONFIG_DIR":profile,"ANTHROPIC_API_KEY":"key"}});
    fs::write(
        home.join("config.json"),
        json!({"providers":{"claude":settings}}).to_string(),
    )
    .unwrap();
    service.cli_with_env("start", &[("HOME", home.to_str().unwrap())]);
    let mut socket = service.connect(true).await;
    let model = |message: &Value| {
        message["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["provider"] == "claude")
            .unwrap()["models"][0]["id"]
            .clone()
    };
    async fn told(socket: &mut Socket, wanted: &str, model: impl Fn(&Value) -> Value) {
        loop {
            let message = read(socket).await["message"].clone();
            if message["type"] == "providers_snapshot_update" && model(&message) == wanted {
                return;
            }
        }
    }
    let listed = ask(
        &mut socket,
        json!({"type":"get_providers_snapshot_request"}),
    )
    .await;
    assert_eq!(model(&listed), "m0", "what is kept is listed at once");
    // A CLI not seen before (installed, or updated since).
    told(&mut socket, "m1", model).await;
    let opened = ask(
        &mut socket,
        json!({"type":"provider.models.freshen.request"}),
    )
    .await;
    assert_eq!(
        opened["type"], "provider.models.freshen.response",
        "{opened}"
    );
    told(&mut socket, "m2", model).await;
    let refreshed = ask(
        &mut socket,
        json!({"type":"refresh_providers_snapshot_request","provider":"claude"}),
    )
    .await;
    assert_eq!(model(&refreshed), "m3");
}

#[tokio::test]
async fn upgrading_a_cli_refreshes_the_thinking_levels_of_each_signed_in_profile() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    install(home, "agy", &agy_with_levels("high"));
    let mut config = json!({"providers":{"grok":{"enabled":false}}});
    for name in ["antigravity", "work", "disabled", "signed-out"] {
        let profile = home.join(name);
        let data = profile.join("antigravity-acp");
        fs::create_dir_all(&data).unwrap();
        if name != "signed-out" {
            fs::write(data.join("antigravity-oauth-token"), "{}").unwrap();
        }
        config["providers"][name] = json!({
            "extends":"antigravity","enabled":name != "disabled","env":{"GEMINI_HOME":profile}
        });
    }
    fs::write(home.join("config.json"), config.to_string()).unwrap();
    let start = || service.cli_with_env("start", &[("HOME", home.to_str().unwrap())]);
    start();
    let mut socket = service.connect(true).await;
    fn level(snapshot: &Value, name: &str) -> Value {
        let provider = snapshot["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["provider"] == name)
            .unwrap();
        provider["models"][0]["thinkingOptions"][0]["id"].clone()
    }
    async fn await_levels(socket: &mut Socket, effort: &str) {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let frame = read(socket).await;
                let message = &frame["message"];
                if message["type"] == "providers_snapshot_update"
                    && level(&message["payload"], "work") == effort
                    && level(&message["payload"], "antigravity") == effort
                {
                    return;
                }
            }
        })
        .await
        .expect("the upgraded CLI did not publish its new thinking levels");
    }
    let get = json!({"type":"get_providers_snapshot_request"});
    let initial = ask(
        &mut socket,
        json!({"type":"refresh_providers_snapshot_request"}),
    )
    .await;
    assert_eq!(level(&initial["payload"], "work"), "high");
    ask(&mut socket, get.clone()).await;
    fs::write(home.join("answered"), "").unwrap();
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":home},
        "agent":{"config":{"provider":"work","model":"gemini-3-pro","thinkingOptionId":"high"},
            "initialPrompt":"before"}}),
    )
    .await;
    let agent = &created["payload"]["agent"]["id"];
    send(
        &mut socket,
        json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent],"requestId":"s"}}),
    )
    .await;
    finished(&mut socket).await;
    install(home, "agy-next", &agy_with_levels("xhigh"));
    fs::rename(home.join("agy-next"), home.join("agy")).unwrap();
    await_levels(&mut socket, "xhigh").await;
    ask(
        &mut socket,
        json!({"type":"set_agent_thinking_request","agentId":agent,"thinkingOptionId":"xhigh"}),
    )
    .await;
    let selected = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await;
    assert_eq!(selected["payload"]["agent"]["thinkingOptionId"], "xhigh");
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"after"}),
    )
    .await;
    finished(&mut socket).await;
    let calls = fs::read_to_string(home.join("work/calls")).unwrap();
    assert!(
        calls.contains("resume agy-1\nset thought_level xhigh"),
        "{calls}"
    );
    service.cli("stop");
    install(home, "agy", &agy_with_levels("medium"));
    start();
    let mut socket = service.connect(true).await;
    let saved = ask(&mut socket, get.clone()).await;
    assert_eq!(level(&saved["payload"], "work"), "xhigh");
    await_levels(&mut socket, "medium").await;
    fs::write(home.join("work/version"), "1.5.0").unwrap();
    install(home, "agy-next", &agy_with_levels("low"));
    fs::rename(home.join("agy-next"), home.join("agy")).unwrap();
    let partial = ask(
        &mut socket,
        json!({"type":"refresh_providers_snapshot_request"}),
    )
    .await;
    assert_eq!(level(&partial["payload"], "antigravity"), "low");
    assert_eq!(level(&partial["payload"], "work"), "medium");
    fs::remove_file(home.join("work/version")).unwrap();
    service.cli("stop");
    start();
    let mut socket = service.connect(true).await;
    ask(&mut socket, get).await;
    await_levels(&mut socket, "low").await;
    for name in ["antigravity", "work"] {
        let calls = fs::read_to_string(home.join(name).join("calls")).unwrap();
        let expected = if name == "work" { 5 } else { 4 };
        assert_eq!(
            calls.lines().filter(|line| *line == "new").count(),
            expected,
            "{calls}"
        );
    }
    for name in ["disabled", "signed-out"] {
        assert!(!home.join(name).join("calls").exists());
    }
}

/// A `codex` app server that only knows its account: signed in once a
/// sign-in it started has ended (`signed-in` in its folder), as a Plus
/// subscriber; a sign-in ends a moment after it starts, unless `hold` is
/// in its folder. What it was asked goes to `codex-asked`.
const CODEX_ACCOUNT: &str = r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"account/read"'*)
            if [ -f "$CODEX_HOME/signed-in" ]; then
                say "{\"id\":$id,\"result\":{\"account\":{\"type\":\"chatgpt\",\"email\":\"me@example.com\",\"planType\":\"plus\"},\"requiresOpenaiAuth\":true}}"
            else
                say "{\"id\":$id,\"result\":{\"account\":null,\"requiresOpenaiAuth\":true}}"
            fi ;;
        *'"method":"account/login/start"'*)
            printf '%s\n' "$line" >> "$CODEX_HOME/../codex-asked"
            say "{\"id\":$id,\"result\":{\"type\":\"chatgpt\",\"loginId\":\"l-1\",\"authUrl\":\"https://auth.openai.com/oauth/authorize?x=1\"}}"
            if [ ! -f "$CODEX_HOME/hold" ]; then
                sleep 1
                touch "$CODEX_HOME/signed-in"
                say '{"method":"account/login/completed","params":{"loginId":"l-1","success":true}}'
            fi ;;
    esac
done
"#;

#[tokio::test]
async fn codex_signs_in_by_its_own_and_says_with_which_account() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "codex", CODEX_ACCOUNT);
    let folder = service.0.path().join("codex-work");
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"work":{"extends":"codex","env":{"CODEX_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let diagnostic = |reply: &Value| reply["payload"]["diagnostic"].as_str().unwrap().to_owned();
    let before = ask(
        &mut socket,
        json!({"type":"provider_diagnostic_request","provider":"work"}),
    )
    .await;
    assert!(
        diagnostic(&before).contains(r#"Auth: {"loggedIn":false}"#),
        "{before}"
    );
    // The folder Codex refuses when it is not there is made.
    assert!(folder.is_dir());

    let started = ask(
        &mut socket,
        json!({"type":"provider.login.start.request","provider":"work"}),
    )
    .await;
    assert_eq!(
        started["type"], "provider.login.start.response",
        "{started}"
    );
    assert_eq!(
        started["payload"]["authUrl"],
        "https://auth.openai.com/oauth/authorize?x=1"
    );
    let asked = fs::read_to_string(service.0.path().join("codex-asked")).unwrap();
    assert!(asked.contains(r#""type":"chatgpt""#), "{asked}");
    let ended = ask(
        &mut socket,
        json!({"type":"provider.login.wait.request","provider":"work"}),
    )
    .await;
    assert_eq!(
        (&ended["payload"]["success"], &ended["payload"]["error"]),
        (&json!(true), &Value::Null),
        "{ended}"
    );

    let after = ask(
        &mut socket,
        json!({"type":"provider_diagnostic_request","provider":"work"}),
    )
    .await;
    assert!(
        diagnostic(&after).contains(r#"Auth: {"loggedIn":true,"authMethod":"chatgpt","email":"me@example.com","planTier":"ChatGPT Plus"}"#),
        "{after}"
    );

    // One the person gives up on ends when asked to; a device code is
    // asked for as such.
    fs::write(folder.join("hold"), "").unwrap();
    ask(
        &mut socket,
        json!({"type":"provider.login.start.request","provider":"work","device":true}),
    )
    .await;
    let asked = fs::read_to_string(service.0.path().join("codex-asked")).unwrap();
    assert!(asked.contains(r#""type":"chatgptDeviceCode""#), "{asked}");
    ask(
        &mut socket,
        json!({"type":"provider.login.cancel.request","provider":"work"}),
    )
    .await;
    let ended = ask(
        &mut socket,
        json!({"type":"provider.login.wait.request","provider":"work"}),
    )
    .await;
    assert_eq!(
        (&ended["payload"]["success"], &ended["payload"]["error"]),
        (&json!(false), &json!("Canceled")),
        "{ended}"
    );
    // Only Codex signs in from here.
    let refused = ask(
        &mut socket,
        json!({"type":"provider.login.start.request","provider":"claude"}),
    )
    .await;
    assert_eq!(refused["type"], "rpc_error", "{refused}");
}

/// An `agy` that signs in as Antigravity 1.5.x does:
/// - `acp ... --login` (for `oauth-personal`, with `SSH_CONNECTION` set and
///   `DISPLAY`/`WAYLAND_DISPLAY` unset): prints Google's code-login link,
///   reads the code from stdin, and writes `antigravity-oauth-token`.
/// - `acp ...` (ACP server): supports `initialize`, `authenticate` (for
///   `oauth-business` runs loopback OAuth, for `oauth-personal` checks
///   `antigravity-oauth-token`), `session/new`, and `logout`.
const AGY_SIGN_IN: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
D="$GEMINI_HOME/.."
case " $* " in
    *" --login "*)
        printf 'login SSH=%s FTOK=%s DISPLAY=%s UPD=%s\n' "${SSH_CONNECTION:-none}" "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-none}" "${DISPLAY:-none}" "${AGY_CLI_DISABLE_AUTO_UPDATE:-none}" >> "$D/agy-login.log"
        say "Open this link in a browser to log in with Google:"
        say ""
        say "  https://accounts.google.com/o/oauth2/auth?access_type=offline&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=code-s1"
        IFS= read -r code || exit 1
        printf '%s' "$code" > "$D/code.txt"
        echo '{}' > "$GEMINI_HOME/antigravity-acp/antigravity-oauth-token"
        exit 0 ;;
esac
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"Antigravity ACP Server\",\"version\":\"1.5.14\"},\"agentCapabilities\":{\"auth\":{\"logout\":{}}}}}" ;;
        *'"method":"logout"'*)
            rm -f "$GEMINI_HOME/antigravity-acp/antigravity-oauth-token" "$GEMINI_HOME/antigravity-acp/acp_token.json"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"authenticate"'*)
            printf 'auth FTOK=%s SSH=%s\n' "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-none}" "${SSH_CONNECTION:-none}" >> "$D/agy-auth.log"
            if [ -f "$GEMINI_HOME/antigravity-acp/antigravity-oauth-token" ] || [ -f "$GEMINI_HOME/antigravity-acp/acp_token.json" ]; then
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}"
            else
                PORT=$(cat "$D/agy-port")
                URL="https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A$PORT%2F"
                rm -f "$D/listening"
                ( python3 "$D/loopback.py" "$PORT" "$D/callback.txt" "$D/listening" < /dev/null && echo '{}' > "$GEMINI_HOME/antigravity-acp/antigravity-oauth-token" \
                    && say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ) &
                # The link once the loopback listens, as the CLI gives it.
                while [ ! -f "$D/listening" ]; do sleep 0.05; done
                if [ -f "$D/by-browser" ]; then "$BROWSER" "$URL"; else say "Open the following link to authenticate the ACP server: $URL"; fi
            fi ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"agy-1\",\"configOptions\":[{\"id\":\"model\",\"category\":\"model\",\"type\":\"select\",\"currentValue\":\"gemini-3-pro\",\"options\":[{\"value\":\"gemini-3-pro\",\"name\":\"Gemini 3 Pro\"},{\"value\":\"claude-sonnet\",\"name\":\"Claude Sonnet\"}]}]}}" ;;
    esac
done
"#;

/// One HTTP request on 127.0.0.1:`port`, kept in a file and answered.
const LOOPBACK: &str = r#"import socket, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(1)
open(sys.argv[3], "w").close()
c, _ = s.accept()
data = b""
while b"\r\n\r\n" not in data:
    chunk = c.recv(4096)
    if not chunk:
        break
    data += chunk
open(sys.argv[2], "wb").write(data)
c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
c.close()
"#;

#[tokio::test]
async fn antigravity_signs_in_to_google_by_its_own_and_takes_a_pasted_reply() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", AGY_SIGN_IN);
    fs::write(service.0.path().join("loopback.py"), LOOPBACK).unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    fs::write(service.0.path().join("agy-port"), port.to_string()).unwrap();
    let personal_home = service.0.path().join("agy-personal");
    let business_home = service.0.path().join("agy-business");
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{
            "personal":{"extends":"antigravity","env":{"GEMINI_HOME":personal_home},"authMethod":"oauth-personal"},
            "enterprise":{"extends":"antigravity","env":{"GEMINI_HOME":business_home},"authMethod":"oauth-business","gcp":{"project":"p","location":"us-central1"}}
        }}).to_string(),
    )
    .unwrap();
    service.cli_with_env(
        "start",
        &[
            ("DISPLAY", ":0"),
            ("WAYLAND_DISPLAY", "wayland-0"),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "0"),
        ],
    );
    let mut socket = service.connect(true).await;

    // 1. Personal Google account: runs `agy acp --login` (SSH_CONNECTION set,
    // DISPLAY unset), returns the code-login link, accepts the pasted code,
    // verifies via ACP, caches models, and supports native `logout`.
    let started = ask(
        &mut socket,
        json!({"type":"provider.login.start.request","provider":"personal"}),
    )
    .await;
    assert_eq!(
        started["type"], "provider.login.start.response",
        "{started}"
    );
    let link = started["payload"]["authUrl"].as_str().unwrap().to_owned();
    assert!(
        link.starts_with("https://accounts.google.com/o/oauth2/auth?"),
        "{started}"
    );
    assert_eq!(started["payload"]["pasteReply"], true);
    assert_eq!(started["payload"]["codeLogin"], true);
    // An invalid code is refused without ending the flow.
    let bad = ask(
        &mut socket,
        json!({"type":"provider.login.callback.request","provider":"personal",
        "url":"https://evil.example/?state=code-s1&code=abc"}),
    )
    .await;
    assert_eq!(bad["type"], "rpc_error", "{bad}");
    // Pasting the code completes `--login`, verifies via ACP, and caches models.
    let submitted = ask(
        &mut socket,
        json!({"type":"provider.login.callback.request","provider":"personal",
        "url":" 4/0Ab-code_1 "}),
    )
    .await;
    assert_eq!(
        submitted["type"], "provider.login.callback.response",
        "{submitted}"
    );
    let ended = ask(
        &mut socket,
        json!({"type":"provider.login.wait.request","provider":"personal"}),
    )
    .await;
    assert_eq!(
        (&ended["payload"]["success"], &ended["payload"]["error"]),
        (&json!(true), &Value::Null),
        "{ended}"
    );
    assert_eq!(
        fs::read_to_string(service.0.path().join("code.txt")).unwrap(),
        "4/0Ab-code_1"
    );
    let login_log = fs::read_to_string(service.0.path().join("agy-login.log")).unwrap();
    assert!(
        login_log.contains("FTOK=1 DISPLAY=none UPD=true"),
        "{login_log}"
    );
    assert!(!login_log.contains("SSH=none"), "{login_log}");
    let auth_log = fs::read_to_string(service.0.path().join("agy-auth.log")).unwrap();
    assert!(auth_log.contains("auth FTOK=1 "), "{auth_log}");
    fs::remove_file(service.0.path().join("agy-auth.log")).unwrap();
    let diagnostic = ask(
        &mut socket,
        json!({"type":"provider_diagnostic_request","provider":"personal"}),
    )
    .await;
    assert!(
        diagnostic["payload"]["diagnostic"]
            .as_str()
            .unwrap()
            .contains(r#""loggedIn":true"#),
        "{diagnostic}"
    );
    let models: Value = serde_json::from_slice(
        &fs::read(personal_home.join("antigravity-acp/aries-models.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(models[1]["id"], "claude-sonnet");

    // Native sign-out clears the token and cached models.
    let out = ask(
        &mut socket,
        json!({"type":"provider.logout.request","provider":"personal"}),
    )
    .await;
    assert_eq!(out["type"], "provider.logout.response", "{out}");
    let diagnostic = ask(
        &mut socket,
        json!({"type":"provider_diagnostic_request","provider":"personal"}),
    )
    .await;
    assert!(
        diagnostic["payload"]["diagnostic"]
            .as_str()
            .unwrap()
            .contains(r#""loggedIn":false"#),
        "{diagnostic}"
    );
    assert!(
        !personal_home
            .join("antigravity-acp/aries-models.json")
            .exists()
    );

    // 2. Gemini Enterprise (`oauth-business`): uses ACP loopback OAuth and
    // accepts a pasted loopback redirect URL from another device.
    let started = ask(
        &mut socket,
        json!({"type":"provider.login.start.request","provider":"enterprise"}),
    )
    .await;
    assert_eq!(
        started["type"], "provider.login.start.response",
        "{started}"
    );
    let link = started["payload"]["authUrl"].as_str().unwrap().to_owned();
    assert!(
        link.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"),
        "{started}"
    );
    assert_eq!(started["payload"]["pasteReply"], true);
    assert_eq!(started["payload"]["codeLogin"], false);
    // A reply of another sign-in is refused, and not handed on.
    let wrong = ask(
        &mut socket,
        json!({"type":"provider.login.callback.request","provider":"enterprise",
        "url":format!("http://127.0.0.1:{port}/?state=other&code=c")}),
    )
    .await;
    assert_eq!(wrong["type"], "rpc_error", "{wrong}");
    assert!(!service.0.path().join("callback.txt").exists());
    // This one's, pasted from another device, reaches the CLI here.
    let pasted = ask(
        &mut socket,
        json!({"type":"provider.login.callback.request","provider":"enterprise",
        "url":format!("http://127.0.0.1:{port}/?state=s1&code=4%2F0abc&scope=x")}),
    )
    .await;
    assert_eq!(
        pasted["type"], "provider.login.callback.response",
        "{pasted}"
    );
    let ended = ask(
        &mut socket,
        json!({"type":"provider.login.wait.request","provider":"enterprise"}),
    )
    .await;
    assert_eq!(
        (&ended["payload"]["success"], &ended["payload"]["error"]),
        (&json!(true), &Value::Null),
        "{ended}"
    );
    let got = fs::read_to_string(service.0.path().join("callback.txt")).unwrap();
    assert!(
        got.starts_with("GET /?state=s1&code=4%2F0abc&scope=x HTTP/1.1"),
        "{got}"
    );
    let models: Value = serde_json::from_slice(
        &fs::read(business_home.join("antigravity-acp/aries-models.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(models[1]["id"], "claude-sonnet");
    let business_auth_log = fs::read_to_string(service.0.path().join("agy-auth.log")).unwrap();
    assert!(
        business_auth_log.contains("auth FTOK=none "),
        "{business_auth_log}"
    );

    // Signed out again, the link given to the browser stand-in instead;
    // the sign-in ends when asked to.
    fs::remove_file(business_home.join("antigravity-acp/antigravity-oauth-token")).unwrap();
    fs::write(service.0.path().join("by-browser"), "").unwrap();
    let started = ask(
        &mut socket,
        json!({"type":"provider.login.start.request","provider":"enterprise"}),
    )
    .await;
    assert!(
        started["payload"]["authUrl"]
            .as_str()
            .unwrap()
            .starts_with("https://accounts.google.com/"),
        "{started}"
    );
    ask(
        &mut socket,
        json!({"type":"provider.login.cancel.request","provider":"enterprise"}),
    )
    .await;
    let ended = ask(
        &mut socket,
        json!({"type":"provider.login.wait.request","provider":"enterprise"}),
    )
    .await;
    assert_eq!(ended["payload"]["error"], "Canceled", "{ended}");
    // Its loopback, still listening, is let go.
    let _ = std::net::TcpStream::connect(("127.0.0.1", port));
}

/// Reads until the turn underway fails, and gives why.
async fn failed(socket: &mut Socket, agent: &Value) -> String {
    loop {
        let frame = read(socket).await;
        if frame["message"]["payload"]["event"]["type"] == "turn_failed" {
            break;
        }
    }
    let timeline = ask(
        socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let last = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(last["item"]["type"], "error", "{timeline}");
    last["item"]["message"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn antigravity_runs_as_t3_code_runs_it_and_asks_only_what_its_mode_does_not_allow() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", ACP_ANTIGRAVITY);
    let folder = service.0.path().join("agy-home");
    fs::write(service.0.path().join("agy-version"), "1.5.0").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    // What the service's own environment holds is not the CLI's.
    service.cli_with_env(
        "start",
        &[
            ("GEMINI_API_KEY", "leaked"),
            ("BROWSER", "open"),
            ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "0"),
        ],
    );
    let mut socket = service.connect(true).await;
    let created = ask(&mut socket, json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity","modeId":"acceptEdits","model":"claude-sonnet"},"initialPrompt":"go"}})).await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let agent = created["payload"]["agent"].clone();
    assert_eq!(agent["currentModeId"], "acceptEdits");
    send(&mut socket, json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent["id"]],"requestId":"s"}})).await;

    // A CLI older than 1.5.1 is not driven.
    let why = failed(&mut socket, &agent["id"]).await;
    assert!(why.contains("update it to 1.5.1"), "{why}");
    let calls = fs::read_to_string(service.0.path().join("agy-calls")).unwrap();
    assert!(!calls.contains("authenticate"), "{calls}");

    // Not signed in: it says so, and nothing opens a session.
    fs::remove_file(service.0.path().join("agy-version")).unwrap();
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent["id"],"text":"go"}),
    )
    .await;
    let why = failed(&mut socket, &agent["id"]).await;
    assert!(
        why.contains("not signed in") && !why.contains("http"),
        "{why}"
    );
    let calls = fs::read_to_string(service.0.path().join("agy-calls")).unwrap();
    assert!(!calls.contains("new"), "{calls}");

    // Signed in (by its own `--login`, which writes `antigravity-oauth-token`):
    // opening the session broadcasts `providers_snapshot_update` with the offered
    // models, a reading goes through, and a command is asked.
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent["id"],"text":"go"}),
    )
    .await;
    let snapshot = loop {
        let frame = read(&mut socket).await;
        if frame["message"]["type"] == "providers_snapshot_update" {
            break frame["message"]["payload"].clone();
        }
    };
    let agy_entry = snapshot["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["provider"] == "antigravity")
        .unwrap();
    assert_eq!(agy_entry["models"][1]["id"], "claude-sonnet", "{agy_entry}");
    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(asked["request"]["name"], "ls", "{asked}");
    let waiting = ask(
        &mut socket,
        json!({"type":"fetch_agent_request","agentId":agent["id"]}),
    )
    .await;
    let permission = waiting["payload"]["agent"]["pendingPermissions"][0].clone();
    assert_eq!(
        permission["actions"].as_array().unwrap().len(),
        3,
        "{permission}"
    );
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent["id"],
        "requestId":permission["id"],"response":{"behavior":"allow","selectedActionId":"allow"}}}),
    )
    .await;
    finished(&mut socket).await;

    let calls = fs::read_to_string(service.0.path().join("agy-calls")).unwrap();
    let home = folder.display().to_string();
    assert!(
        calls.contains(&format!(
            "args acp --gemini-dir {home} --app-data-dir antigravity-acp\n"
        )),
        "{calls}"
    );
    // `oauth-personal` sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `SSH_CONNECTION`
    // so every agy 1.5 release keeps its sign-in in this profile instead of the shared
    // OS keyring, and disables auto-update.
    assert!(calls.contains("FS=1 FTOK=1 UPD=true "), "{calls}");
    assert!(!calls.contains("SSH=none "), "{calls}");
    assert!(
        calls.contains(&format!(
            "KEY=none HOME={home} BROWSER={home}/browser TMP={home}/runs/"
        )),
        "{calls}"
    );
    assert!(calls.contains(r#""clientInfo":{"name":"aries""#), "{calls}");
    assert!(
        calls.contains(r#""writeTextFile":false"#) && calls.contains(r#""terminal":false"#),
        "{calls}"
    );
    let order: Vec<&str> = calls
        .lines()
        .filter(|line| {
            !line.starts_with("args") && !line.starts_with("env") && !line.starts_with("initialize")
        })
        .collect();
    assert_eq!(
        order[order.len() - 5..],
        [
            "authenticate oauth-personal",
            "new",
            "set model claude-sonnet",
            "read allow",
            "exec allow"
        ],
        "{calls}"
    );
    // Its settings say how it signs in, never with what.
    let settings: Value =
        serde_json::from_slice(&fs::read(folder.join("antigravity-acp/settings.json")).unwrap())
            .unwrap();
    assert_eq!(settings, json!({"auth":{"type":"oauth-personal"}}));
    let models: Value = serde_json::from_slice(
        &fs::read(folder.join("antigravity-acp/aries-models.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(models[1]["id"], "claude-sonnet");
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent["id"]}),
    )
    .await;
    assert_eq!(
        timeline["payload"]["agent"]["persistence"]["sessionId"],
        "agy-1"
    );

    // Started again, it resumes the session it had.
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent["id"],"text":"again"}),
    )
    .await;
    finished(&mut socket).await;
    let calls = fs::read_to_string(service.0.path().join("agy-calls")).unwrap();
    assert!(calls.contains("resume agy-1"), "{calls}");
}

#[tokio::test]
async fn what_was_there_when_an_automation_began_runs_when_asked_for_by_hand() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    install_provider(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    // A review asked for before the automation was set up.
    fs::write(
        work.join("events"),
        "{\"id\":\"old\",\"vars\":{\"url\":\"https://x/pull/1\"}}\n",
    )
    .unwrap();
    let created = ask(&mut socket, json!({"type":"schedule/create","name":"Reviews","prompt":"Review {{url}}",
        "cadence":{"type":"every","everyMs":300},"probe":"cat events",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    let id = created["payload"]["schedule"]["id"].clone();
    for _ in 0..100 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        if list["payload"]["schedules"][0]["primed"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Left aside by the looks that follow…
    tokio::time::sleep(Duration::from_millis(700)).await;
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    assert_eq!(logs["payload"]["runs"], json!([]), "{logs}");
    // …and run once asked for, once.
    ask(
        &mut socket,
        json!({"type":"schedule/run-once","scheduleId":id}),
    )
    .await;
    finished(&mut socket).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    let runs = logs["payload"]["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 1, "{logs}");
    assert_eq!(runs[0]["event"]["id"], "old");
    let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
    assert_eq!(
        list["payload"]["schedules"][0]["skipped"],
        json!([]),
        "{list}"
    );
}

/// A later event of a thread (a pull request asked about again) goes on in
/// the conversation its first event started, told the automation's
/// follow-up; its answering script hears it is one. One that only follows
/// (a mention) and has no conversation here starts nothing.
#[tokio::test]
async fn a_later_event_of_a_thread_goes_on_in_its_conversation() {
    let service = Service(tempfile::tempdir().unwrap());
    let work = tempfile::tempdir().unwrap();
    let work = work.path().canonicalize().unwrap();
    install_provider(service.0.path());
    service.cli("start");
    let mut socket = service.connect(true).await;
    let aries = |args: &[&str]| {
        let output = Command::new(service.0.path().join("bin/aries"))
            .args(args)
            .env("ARIES_SERVICE_HOME", service.0.path())
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    };
    let author = tempfile::tempdir().unwrap();
    let author = author.path().canonicalize().unwrap();
    let hub = author.join("hub");
    fs::create_dir(&hub).unwrap();
    install(
        &hub,
        "probe",
        "#!/bin/sh\ncat \"$ARIES_PROJECT_DIR/events\"\n",
    );
    fs::write(
        manifest(&hub, "integration"),
        r#"{"id":"hub","name":"Hub",
        "triggers":[{"id":"asked","label":"Asked to review","probe":"./probe","everyMs":300}]}"#,
    )
    .unwrap();
    assert!(aries(&["plugin", "add", hub.to_str().unwrap()]).0);
    let plugin = author.join("watch");
    let review = plugin.join("automations/review");
    fs::create_dir_all(&review).unwrap();
    fs::write(review.join("prompt.md"), "Review {{url}}\n").unwrap();
    fs::write(review.join("followup.md"), "Again {{url}}: {{kind}}\n").unwrap();
    install(
        &plugin,
        "reply",
        "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$ARIES_ACTION\" \"$ARIES_VAR_KIND\" \"${ARIES_FOLLOW_UP:-0}\" >> \"$ARIES_PLUGIN_DATA/said\"\n",
    );
    fs::write(
        manifest(&plugin, "plugin"),
        r#"{"id":"watch","name":"Watch"}"#,
    )
    .unwrap();
    fs::write(
        review.join("automation.json"),
        r#"{"trigger":"hub/asked","reply":"./reply"}"#,
    )
    .unwrap();
    assert!(aries(&["plugin", "add", plugin.to_str().unwrap()]).0);
    let listed = ask(&mut socket, json!({"type":"plugin/list"})).await;
    assert_eq!(
        installed(&listed, "watch")["automations"][0]["followUp"],
        "Again {{url}}: {{kind}}",
        "{listed}"
    );

    fs::write(work.join("events"), "").unwrap();
    let created = ask(&mut socket, json!({"type":"schedule/create","plugin":"watch",
        "target":{"type":"new-agent","config":{"provider":"codex","cwd":work,"isolation":"local"}}})).await;
    let id = created["payload"]["schedule"]["id"].clone();
    for _ in 0..100 {
        let list = ask(&mut socket, json!({"type":"schedule/list"})).await;
        if list["payload"]["schedules"][0]["primed"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // The first of the thread: a conversation of its own.
    fs::write(
        work.join("events"),
        "{\"id\":\"pr7@1\",\"thread\":\"https://x/pull/7\",\"vars\":{\"url\":\"https://x/pull/7\",\"kind\":\"review\"}}\n",
    )
    .unwrap();
    finished(&mut socket).await;
    let data = service.0.path().join("plugin-data/watch");
    file_with(&data.join("said"), "done|review|0").await;
    // Asked again, and a mention of a pull request it never saw: the first
    // goes on in that conversation, the second starts nothing.
    fs::write(
        work.join("events"),
        "{\"id\":\"pr7@2\",\"thread\":\"https://x/pull/7\",\"vars\":{\"url\":\"https://x/pull/7\",\"kind\":\"review\"}}\n\
         {\"id\":\"pr9@m\",\"thread\":\"https://x/pull/9\",\"follow\":true,\"vars\":{\"url\":\"https://x/pull/9\",\"kind\":\"mention\"}}\n",
    )
    .unwrap();
    finished(&mut socket).await;
    let said = file_with(&data.join("said"), "done|review|1").await;
    assert!(said.contains("ack|review|1"), "{said}");
    let logs = ask(&mut socket, json!({"type":"schedule/logs","scheduleId":id})).await;
    let runs = logs["payload"]["runs"].as_array().unwrap().clone();
    assert_eq!(runs.len(), 2, "{logs}");
    assert_eq!(runs[0]["agentId"], runs[1]["agentId"], "{logs}");
    let agent = runs[0]["agentId"].clone();
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let asked: Vec<String> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["item"]["type"] == "user_message")
        .filter_map(|row| row["item"]["text"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(asked.len(), 2, "{timeline}");
    assert!(asked[0].starts_with("Review https://x/pull/7"), "{asked:?}");
    assert_eq!(asked[1], "Again https://x/pull/7: review", "{asked:?}");
}

#[tokio::test]
async fn a_projects_settings_from_before_the_name_are_read_and_moved_on_save() {
    let service = Service(tempfile::tempdir().unwrap());
    let folder = service.0.path().join("project");
    fs::create_dir_all(&folder).unwrap();
    let folder = fs::canonicalize(&folder).unwrap();
    fs::write(folder.join("sophon.json"), r#"{"setup":["npm ci"]}"#).unwrap();
    fs::write(
        service.0.path().join("state.json"),
        json!({"projects":{"p1":{"projectId":"p1","projectRootPath":folder,
            "projectDisplayName":"project","projectKind":"directory"}},"workspaces":{},"agents":{}})
        .to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let read = ask(
        &mut socket,
        json!({"type":"read_project_config_request","repoRoot":folder}),
    )
    .await;
    assert_eq!(
        read["payload"]["config"],
        json!({"setup":["npm ci"]}),
        "{read}"
    );
    let written = ask(
        &mut socket,
        json!({"type":"write_project_config_request","repoRoot":folder,
            "expectedRevision":read["payload"]["revision"],"config":{"setup":["npm i"]}}),
    )
    .await;
    assert_eq!(written["payload"]["ok"], true, "{written}");
    assert!(!folder.join("sophon.json").exists());
    let saved: Value =
        serde_json::from_slice(&fs::read(folder.join("aries.json")).unwrap()).unwrap();
    assert_eq!(saved, json!({"setup":["npm i"]}));
    let again = ask(
        &mut socket,
        json!({"type":"read_project_config_request","repoRoot":folder}),
    )
    .await;
    assert_eq!(
        again["payload"]["revision"], written["payload"]["revision"],
        "{again}"
    );
}

/// An `agy` that asks by a form, then by an unfinished `ask_question` call.
const ACP_ASK: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
note() { printf '%s\n' "$1" >> agy-ask-calls; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"agy-q\",\"update\":$1}}"; }
opened='{"sessionId":"agy-q","modes":{"availableModes":[{"id":"default","name":"Default"}],"currentModeId":"default"}}'
turns=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"id":950'*'"result"'*)
            note "elicit $line"
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"got elicitation"}}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$prompt,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
        *'"method":"initialize"'*)
            note "init $line"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"Antigravity ACP Server\",\"version\":\"1.5.18\"},\"authMethods\":[{\"id\":\"oauth-personal\",\"name\":\"Google\"}],\"agentCapabilities\":{\"loadSession\":true}}}" ;;
        *'"method":"authenticate"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}" ;;
        *'"method":"session/prompt"'*)
            prompt=$id
            turns=$((turns + 1))
            if [ "$turns" = 1 ]; then
                say '{"jsonrpc":"2.0","id":950,"method":"elicitation/create","params":{"sessionId":"agy-q","mode":"form","message":"Choose display","requestedSchema":{"type":"object","properties":{"style":{"type":"string","title":"Style","oneOf":[{"const":"top","title":"Top line"},{"const":"foot","title":"Footer"}]}},"required":["style"]}}}'
            elif [ "$turns" = 2 ]; then
                update '{"sessionUpdate":"tool_call","toolCallId":"call_q2","title":"Run ask_question","status":"in_progress","rawInput":{"questions":[{"question":"Which interval?","options":["5 min","10 min"],"is_multi_select":false}]}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            else
                note "fallback $line"
                update '{"sessionUpdate":"tool_call_update","toolCallId":"call_q2","status":"completed"}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{"type":"text","text":"got fallback"}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            fi ;;
    esac
done
"#;

#[tokio::test]
async fn antigravity_questions_go_on_unanswered() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", ACP_ASK);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli_with_env("start", &[("ARIES_QUESTION_GRACE_MS", "500")]);
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity"},"initialPrompt":"start"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    send(
        &mut socket,
        json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent],"requestId":"s"}}),
    )
    .await;

    // The form, unanswered, is cancelled as a dismissed one is.
    let asked = until(&mut socket, "permission_requested").await;
    assert!(asked["request"]["autoResolveAt"].is_i64(), "{asked}");
    finished(&mut socket).await;

    // The question its finished turn left is answered by telling it to go on.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"next"}),
    )
    .await;
    let asked = until(&mut socket, "permission_requested").await;
    assert!(asked["request"]["autoResolveAt"].is_i64(), "{asked}");
    finished(&mut socket).await;

    let calls = fs::read_to_string(service.0.path().join("agy-ask-calls")).unwrap();
    assert!(calls.contains(r#""action":"cancel""#), "{calls}");
    assert!(
        calls.contains("fallback ") && calls.contains("did not answer"),
        "{calls}"
    );
}

#[tokio::test]
async fn antigravity_renders_ask_question_via_elicitation_and_fallback() {
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", ACP_ASK);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity"},"initialPrompt":"start"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    send(
        &mut socket,
        json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent],"requestId":"s"}}),
    )
    .await;

    // 1. Native ACP `elicitation/create` surfaces as a structured `question` permission.
    let asked = until(&mut socket, "permission_requested").await;
    assert_eq!(asked["request"]["kind"], "question", "{asked}");
    assert_eq!(asked["request"]["title"], "Choose display", "{asked}");
    assert_eq!(
        asked["request"]["input"]["questions"][0]["options"][0]["label"], "Top line",
        "{asked}"
    );
    let pid = asked["request"]["id"].clone();
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
            "requestId":pid,"response":{"behavior":"allow","updatedInput":{"answers":{"Style":"Top line"},"values":{"style":"Top line"}}}}}),
    )
    .await;
    finished(&mut socket).await;

    // 2. Fallback `ask_question` tool_call that pauses on `end_turn` also surfaces as a structured `question` permission.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"next"}),
    )
    .await;
    let asked2 = until(&mut socket, "permission_requested").await;
    assert_eq!(asked2["request"]["kind"], "question", "{asked2}");
    assert_eq!(
        asked2["request"]["input"]["questions"][0]["question"], "Which interval?",
        "{asked2}"
    );
    let pid2 = asked2["request"]["id"].clone();
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent,
            "requestId":pid2,"response":{"behavior":"allow","updatedInput":{"answers":{"Which interval?":"5 min"},"values":{"q1":"5 min"}}}}}),
    )
    .await;
    finished(&mut socket).await;

    let calls = fs::read_to_string(service.0.path().join("agy-ask-calls")).unwrap();
    assert!(
        calls.contains(r#""elicitation":{"form":{},"url":{}}"#),
        "{calls}"
    );
    assert!(
        calls.contains(r#""action":"accept""#) && calls.contains(r#""style":"top""#),
        "{calls}"
    );
    assert!(
        calls.contains("fallback ") && calls.contains("5 min"),
        "{calls}"
    );
}

#[tokio::test]
async fn antigravity_tracks_background_work_and_detached_wakeups() {
    const ACP_BG: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"agy-bg\",\"update\":$1}}"; }
opened='{"sessionId":"agy-bg","modes":{"availableModes":[{"id":"default","name":"Default"}],"currentModeId":"default"}}'
turns=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"Antigravity ACP Server\",\"version\":\"1.5.18\"},\"authMethods\":[{\"id\":\"oauth-personal\",\"name\":\"Google\"}],\"agentCapabilities\":{\"loadSession\":true}}}" ;;
        *'"method":"authenticate"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}" ;;
        *'"method":"session/prompt"'*)
            turns=$((turns + 1))
            if [ "$turns" = 1 ]; then
                update '{"sessionUpdate":"tool_call","toolCallId":"watch1","kind":"execute","title":"gh pr checks 194 --watch","status":"in_progress","rawInput":{"CommandLine":"gh pr checks 194 --watch","toolSummary":"Watch PR 194 CI checks"}}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Monitoring CI in background."}}'
                while [ ! -f finish-watch ]; do sleep 0.05; done
                update '{"sessionUpdate":"tool_call_update","toolCallId":"watch1","status":"completed"}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{"type":"text","text":"CI green, merged."}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            else
                update '{"sessionUpdate":"tool_call","toolCallId":"dev1","kind":"execute","title":"npm run dev","status":"in_progress","rawInput":{"CommandLine":"npm run dev","IsDaemon":true}}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m3","content":{"type":"text","text":"Started dev server."}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
                (
                    while [ ! -f wake-daemon ]; do sleep 0.05; done
                    update '{"sessionUpdate":"tool_call_update","toolCallId":"dev1","status":"completed"}'
                    update '{"sessionUpdate":"agent_message_chunk","messageId":"m4","content":{"type":"text","text":"Dev server exited."}}'
                    update '{"sessionUpdate":"usage_update","used":1200,"size":200000}'
                ) &
            fi ;;
    esac
done
"#;
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", ACP_BG);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity"},"initialPrompt":"ship pr"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    send(
        &mut socket,
        json!({"type":"session","message":
        {"type":"agent.timeline.set_subscription.request","agentIds":[agent],"requestId":"s"}}),
    )
    .await;

    // 1. Wait until the backgrounded command is surfaced via `agent.background_work.update`.
    let bg_update = loop {
        let frame = read(&mut socket).await;
        let msg = &frame["message"];
        if msg["type"] == "agent.background_work.update"
            && msg["payload"]["items"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
        {
            break msg.clone();
        }
    };
    assert_eq!(
        bg_update["payload"]["items"],
        json!([{
            "id": "watch1",
            "kind": "local_bash",
            "description": "Watch PR 194 CI checks",
            "command": "gh pr checks 194 --watch",
            "canStop": false
        }]),
        "{bg_update}"
    );
    let listed = ask(
        &mut socket,
        json!({"type":"agent.background_work.list.request","agentId":agent}),
    )
    .await;
    assert_eq!(
        listed["payload"]["items"], bg_update["payload"]["items"],
        "{listed}"
    );

    // Completing the watch command clears background work and finishes turn 1.
    fs::write(service.0.path().join("finish-watch"), "ok").unwrap();
    finished(&mut socket).await;
    let cleared = ask(
        &mut socket,
        json!({"type":"agent.background_work.list.request","agentId":agent}),
    )
    .await;
    assert_eq!(cleared["payload"]["items"], json!([]), "{cleared}");

    // 2. A daemon command outlives turn 2 (`end_turn`), stays listed while idle,
    //    and later wakes the conversation in a detached turn that settles after `usage_update`.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"start dev"}),
    )
    .await;
    finished(&mut socket).await;
    let daemon = ask(
        &mut socket,
        json!({"type":"agent.background_work.list.request","agentId":agent}),
    )
    .await;
    assert_eq!(
        daemon["payload"]["items"],
        json!([{
            "id": "dev1",
            "kind": "local_bash",
            "description": "npm run dev",
            "command": "npm run dev",
            "canStop": false
        }]),
        "{daemon}"
    );

    fs::write(service.0.path().join("wake-daemon"), "ok").unwrap();
    until(&mut socket, "turn_started").await;
    finished(&mut socket).await;

    let after_wake = ask(
        &mut socket,
        json!({"type":"agent.background_work.list.request","agentId":agent}),
    )
    .await;
    assert_eq!(after_wake["payload"]["items"], json!([]), "{after_wake}");

    let history = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let joined = history["payload"]["entries"].to_string();
    assert!(joined.contains("Dev server exited."), "{joined}");
}

#[tokio::test]
async fn antigravity_lists_slash_commands_and_reads_subagent_and_swarm_timelines() {
    const ACP_SUB: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"agy-sub\",\"update\":$1}}"; }
opened='{"sessionId":"agy-sub","modes":{"availableModes":[{"id":"default","name":"Default"}],"currentModeId":"default"}}'
SUB_CID='94bf1a09-a58e-4669-b9d5-23407369b217'
SWARM_CID='11111111-2222-3333-4444-555555555555'
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"Antigravity ACP Server\",\"version\":\"1.5.21\"},\"authMethods\":[{\"id\":\"oauth-personal\",\"name\":\"Google\"}],\"agentCapabilities\":{\"loadSession\":true}}}" ;;
        *'"method":"authenticate"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}"
            update '{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"plan","description":"Plan first"},{"name":"swarm","description":"Run a swarm"},{"name":"compact","description":"Compact history"}]}' ;;
        *'"method":"session/close"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/prompt"'*)
            log_dir="$GEMINI_HOME/antigravity-acp/brain/$SUB_CID/.system_generated/logs"
            mkdir -p "$log_dir"
            printf '%s\n' \
              '{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=agy-sub content=Inspect router\n</SYSTEM_MESSAGE>"}' \
              '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","thinking":"Checking routes","tool_calls":[{"name":"read_file","args":{"Path":"\"/w/router.ts\""}}]}' \
              '{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","content":"Created At: 2026-12-02T13:00:00+08:00\nexport const ok = true"}' \
              '{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"Router looks good."}' \
              > "$log_dir/transcript.jsonl"
            update '{"sessionUpdate":"tool_call","toolCallId":"sub1","title":"default_api:invoke_subagent","status":"in_progress","rawInput":{"TypeName":"research","Role":"Router Inspector","Prompt":"Inspect router"}}'
            update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"sub1\",\"status\":\"completed\",\"content\":[{\"type\":\"content\",\"content\":{\"type\":\"text\",\"text\":\"Created the following subagent:\\n{\\\"conversationId\\\":\\\"$SUB_CID\\\"}\"}}]}"
            sw_dir="$GEMINI_HOME/antigravity-acp/brain/$SWARM_CID/.system_generated/logs"
            mkdir -p "$sw_dir"
            printf '%s\n' \
              '{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=agy-sub content=Verify tests\n</SYSTEM_MESSAGE>"}' \
              '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"All tests green."}' \
              > "$sw_dir/transcript.jsonl"
            update '{"sessionUpdate":"tool_call","toolCallId":"sw1","title":"default_api:swarm","status":"in_progress","rawInput":{"action":"add","name":"verifier","brief":"Run full test suite"}}'
            update "{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"sw1\",\"status\":\"completed\",\"content\":[{\"type\":\"content\",\"content\":{\"type\":\"text\",\"text\":\"Added @verifier ($SWARM_CID)\"}}]}"
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Spawned inspector and verifier."}}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
    esac
done
"#;
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", ACP_SUB);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;

    // 1. Draft slash command listing queries `agy acp` and merges Aries shortcuts.
    let listed = ask(
        &mut socket,
        json!({"type":"list_commands_request","agentId":"draft:antigravity","provider":"antigravity","cwd":service.0.path()}),
    )
    .await;
    let names: Vec<&str> = listed["payload"]["commands"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert!(
        names.contains(&"plan") && names.contains(&"swarm") && names.contains(&"model"),
        "{listed}"
    );

    // 2. Live session tracks `invoke_subagent` and `swarm add` and serves their `transcript.jsonl`.
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity"},"initialPrompt":"audit"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;

    let subs = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.list.request","parentAgentId":agent}),
    )
    .await;
    let sub_list = subs["payload"]["subagents"].as_array().unwrap();
    assert_eq!(sub_list.len(), 2, "{subs}");
    assert_eq!(sub_list[0]["id"], "sub1");
    assert_eq!(sub_list[0]["title"], "Router Inspector");
    assert_eq!(sub_list[0]["status"], "completed");
    assert_eq!(sub_list[1]["id"], "sw1");
    assert_eq!(sub_list[1]["title"], "@verifier");

    let sub_tl = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.timeline.get.request",
            "parentAgentId":agent,"subagentId":"sub1","direction":"tail","limit":300}),
    )
    .await;
    let sub_rows = sub_tl["payload"]["rows"].as_array().unwrap();
    assert_eq!(sub_rows[0]["item"]["type"], "user_message");
    assert_eq!(sub_rows[0]["item"]["text"], "Inspect router");
    assert_eq!(sub_rows[2]["item"]["detail"]["filePath"], "/w/router.ts");
    assert_eq!(sub_rows[3]["item"]["text"], "Router looks good.");

    let sw_tl = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.timeline.get.request",
            "parentAgentId":agent,"subagentId":"sw1","direction":"tail","limit":300}),
    )
    .await;
    let sw_rows = sw_tl["payload"]["rows"].as_array().unwrap();
    assert_eq!(sw_rows[0]["item"]["text"], "Verify tests");
    assert_eq!(sw_rows[1]["item"]["text"], "All tests green.");
}

#[tokio::test]
async fn antigravity_resolves_disk_subagents_and_swarm_without_acp_uuids() {
    const ACP_DISK: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$ROOT_CID\",\"update\":$1}}"; }
ROOT_CID="11111111-1111-4111-8111-111111111111"
SUB_CID="22222222-2222-4222-8222-222222222222"
SWARM_CID="33333333-3333-4333-8333-333333333333"
opened="{\"sessionId\":\"$ROOT_CID\",\"modes\":{\"availableModes\":[{\"id\":\"default\",\"name\":\"Default\"}],\"currentModeId\":\"default\"},\"configOptions\":[{\"id\":\"model\",\"category\":\"model\",\"currentValue\":\"gemini-4-neon\",\"options\":[{\"value\":\"gemini-4-neon\",\"name\":\"Gemini 4 Neon\"}]}]}"
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"version\":\"1.5.30\"},\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{}}}}}" ;;
        *'"method":"authenticate"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}" ;;
        *'"method":"session/close"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/prompt"'*)
            brain="$GEMINI_HOME/antigravity-acp/brain"
            mkdir -p "$brain/$ROOT_CID/.system_generated/subagents" "$brain/$ROOT_CID/.system_generated/swarm"
            mkdir -p "$brain/$SUB_CID/.system_generated/messages" "$brain/$SUB_CID/.system_generated/logs"
            mkdir -p "$brain/$SWARM_CID/.system_generated/logs"
            printf '{"conversationId":"%s","state":"SUBAGENT_STATE_ALIVE","subagentDescriptor":{"typeName":"research","role":"Code Auditor"}}\n' "$SUB_CID" > "$brain/$ROOT_CID/.system_generated/subagents/$SUB_CID.json"
            printf '{"id":"m1","sender":"%s","content":"Audit code","sourceMetadata":{"tool":{"conversationId":"%s","toolCall":{"id":"call_sub_disk","name":"invoke_subagent"}}}}\n' "$ROOT_CID" "$ROOT_CID" > "$brain/$SUB_CID/.system_generated/messages/m1.json"
            printf '%s\n' \
              '{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=root content=Audit code\n</SYSTEM_MESSAGE>"}' \
              '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon-xhigh","thinking":"Inspecting modules","content":"Audit complete."}' \
              > "$brain/$SUB_CID/.system_generated/logs/transcript.jsonl"
            printf '{"title":"Swarm Audit","members":{"coordinator":{"conversation_id":"%s","role":"coordinator"},"verifier":{"conversation_id":"%s","role":"worker","model":"gemini-3-flash","wake_mode":"working"}}}\n' "$ROOT_CID" "$SWARM_CID" > "$brain/$ROOT_CID/.system_generated/swarm/members.json"
            printf '%s\n' \
              '{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=root content=Verify build\n</SYSTEM_MESSAGE>"}' \
              '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-3-flash","content":"Build verified."}' \
              > "$brain/$SWARM_CID/.system_generated/logs/transcript.jsonl"
            # Real agy 1.5.30 behavior: no UUIDs returned in tool_call_update content/rawOutput.
            update '{"sessionUpdate":"tool_call","toolCallId":"call_sub_disk","title":"Run invoke_subagent","status":"in_progress","rawInput":{"TypeName":"research","Role":"Code Auditor","Prompt":"Audit code"}}'
            update '{"sessionUpdate":"tool_call_update","toolCallId":"call_sub_disk","status":"completed"}'
            # Forwarded child tool call must not pollute the parent timeline.
            update "{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"$SUB_CID:call_child_noise\",\"title\":\"Run read_file\",\"kind\":\"read\",\"status\":\"completed\",\"rawInput\":{\"Path\":\"/w/secret.rs\"}}"
            update '{"sessionUpdate":"tool_call","toolCallId":"call_sw_disk","title":"Run swarm","status":"in_progress","rawInput":{"action":"add","name":"verifier","brief":"Verify build"}}'
            update '{"sessionUpdate":"tool_call_update","toolCallId":"call_sw_disk","status":"completed"}'
            update '{"sessionUpdate":"tool_call","toolCallId":"call_pm_disk","title":"Run post_message","status":"completed","rawInput":{"text":"@verifier run checks"}}'
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Dispatched auditor and swarm verifier."}}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
    esac
done
"#;
    let service = Service(tempfile::tempdir().unwrap());
    install(service.0.path(), "agy", ACP_DISK);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;

    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity"},"initialPrompt":"run swarm audit"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;

    // 1. Parent timeline filtered out `<child_cid>:call_child_noise` and rendered `Post to swarm board`.
    let parent_tl = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent,"direction":"tail","limit":100}),
    )
    .await;
    let parent_entries = parent_tl["payload"]["entries"].as_array().unwrap();
    assert!(
        !parent_entries.iter().any(|e| {
            e["item"]["callId"]
                .as_str()
                .is_some_and(|c| c.contains("call_child_noise"))
        }),
        "forwarded child tool calls must not appear in parent timeline: {parent_tl}"
    );
    assert!(
        parent_entries
            .iter()
            .any(|e| e["item"]["name"] == "Post to swarm board"
                && e["item"]["detail"]["text"] == "@verifier run checks"),
        "post_message should render cleanly: {parent_tl}"
    );

    // 2. Both subagent and swarm worker resolved conversationId + model from disk and serve transcripts.
    let subs = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.list.request","parentAgentId":agent}),
    )
    .await;
    let sub_list = subs["payload"]["subagents"].as_array().unwrap();
    assert_eq!(sub_list.len(), 2, "{subs}");
    assert_eq!(
        sub_list[0]["conversationId"],
        "22222222-2222-4222-8222-222222222222"
    );
    assert_eq!(sub_list[0]["model"], "gemini-4-neon-xhigh");
    assert_eq!(
        sub_list[1]["conversationId"],
        "33333333-3333-4333-8333-333333333333"
    );
    assert_eq!(sub_list[1]["swarmTitle"], "Swarm Audit");
    assert_eq!(sub_list[1]["model"], "gemini-3-flash");

    let sub_tl = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.timeline.get.request",
            "parentAgentId":agent,"subagentId":"call_sub_disk","direction":"tail","limit":300}),
    )
    .await;
    let sub_rows = sub_tl["payload"]["rows"].as_array().unwrap();
    assert_eq!(sub_rows[0]["item"]["text"], "Audit code");
    assert_eq!(sub_rows[2]["item"]["text"], "Audit complete.");

    let sw_tl = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.timeline.get.request",
            "parentAgentId":agent,"subagentId":"call_sw_disk","direction":"tail","limit":300}),
    )
    .await;
    let sw_rows = sw_tl["payload"]["rows"].as_array().unwrap();
    assert_eq!(sw_rows[0]["item"]["text"], "Verify build");
    assert_eq!(sw_rows[1]["item"]["text"], "Build verified.");

    // 3. Reopening / restarting when `state.json` lacks `conversationId` still resolves from disk,
    //    and newly added workers in `members.json` are adopted on `list.request`.
    let extra_cid = "44444444-4444-4444-8444-444444444444";
    let root_cid = "11111111-1111-4111-8111-111111111111";
    let brain = folder.join("antigravity-acp/brain");
    fs::create_dir_all(brain.join(extra_cid).join(".system_generated/logs")).unwrap();
    fs::write(
        brain.join(extra_cid).join(".system_generated/logs/transcript.jsonl"),
        format!(
            "{}\n{}\n",
            json!({"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\n[Message] sender=root content=Watch swarm\n</SYSTEM_MESSAGE>"}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-3-flash","content":"Swarm healthy."})
        ),
    )
    .unwrap();
    fs::write(
        brain.join(root_cid).join(".system_generated/swarm/members.json"),
        json!({
            "title": "Swarm Audit",
            "members": {
                "coordinator": {"conversation_id": root_cid, "role": "coordinator"},
                "verifier": {"conversation_id": "33333333-3333-4333-8333-333333333333", "role": "worker", "model": "gemini-3-flash", "killed": true},
                "monitor": {"conversation_id": extra_cid, "role": "monitor", "model": "gemini-3-flash", "wake_mode": "mentions"}
            }
        })
        .to_string(),
    )
    .unwrap();

    drop(socket);
    service.cli("stop");
    let state_path = service.0.path().join("state.json");
    let mut persisted: Value =
        serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
    let agent_id = agent.as_str().unwrap();
    for entry in persisted["subagents"][agent_id].as_array_mut().unwrap() {
        entry.as_object_mut().unwrap().remove("conversationId");
        if entry["id"] == "call_sw_disk" {
            // Simulate stale persisted `running` status before worker was killed on disk.
            entry["status"] = json!("running");
        }
    }
    fs::write(&state_path, serde_json::to_string(&persisted).unwrap()).unwrap();

    service.cli("start");
    let mut socket = service.connect(true).await;

    // Historical subagent without saved `conversationId` resolves from `subagents/` + child inbox.
    let hist_tl = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.timeline.get.request",
            "parentAgentId":agent,"subagentId":"call_sub_disk","direction":"tail","limit":300}),
    )
    .await;
    let hist_rows = hist_tl["payload"]["rows"].as_array().unwrap();
    assert_eq!(hist_rows[0]["item"]["text"], "Audit code");
    assert_eq!(hist_rows[2]["item"]["text"], "Audit complete.");

    // `list.request` adopts `@monitor` from `members.json`, backfills `verifier`'s `conversationId`,
    // and refreshes stale `running` status to `canceled`.
    let listed_again = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.list.request","parentAgentId":agent}),
    )
    .await;
    let listed_subs = listed_again["payload"]["subagents"].as_array().unwrap();
    assert_eq!(listed_subs.len(), 3, "{listed_again}");
    let verifier = listed_subs
        .iter()
        .find(|s| s["id"] == "call_sw_disk")
        .unwrap();
    assert_eq!(
        verifier["conversationId"],
        "33333333-3333-4333-8333-333333333333"
    );
    assert_eq!(verifier["status"], "canceled");
    let monitor = listed_subs
        .iter()
        .find(|s| s["title"] == "@monitor")
        .unwrap();
    assert_eq!(monitor["id"], format!("swarm:{extra_cid}"));
    assert_eq!(monitor["status"], "completed");
    assert_eq!(monitor["swarm"], true);
}

#[tokio::test]
async fn antigravity_imports_sessions_manages_mcp_and_handles_url_elicitation() {
    const ACP_WORKFLOW: &str = r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s-wf\",\"update\":$1}}"; }
while IFS= read -r line; do
    method=$(printf '%s' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$method" in
        initialize)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"version\":\"1.5.21\"},\"agentCapabilities\":{\"loadSession\":true,\"mcpCapabilities\":{\"http\":true,\"sse\":true},\"sessionCapabilities\":{\"list\":{},\"load\":{},\"resume\":{},\"close\":{}}}}}" ;;
        authenticate)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        session/list)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessions\":[{\"sessionId\":\"agy-old-1\",\"cwd\":\"$PWD_IMPORT\",\"title\":\"Fix MCP auth\",\"updatedAt\":\"2026-12-01T10:00:00Z\"}]}}" ;;
        session/load)
            update '{"sessionUpdate":"user_message_chunk","content":{"text":"Fix MCP auth"}}'
            update '{"sessionUpdate":"agent_message_chunk","content":{"text":"Checking OAuth flow."}}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        session/new|session/resume)
            printf '%s\n' "$line" > "$MCP_LOG"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"s-wf\",\"modes\":{\"currentModeId\":\"default\",\"availableModes\":[{\"id\":\"default\"}]}}}" ;;
        session/close)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        session/prompt)
            say '{"jsonrpc":"2.0","id":77,"method":"elicitation/create","params":{"mode":"url","title":"Authorize GitHub","message":"Approve GitHub access in browser","url":"https://auth.example.com/oauth","elicitationId":"e-1"}}'
            IFS= read -r answer
            case "$answer" in
                *'"action":"accept"'*)
                    update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Authorized and done."}}' ;;
                *)
                    update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Declined."}}' ;;
            esac
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
    esac
done
"#;
    let service = Service(tempfile::tempdir().unwrap());
    let project_dir = service.0.path().join("proj");
    fs::create_dir_all(&project_dir).unwrap();
    let mcp_log = service.0.path().join("session_new.log");
    let script = ACP_WORKFLOW
        .replace("$PWD_IMPORT", &project_dir.display().to_string())
        .replace("$MCP_LOG", &mcp_log.display().to_string());
    install(service.0.path(), "agy", &script);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        project_dir.join(".mcp.json"),
        json!({"mcpServers":{"proj-mcp":{"command":"npx","args":["-y","demo-mcp"],"env":{"K":"V"}}}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;

    // 1. Discover Antigravity sessions via ACP `session/list` and import via `session/load`.
    let recent = ask(
        &mut socket,
        json!({"type":"fetch_recent_provider_sessions_request","limit":50}),
    )
    .await;
    let entries = recent["payload"]["entries"].as_array().unwrap();
    assert!(
        entries
            .iter()
            .any(|e| e["providerId"] == "antigravity" && e["providerHandleId"] == "agy-old-1"),
        "{recent}"
    );
    let imported = ask(
        &mut socket,
        json!({"type":"import_agent_request","providerId":"antigravity","providerHandleId":"agy-old-1","cwd":project_dir}),
    )
    .await;
    assert_eq!(imported["payload"]["status"], "agent_created", "{imported}");
    assert_eq!(imported["payload"]["agent"]["title"], "Fix MCP auth");
    let imported_id = imported["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let tl = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":imported_id}),
    )
    .await;
    assert_eq!(tl["payload"]["entries"][0]["item"]["text"], "Fix MCP auth");
    assert_eq!(
        tl["payload"]["entries"][1]["item"]["text"],
        "Checking OAuth flow."
    );

    // 2. Manage profile MCP servers via RPC + verify project `.mcp.json` passed to `session/new`.
    let mutated = ask(
        &mut socket,
        json!({"type":"provider.mcp.mutate.request","provider":"antigravity","cwd":project_dir,"action":"add","name":"custom-api","target":"https://api.example.com/mcp"}),
    )
    .await;
    let listed = mutated["payload"]["servers"].as_array().unwrap();
    assert!(
        listed
            .iter()
            .any(|s| s["name"] == "custom-api" && s["scope"] == "profile"),
        "{mutated}"
    );
    assert!(
        listed
            .iter()
            .any(|s| s["name"] == "proj-mcp" && s["scope"] == "project"),
        "{mutated}"
    );

    // 3. URL-mode elicitation during a turn + check `mcpServers` in `session/new`.
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
            "source":{"kind":"directory","path":project_dir},
            "agent":{"config":{"provider":"antigravity"},"initialPrompt":"connect"}}),
    )
    .await;
    let agent_id = created["payload"]["agent"]["id"].clone();
    let asked = until(&mut socket, "permission_requested").await;
    let req = &asked["request"];
    assert_eq!(req["kind"], "url", "{asked}");
    assert_eq!(req["input"]["url"], "https://auth.example.com/oauth");
    send(
        &mut socket,
        json!({"type":"session","message":{"type":"agent_permission_response","agentId":agent_id,"requestId":req["id"],"response":{"behavior":"allow","selectedActionId":"accept"}}}),
    )
    .await;
    finished(&mut socket).await;

    let session_new_raw = fs::read_to_string(&mcp_log).unwrap();
    assert!(
        session_new_raw.contains("\"proj-mcp\""),
        "{session_new_raw}"
    );
    assert!(
        session_new_raw.contains("\"name\":\"K\",\"value\":\"V\""),
        "{session_new_raw}"
    );
}

#[tokio::test]
async fn antigravity_features_additional_dirs_workflow_artifact_and_swarm() {
    const ACP_RICH: &str = r##"#!/bin/sh
printf '%s\n' "$*" > "$ARGS_LOG"
say() { printf '%s\n' "$1"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s-rich\",\"update\":$1}}"; }
while IFS= read -r line; do
    method=$(printf '%s' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$method" in
        initialize)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"version\":\"1.5.21\"},\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{},\"additionalDirectories\":{}}}}}" ;;
        authenticate)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        session/new|session/resume)
            printf '%s\n' "$line" > "$OPEN_LOG"
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"sessionId\":\"s-rich\",\"modes\":{\"currentModeId\":\"default\",\"availableModes\":[{\"id\":\"default\"}]}}}" ;;
        session/prompt)
            update '{"sessionUpdate":"tool_call","toolCallId":"wf1","title":"run_workflow","kind":"other","status":"completed","rawInput":{"Description":"Audit workspace","ScriptPath":"/w/audit.py"},"content":[{"type":"content","content":{"type":"text","text":"All 4 modules passed"}}]}'
            update '{"sessionUpdate":"tool_call","toolCallId":"art1","title":"write_file","kind":"edit","status":"completed","rawInput":{"Path":"/w/report.md","Content":"# Audit\nOK","ArtifactMetadata":{"Summary":"Audit summary ready for review","UserFacing":true,"RequestFeedback":true}}}'
            update '{"sessionUpdate":"tool_call","toolCallId":"sw1","title":"swarm","kind":"other","status":"completed","rawInput":{"action":"title","title":"Audit Team"}}'
            update '{"sessionUpdate":"tool_call","toolCallId":"sw2","title":"swarm","kind":"other","status":"completed","rawInput":{"action":"add","name":"checker","model":"gemini-3-pro","brief":"Check tests"}}'
            update '{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"Done."}}'
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
    esac
done
"##;
    let service = Service(tempfile::tempdir().unwrap());
    let project_dir = service.0.path().join("proj");
    let extra_dir = service.0.path().join("extra-lib");
    let extra_dir2 = service.0.path().join("extra-docs");
    fs::create_dir_all(project_dir.join(".gemini/agents")).unwrap();
    fs::create_dir_all(&extra_dir).unwrap();
    fs::create_dir_all(&extra_dir2).unwrap();
    fs::write(project_dir.join(".gemini/agents/reviewer.md"), "# Reviewer").unwrap();

    let args_log = service.0.path().join("args.log");
    let open_log = service.0.path().join("open.log");
    let script = ACP_RICH
        .replace("$ARGS_LOG", &args_log.display().to_string())
        .replace("$OPEN_LOG", &open_log.display().to_string());
    install(service.0.path(), "agy", &script);
    let folder = service.0.path().join("agy-home");
    fs::create_dir_all(folder.join("antigravity-acp")).unwrap();
    fs::write(folder.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":folder}}}}).to_string(),
    )
    .unwrap();
    service.cli("start");
    let mut socket = service.connect(true).await;

    // 1. Draft features list includes sandbox + discovered custom agent `reviewer`.
    let listed = ask(
        &mut socket,
        json!({"type":"list_provider_features_request","draftConfig":{"provider":"antigravity","cwd":project_dir}}),
    )
    .await;
    let feats = listed["payload"]["features"].as_array().unwrap();
    assert!(
        feats
            .iter()
            .any(|f| f["id"] == "sandbox" && f["type"] == "toggle"),
        "{listed}"
    );
    let agent_feat = feats
        .iter()
        .find(|f| f["id"] == "agent")
        .expect("agent feature");
    assert!(
        agent_feat["options"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["id"] == "reviewer"),
        "{listed}"
    );

    // 2. Create agent with sandbox=true, agent=reviewer, and additionalDirectories.
    let created = ask(
        &mut socket,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": project_dir},
            "agent": {
                "config": {
                    "provider": "antigravity",
                    "featureValues": {"sandbox": true, "agent": "reviewer"},
                    "additionalDirectories": [extra_dir]
                },
                "initialPrompt": "run audit"
            }
        }),
    )
    .await;
    let agent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        created["payload"]["agent"]["additionalDirectories"],
        json!([extra_dir])
    );
    finished(&mut socket).await;

    // CLI args & ACP session/new params both received the features and extra folder.
    let args_text = fs::read_to_string(&args_log).unwrap();
    assert!(args_text.contains("--sandbox"), "{args_text}");
    assert!(args_text.contains("--agent reviewer"), "{args_text}");
    assert!(
        args_text.contains(&format!("--add-dir {}", extra_dir.display())),
        "{args_text}"
    );
    let open_text = fs::read_to_string(&open_log).unwrap();
    assert!(
        open_text.contains("\"additionalDirectories\""),
        "{open_text}"
    );
    assert!(
        open_text.contains(&extra_dir.display().to_string()),
        "{open_text}"
    );

    // 3. Timeline contains rich workflow + artifact metadata, and subagents carry swarmTitle.
    let tl = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent_id}),
    )
    .await;
    let rows = tl["payload"]["entries"].as_array().unwrap();
    assert!(
        rows.iter().any(|r| {
            r["item"]["detail"]["type"] == "workflow"
                && r["item"]["detail"]["description"] == "Audit workspace"
        }),
        "{tl}"
    );
    assert!(
        rows.iter().any(|r| {
            r["item"]["detail"]["type"] == "write"
                && r["item"]["detail"]["artifact"]["userFacing"] == true
                && r["item"]["detail"]["artifact"]["requestFeedback"] == true
        }),
        "{tl}"
    );
    let subs = ask(
        &mut socket,
        json!({"type":"agent.provider_subagents.list.request","parentAgentId":agent_id}),
    )
    .await;
    let sub_list = subs["payload"]["subagents"].as_array().unwrap();
    assert!(
        sub_list.iter().any(|s| s["title"] == "@checker"
            && s["swarm"] == true
            && s["swarmTitle"] == "Audit Team"),
        "{subs}"
    );

    // 4. Updating feature and additionalDirectories while idle restarts the session on next turn.
    let updated_feat = ask(
        &mut socket,
        json!({"type":"set_agent_feature_request","agentId":agent_id,"featureId":"sandbox","value":false}),
    )
    .await;
    assert_eq!(
        updated_feat["payload"]["agent"]["features"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["id"] == "sandbox")
            .unwrap()["value"],
        false
    );
    let updated_dirs = ask(
        &mut socket,
        json!({"type":"set_agent_additional_directories_request","agentId":agent_id,"additionalDirectories":[extra_dir2]}),
    )
    .await;
    assert_eq!(
        updated_dirs["payload"]["agent"]["additionalDirectories"],
        json!([extra_dir2])
    );

    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent_id,"text":"second turn"}),
    )
    .await;
    finished(&mut socket).await;
    let args_after = fs::read_to_string(&args_log).unwrap();
    assert!(!args_after.contains("--sandbox"), "{args_after}");
    assert!(
        args_after.contains(&format!("--add-dir {}", extra_dir2.display())),
        "{args_after}"
    );
}

/// Removing a project cascades archival to its workspaces and active agents,
/// and re-adding that same folder later reactivates the project without leaking
/// the old `archivedAt` into newly created directory or worktree workspaces.
#[tokio::test]
async fn re_adding_a_removed_project_keeps_new_workspaces_and_conversations_listed() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    let repo = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(repo.path()).unwrap();
    git(&cwd, &["init", "-b", "main"]);
    fs::write(cwd.join("README.md"), "hello\n").unwrap();
    git(&cwd, &["add", "."]);
    git(&cwd, &["commit", "-m", "initial"]);

    service.cli("start");
    let mut socket = service.connect(true).await;

    let entry_ids = |reply: Value| -> Vec<String> {
        let mut ids: Vec<String> = reply["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        ids
    };

    // 1. Add project and create a worktree conversation inside it.
    let added = ask(&mut socket, json!({"type":"project.add.request","cwd":cwd})).await;
    let project_id = added["payload"]["project"]["projectId"]
        .as_str()
        .unwrap()
        .to_owned();
    let first = ask(
        &mut socket,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "worktree", "cwd": cwd},
            "agent": {"config": {"provider": "codex"}, "initialPrompt": "first chat"}
        }),
    )
    .await;
    assert_eq!(first["type"], "workspace.create.response", "{first}");
    let first_ws = first["payload"]["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let first_agent = first["payload"]["agent"]["id"].as_str().unwrap().to_owned();
    finished(&mut socket).await;

    // 2. Remove the project: project, workspaces, and active agents are all archived.
    let removed = ask(
        &mut socket,
        json!({"type":"project.remove.request","projectId":project_id}),
    )
    .await;
    assert_eq!(removed["type"], "project.remove.response", "{removed}");
    assert!(
        ask(&mut socket, json!({"type":"project.list.request"})).await["payload"]["projects"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        entry_ids(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await).is_empty()
    );
    assert!(entry_ids(ask(&mut socket, json!({"type":"fetch_agents_request"})).await).is_empty());
    // History still preserves the archived conversation.
    assert_eq!(
        entry_ids(ask(&mut socket, json!({"type":"fetch_agent_history_request"})).await),
        [first_agent.as_str()]
    );

    // 3. Re-add the same folder, rename it, and create a new worktree conversation.
    let readded = ask(&mut socket, json!({"type":"project.add.request","cwd":cwd})).await;
    assert_eq!(readded["payload"]["project"]["projectId"], project_id);
    assert!(
        readded["payload"]["project"]["archivedAt"].is_null(),
        "{readded}"
    );
    let mut observer = service.connect(true).await;
    let renamed = ask(
        &mut socket,
        json!({"type":"project.rename.request","projectId":project_id,"customName":"renamed-alias"}),
    )
    .await;
    assert_eq!(
        renamed["payload"]["project"]["projectDisplayName"],
        "renamed-alias"
    );

    let second = ask(
        &mut socket,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "worktree", "cwd": cwd},
            "agent": {"config": {"provider": "codex"}, "initialPrompt": "second chat"}
        }),
    )
    .await;
    assert_eq!(second["type"], "workspace.create.response", "{second}");
    assert!(
        second["payload"]["workspace"]["archivedAt"].is_null(),
        "{second}"
    );
    let second_ws = second["payload"]["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let second_agent = second["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    finished(&mut socket).await;

    // Renaming the project must never broadcast workspace_update upserts for previously archived workspaces.
    let mut seen_upserts = Vec::new();
    loop {
        let frame = read(&mut observer).await;
        if frame["message"]["type"] == "workspace_update"
            && frame["message"]["payload"]["kind"] == "upsert"
            && let Some(id) = frame["message"]["payload"]["workspace"]["id"].as_str()
        {
            seen_upserts.push(id.to_owned());
            if id == second_ws {
                break;
            }
        }
    }
    assert!(!seen_upserts.contains(&first_ws), "{seen_upserts:?}");
    drop(observer);

    // 4. After a full service restart + fresh sync, the renamed project, its new
    //    workspaces, and its new conversation remain listed (old archived ones stay hidden).
    drop(socket);
    service.cli("stop");
    service.cli("start");
    let mut socket = service.connect(true).await;

    let projects = ask(&mut socket, json!({"type":"project.list.request"})).await;
    let projects = projects["payload"]["projects"].as_array().unwrap();
    assert_eq!(projects.len(), 1, "{projects:?}");
    assert_eq!(projects[0]["projectId"], project_id);
    assert_eq!(projects[0]["projectDisplayName"], "renamed-alias");

    let workspaces = entry_ids(ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await);
    assert!(workspaces.contains(&second_ws), "{workspaces:?}");
    assert!(!workspaces.contains(&first_ws), "{workspaces:?}");
    assert_eq!(
        workspaces.len(),
        2,
        "directory + new worktree: {workspaces:?}"
    );

    let agents = entry_ids(ask(&mut socket, json!({"type":"fetch_agents_request"})).await);
    assert_eq!(agents, [second_agent]);

    service.cli("stop");
}

/// Undoing a workspace archive or creating a new agent inside an archived
/// workspace reactivates its parent project too so no client loses the thread.
#[tokio::test]
async fn workspace_archive_undo_and_create_agent_keep_project_active() {
    let service = Service(tempfile::tempdir().unwrap());
    let folder = service.0.path().join("proj");
    fs::create_dir_all(&folder).unwrap();
    let folder = fs::canonicalize(&folder).unwrap();
    let at = "2026-11-29T13:24:39.167767+00:00";
    fs::write(
        service.0.path().join("state.json"),
        json!({
            "projects": {
                "p1": {
                    "projectId": "p1",
                    "projectRootPath": folder,
                    "projectDisplayName": "proj",
                    "projectKind": "directory",
                    "archivedAt": at
                }
            },
            "workspaces": {
                "w1": {
                    "id": "w1",
                    "projectId": "p1",
                    "projectRootPath": folder,
                    "workspaceDirectory": folder,
                    "name": "proj",
                    "workspaceKind": "directory",
                    "archivedAt": at
                }
            },
            "agents": {
                "a1": {
                    "id": "a1",
                    "provider": "claude",
                    "cwd": folder,
                    "workspaceId": "w1",
                    "status": "idle",
                    "title": "a1",
                    "archivedAt": at,
                    "persistence": {},
                    "createdAt": "2026-11-28T00:00:00Z",
                    "updatedAt": "2026-11-28T00:00:00Z"
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    service.cli("start");
    let mut socket = service.connect(true).await;
    assert!(
        ask(&mut socket, json!({"type":"project.list.request"})).await["payload"]["projects"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Undo workspace archive brings back workspace, agent, AND its archived project.
    let undone = ask(
        &mut socket,
        json!({"type":"workspace.archive.undo.request","workspaceId":"w1"}),
    )
    .await;
    assert_eq!(
        undone["type"], "workspace.archive.undo.response",
        "{undone}"
    );
    let projects = ask(&mut socket, json!({"type":"project.list.request"})).await;
    assert_eq!(projects["payload"]["projects"].as_array().unwrap().len(), 1);
    let workspaces = ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await;
    assert_eq!(
        workspaces["payload"]["entries"].as_array().unwrap().len(),
        1
    );
    let agents = ask(&mut socket, json!({"type":"fetch_agents_request"})).await;
    assert_eq!(agents["payload"]["entries"].as_array().unwrap().len(), 1);

    // Removing the project again, then starting an agent directly in w1, reactivates both.
    ask(
        &mut socket,
        json!({"type":"project.remove.request","projectId":"p1"}),
    )
    .await;
    assert!(
        ask(&mut socket, json!({"type":"project.list.request"})).await["payload"]["projects"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let created = ask(
        &mut socket,
        json!({
            "type": "create_agent_request",
            "workspaceId": "w1",
            "config": {"provider": "claude"}
        }),
    )
    .await;
    assert_eq!(created["payload"]["status"], "agent_created", "{created}");
    assert_eq!(
        ask(&mut socket, json!({"type":"project.list.request"})).await["payload"]["projects"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await["payload"]["entries"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    service.cli("stop");
}

/// On startup, a `state.json` left corrupted by earlier versions (an active
/// conversation created after its project/workspace's `archivedAt`, alongside a
/// stale pre-archive orphan) is reconciled automatically.
#[tokio::test]
async fn startup_reconciles_active_conversations_under_archived_project() {
    let service = Service(tempfile::tempdir().unwrap());
    let folder = service.0.path().join("readded");
    fs::create_dir_all(&folder).unwrap();
    let folder = fs::canonicalize(&folder).unwrap();
    let archived = "2026-11-29T13:24:39.167767+00:00";

    fs::write(
        service.0.path().join("state.json"),
        json!({
            "projects": {
                "p1": {
                    "projectId": "p1",
                    "projectRootPath": folder,
                    "projectDisplayName": "teable-ee-fable-5",
                    "projectKind": "git",
                    "archivedAt": archived
                }
            },
            "workspaces": {
                "w_new": {
                    "id": "w_new",
                    "projectId": "p1",
                    "projectRootPath": folder,
                    "workspaceDirectory": folder,
                    "name": "aries/new",
                    "workspaceKind": "worktree",
                    "archivedAt": archived
                },
                "w_stale": {
                    "id": "w_stale",
                    "projectId": "p1",
                    "projectRootPath": folder,
                    "workspaceDirectory": folder,
                    "name": "aries/stale",
                    "workspaceKind": "worktree",
                    "archivedAt": archived
                }
            },
            "agents": {
                "a_new": {
                    "id": "a_new",
                    "provider": "claude",
                    "cwd": folder,
                    "workspaceId": "w_new",
                    "status": "idle",
                    "title": "Switching Pi Agent To Omp",
                    "persistence": {},
                    "createdAt": "2026-12-03T15:31:03.839777+00:00",
                    "updatedAt": "2026-12-03T15:31:03.874567+00:00"
                },
                "a_stale": {
                    "id": "a_stale",
                    "provider": "claude",
                    "cwd": folder,
                    "workspaceId": "w_stale",
                    "status": "idle",
                    "title": "old orphan",
                    "persistence": {},
                    "createdAt": "2026-11-28T10:00:00Z",
                    "updatedAt": "2026-11-28T10:00:00Z"
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    service.cli("start");
    let mut socket = service.connect(true).await;

    let projects = ask(&mut socket, json!({"type":"project.list.request"})).await;
    assert_eq!(projects["payload"]["projects"].as_array().unwrap().len(), 1);
    assert_eq!(projects["payload"]["projects"][0]["projectId"], "p1");

    let ws_ids: Vec<String> =
        ask(&mut socket, json!({"type":"fetch_workspaces_request"})).await["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_owned())
            .collect();
    assert_eq!(ws_ids, ["w_new"]);

    let agent_ids: Vec<String> =
        ask(&mut socket, json!({"type":"fetch_agents_request"})).await["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_owned())
            .collect();
    assert_eq!(agent_ids, ["a_new"]);

    service.cli("stop");
}

#[tokio::test]
async fn antigravity_mid_turn_synthetic_network_warning_auto_resumes_in_same_turn() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path().join("agy-home");
    fs::create_dir_all(home.join("antigravity-acp")).unwrap();
    fs::write(home.join("antigravity-acp/antigravity-oauth-token"), "{}").unwrap();
    fs::write(service.0.path().join("agy-version"), "1.5.14").unwrap();
    install(
        service.0.path(),
        "agy",
        r#"#!/bin/sh
say() { printf '%s\n' "$1"; }
update() { say "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"agy-rec\",\"update\":$1}}"; }
opened='{"sessionId":"agy-rec","modes":{"availableModes":[{"id":"default","name":"Default"}],"currentModeId":"default"},"configOptions":[{"id":"model","category":"model","type":"select","currentValue":"gemini-3-pro","options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"}]}]}'
prompts=0
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"Antigravity ACP Server\",\"version\":\"1.5.14\"},\"authMethods\":[{\"id\":\"oauth-personal\",\"name\":\"Google\"}],\"agentCapabilities\":{\"loadSession\":true}}}" ;;
        *'"method":"authenticate"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
        *'"method":"session/new"'*)
            say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$opened}" ;;
        *'"method":"session/prompt"'*)
            prompts=$((prompts + 1))
            printf '%s\n' "$line" >> agy-prompts
            if [ "$prompts" = 1 ]; then
                update '{"sessionUpdate":"tool_call","toolCallId":"u1","title":"update_steps","kind":"other","status":"completed","rawInput":{"steps":[{"title":"Step 1","status":"done"},{"title":"Step 2","status":"in_progress"}]}}'
                update '{"sessionUpdate":"tool_call","toolCallId":"c1","title":"ls","kind":"execute","status":"completed","rawInput":{"command":"ls"}}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m-warn","content":{"type":"text","text":"⚠ There was a network issue connecting to the server, please try again."}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            else
                update '{"sessionUpdate":"tool_call","toolCallId":"u2","title":"update_steps","kind":"other","status":"completed","rawInput":{"steps":[{"title":"Step 1","status":"done"},{"title":"Step 2","status":"done"}]}}'
                update '{"sessionUpdate":"agent_message_chunk","messageId":"m-ok","content":{"type":"text","text":"All finished!"}}'
                say "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
            fi ;;
    esac
done
"#,
    );
    fs::write(
        service.0.path().join("config.json"),
        json!({"providers":{"antigravity":{"env":{"GEMINI_HOME":home}}}}).to_string(),
    )
    .unwrap();
    service.cli_with_env(
        "start",
        &[
            ("ARIES_RECOVERY_BASE_MS", "20"),
            ("ARIES_RECOVERY_PROBE_ADDR", "skip"),
        ],
    );
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"antigravity"},"initialPrompt":"ship feature"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;

    let logged = fs::read_to_string(service.0.path().join("agy-prompts")).unwrap();
    let lines: Vec<&str> = logged.lines().collect();
    assert_eq!(lines.len(), 2, "{logged}");
    assert!(lines[0].contains("ship feature"), "{logged}");
    assert!(
        lines[1].contains("Continue seamlessly from where you left off"),
        "{logged}"
    );

    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let items: Vec<&Value> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| &e["item"])
        .collect();
    assert_eq!(
        items.iter().filter(|i| i["type"] == "user_message").count(),
        1,
        "{items:?}"
    );
    assert!(
        items
            .iter()
            .any(|i| i["type"] == "retry" && i["source"] == "aries" && i["attempt"] == 1),
        "{items:?}"
    );
    assert!(
        !items.iter().any(|i| i["type"] == "assistant_message"
            && i["text"].as_str().unwrap_or("").contains("network issue")),
        "synthetic warning leaked as assistant_message: {items:?}"
    );
    let todos: Vec<&&Value> = items.iter().filter(|i| i["type"] == "todo").collect();
    assert_eq!(
        todos.len(),
        1,
        "todo updated in place within the single recovered turn: {items:?}"
    );
    assert_eq!(todos[0]["items"][1]["completed"], true);
    assert_eq!(items.last().unwrap()["text"], "All finished!");

    service.cli("stop");
}

/// What an agent's record says now.
async fn record(socket: &mut Socket, agent: &Value) -> Value {
    ask(
        socket,
        json!({"type":"fetch_agent_request","agentId":agent}),
    )
    .await["payload"]["agent"]
        .clone()
}

#[tokio::test]
async fn a_turn_the_usage_limit_stopped_goes_on_once_it_lifts_also_after_a_restart() {
    let service = Service(tempfile::tempdir().unwrap());
    // Claude Code at the plan's limit, as its 2.1.346 says it: one that has just lifted, then (its third turn) one an
    // hour away.
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
limited() {
    echo "{\"type\":\"rate_limit_event\",\"rate_limit_info\":{\"status\":\"rejected\",\"resetsAt\":$1,\"rateLimitType\":\"five_hour\",\"isUsingOverage\":false}}"
    echo '{"type":"assistant","error":"rate_limit","message":{"id":"e1","model":"<synthetic>","content":[{"type":"text","text":"You have hit your 5-hour limit"}]}}'
    echo '{"type":"result","is_error":true,"api_error":"usage_limit_reached","api_error_status":429,"result":"You have hit your 5-hour limit"}'
}
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        printf '%s\n' "$line" >> claude-prompts
        case $(wc -l < claude-prompts | tr -d ' ') in
            1) limited $(($(date +%s) - 20)) ;;
            2)
                echo '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"done"}]}}'
                echo '{"type":"result","is_error":false}' ;;
            *) limited $(($(date +%s) + 3600)) ;;
        esac ;;
    esac
done
"#,
    );
    let soon = [("ARIES_LIMIT_WAIT_SECS", "3")];
    service.cli_with_env("start", &soon);
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"ship it"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    assert_eq!(
        failed(&mut socket, &agent).await,
        "You have hit your 5-hour limit"
    );
    let stopped = record(&mut socket, &agent).await;
    assert_eq!(stopped["status"], "error");
    assert!(stopped["continueAt"].is_string(), "{stopped}");
    assert!(
        stopped.get("limitTries").is_none(),
        "the service's own: {stopped}"
    );

    service.cli("stop");
    service.cli_with_env("start", &soon);
    let mut socket = service.connect(true).await;
    finished(&mut socket).await;
    let went_on = record(&mut socket, &agent).await;
    assert_eq!(
        (&went_on["status"], &went_on["continueAt"]),
        (&json!("idle"), &Value::Null),
        "{went_on}"
    );
    let prompts = fs::read_to_string(service.0.path().join("claude-prompts")).unwrap();
    let prompts: Vec<&str> = prompts.lines().collect();
    assert_eq!(prompts.len(), 2, "{prompts:?}");
    assert!(
        prompts[1].contains("limit that stopped your last turn has been lifted"),
        "{prompts:?}"
    );
    let timeline = ask(
        &mut socket,
        json!({"type":"fetch_agent_timeline_request","agentId":agent}),
    )
    .await;
    let said: Vec<(&str, Option<&str>)> = timeline["payload"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| &entry["item"])
        .filter(|item| item["type"] == "user_message")
        .map(|item| (item["text"].as_str().unwrap(), item["source"].as_str()))
        .collect();
    assert_eq!(said, [("ship it", None), ("Continue", Some("limit"))]);

    // One an hour away is waited for, until its owner says not to: here, or for all.
    for off in [false, true] {
        ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,"text":"more","messageId":format!("more-{off}")})).await;
        failed(&mut socket, &agent).await;
        let waits = record(&mut socket, &agent).await;
        let at =
            chrono::DateTime::parse_from_rfc3339(waits["continueAt"].as_str().unwrap()).unwrap();
        let away = (at.to_utc() - chrono::Utc::now()).num_seconds();
        assert!((3500..=3620).contains(&away), "{away}");
        if off {
            ask(
                &mut socket,
                json!({"type":"set_daemon_config_request","config":{"continueAfterLimit":false}}),
            )
            .await;
        } else {
            let canceled = ask(
                &mut socket,
                json!({"type":"agent.continue.cancel.request","agentId":agent}),
            )
            .await;
            assert_eq!(canceled["payload"]["canceled"], true, "{canceled}");
        }
        let stays = record(&mut socket, &agent).await;
        assert_eq!(
            (&stays["status"], &stays["continueAt"]),
            (&json!("error"), &Value::Null),
            "{stays}"
        );
    }
    // Off: the next limit is not waited for.
    ask(&mut socket, json!({"type":"send_agent_message_request","agentId":agent,"text":"again","messageId":"again"})).await;
    failed(&mut socket, &agent).await;
    assert!(record(&mut socket, &agent).await["continueAt"].is_null());
    service.cli("stop");
}

#[tokio::test]
async fn codex_says_when_its_usage_limit_lifts() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "codex",
        r#"#!/bin/sh
case " $* " in *" app-server "*) ;; *) exit 2 ;; esac
say() { printf '%s\n' "$1"; }
now=$(date +%s)
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
    case "$line" in
        *'"method":"initialize"'*) say "{\"id\":$id,\"result\":{}}" ;;
        *'"method":"thread/start"'*) say "{\"id\":$id,\"result\":{\"thread\":{\"id\":\"t1\"}}}" ;;
        *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
        *'"method":"turn/start"'*)
            say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"turn-1\"}}}"
            say '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"turn-1"}}}'
            say "{\"method\":\"account/rateLimits/updated\",\"params\":{\"rateLimits\":{\"primary\":{\"usedPercent\":100,\"resetsAt\":$((now + 1800))},\"secondary\":{\"usedPercent\":40,\"resetsAt\":$((now + 400000))}}}}"
            say '{"method":"error","params":{"threadId":"t1","turnId":"turn-1","willRetry":false,"error":{"message":"You have hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}}}'
            say '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"turn-1","status":"failed","error":{"message":"You have hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}}}}' ;;
        *'"id":'*) say "{\"id\":$id,\"result\":{}}" ;;
    esac
done
"#,
    );
    service.cli("start");
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"codex"},"initialPrompt":"ship it"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    assert_eq!(
        failed(&mut socket, &agent).await,
        "You have hit your usage limit."
    );
    let waits = record(&mut socket, &agent).await;
    let at = chrono::DateTime::parse_from_rfc3339(
        waits["continueAt"]
            .as_str()
            .unwrap_or_else(|| panic!("{waits}")),
    )
    .unwrap();
    let away = (at.to_utc() - chrono::Utc::now()).num_seconds();
    // The window used up, not the week's beside it.
    assert!((1700..=1820).contains(&away), "{away}");
    service.cli("stop");
}

#[tokio::test]
async fn claude_zero_progress_network_failure_resends_original_prompt_and_respects_max_attempts() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
count=0
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        count=$((count + 1))
        printf '%s\n' "$line" >> claude-prompts
        if [ "$count" = 1 ]; then
            echo '{"type":"result","is_error":true,"result":"stream disconnected (ECONNRESET)"}'
        elif [ "$count" = 2 ]; then
            echo '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"hi back"}]}}'
            echo '{"type":"result","is_error":false}'
        else
            echo '{"type":"result","is_error":true,"result":"network error: ECONNRESET"}'
        fi ;;
    esac
done
"#,
    );
    service.cli_with_env(
        "start",
        &[
            ("ARIES_RECOVERY_BASE_MS", "20"),
            ("ARIES_RECOVERY_MAX_ATTEMPTS", "2"),
            ("ARIES_RECOVERY_PROBE_ADDR", "skip"),
        ],
    );
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"hello world"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();
    finished(&mut socket).await;

    let logged = fs::read_to_string(service.0.path().join("claude-prompts")).unwrap();
    let first_two: Vec<&str> = logged.lines().collect();
    assert_eq!(first_two.len(), 2, "{logged}");
    assert!(first_two[0].contains("hello world"));
    assert!(
        first_two[1].contains("hello world"),
        "zero-progress recovery must resend original prompt: {logged}"
    );

    // Persistent failure exhausts ARIES_RECOVERY_MAX_ATTEMPTS=2 (initial + 2 retries = 3 calls) and fails cleanly.
    ask(
        &mut socket,
        json!({"type":"send_agent_message_request","agentId":agent,"text":"second try"}),
    )
    .await;
    let why = failed(&mut socket, &agent).await;
    assert!(why.contains("ECONNRESET"), "{why}");
    let logged_after = fs::read_to_string(service.0.path().join("claude-prompts")).unwrap();
    assert_eq!(logged_after.lines().count(), 5, "{logged_after}");

    service.cli("stop");
}

#[tokio::test]
async fn network_recovery_waits_while_offline_and_cancels_immediately_on_stop() {
    let service = Service(tempfile::tempdir().unwrap());
    install(
        service.0.path(),
        "claude",
        r#"#!/bin/sh
while IFS= read -r line; do
    case "$line" in *'"type":"user"'*)
        echo '{"type":"result","is_error":true,"result":"network error: offline"}' ;;
    esac
done
"#,
    );
    service.cli_with_env(
        "start",
        &[
            ("ARIES_RECOVERY_BASE_MS", "20"),
            ("ARIES_RECOVERY_PROBE_MS", "50"),
            ("ARIES_RECOVERY_WINDOW_MS", "15000"),
            ("ARIES_RECOVERY_PROBE_ADDR", "fail"),
        ],
    );
    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":service.0.path()},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"wait offline"}}),
    )
    .await;
    let agent = created["payload"]["agent"]["id"].clone();

    // Wait for the offline probe retry item (`waitingForNetwork: true`).
    loop {
        let frame = read(&mut socket).await;
        let item = &frame["message"]["payload"]["event"]["item"];
        if item["type"] == "retry" && item["waitingForNetwork"] == true {
            break;
        }
        assert_ne!(
            frame["message"]["payload"]["event"]["type"], "turn_failed",
            "{frame}"
        );
    }

    // Stopping cancels recovery immediately.
    ask(
        &mut socket,
        json!({"type":"cancel_agent_request","agentId":agent}),
    )
    .await;
    until(&mut socket, "turn_canceled").await;

    service.cli("stop");
}

#[tokio::test]
async fn worktree_auto_archive_after_merge_storage_and_safe_cleanup() {
    let service = Service(tempfile::tempdir().unwrap());
    install_provider(service.0.path());
    let project = tempfile::tempdir().unwrap();
    fs::create_dir(project.path().join("repo")).unwrap();
    let cwd = fs::canonicalize(project.path().join("repo")).unwrap();
    git(&cwd, &["init", "-b", "main"]);
    fs::write(cwd.join("README.md"), "base\n").unwrap();
    git(&cwd, &["add", "."]);
    git(&cwd, &["commit", "-m", "init"]);

    service.cli("start");
    let mut socket = service.connect(true).await;

    // Enable autoArchiveAfterMerge (keep archivedWorktreeCleanup=off first so we can inspect storage).
    let cfg = ask(
        &mut socket,
        json!({"type":"set_daemon_config_request","config":{"autoArchiveAfterMerge":true,"archivedWorktreeCleanup":"off"}}),
    )
    .await;
    assert_eq!(cfg["payload"]["config"]["autoArchiveAfterMerge"], true);

    // 1. Create worktree A, commit a change, merge into main -> should auto-archive!
    let ws_a = ask(
        &mut socket,
        json!({"type":"workspace.create.request","idempotencyKey":"wt-a",
            "source":{"kind":"worktree","branchName":"feat/auto-a","baseBranch":"main","cwd":cwd},
            "agent":{"config":{"provider":"codex"}}}),
    )
    .await;
    let ws_a_id = ws_a["payload"]["workspace"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("expected workspace A: {ws_a}"))
        .to_owned();
    let tree_a = ws_a["payload"]["workspace"]["workspaceDirectory"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::write(Path::new(&tree_a).join("a.txt"), "hello a\n").unwrap();
    git(Path::new(&tree_a), &["add", "a.txt"]);
    git(Path::new(&tree_a), &["commit", "-m", "add a"]);

    let merged = ask(
        &mut socket,
        json!({"type":"checkout_merge_request","cwd":tree_a,"strategy":"merge"}),
    )
    .await;
    assert!(merged["payload"]["error"].is_null(), "{merged}");
    assert_eq!(
        merged["payload"]["autoArchivedWorkspaceId"], ws_a_id,
        "{merged}"
    );
    assert_eq!(fs::read_to_string(cwd.join("a.txt")).unwrap(), "hello a\n");

    // 2. Create worktree B, leave dirty uncommitted file, manually archive -> MUST be skipped by cleanup!
    let ws_b = ask(
        &mut socket,
        json!({"type":"workspace.create.request","idempotencyKey":"wt-b",
            "source":{"kind":"worktree","branchName":"feat/dirty-b","baseBranch":"main","cwd":cwd},
            "agent":{"config":{"provider":"codex"}}}),
    )
    .await;
    let ws_b_id = ws_b["payload"]["workspace"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("expected workspace B: {ws_b}"))
        .to_owned();
    let tree_b = ws_b["payload"]["workspace"]["workspaceDirectory"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::write(Path::new(&tree_b).join("unsaved.txt"), "do not delete\n").unwrap();
    ask(
        &mut socket,
        json!({"type":"archive_workspace_request","workspaceId":ws_b_id}),
    )
    .await;

    // 3. Storage report: 1 cleanable (A), 1 skipped (B).
    let storage = ask(&mut socket, json!({"type":"worktrees.storage.request"})).await;
    assert_eq!(storage["payload"]["cleanableCount"], 1, "{storage}");
    assert_eq!(storage["payload"]["skippedCount"], 1, "{storage}");

    // 4. One-click cleanup removes ONLY A and leaves dirty B completely untouched.
    let cleaned = ask(&mut socket, json!({"type":"worktrees.cleanup.request"})).await;
    assert_eq!(cleaned["payload"]["cleanedCount"], 1, "{cleaned}");
    assert!(
        !Path::new(&tree_a).exists(),
        "clean merged worktree A should be removed"
    );
    assert!(
        Path::new(&tree_b).join("unsaved.txt").exists(),
        "dirty worktree B must never be removed"
    );

    // 5. Even after cleanup, restoring A brings its branch right back.
    let restored = ask(
        &mut socket,
        json!({"type":"workspace.recovery.restore.request","workspaceId":ws_a_id}),
    )
    .await;
    assert_eq!(
        restored["type"], "workspace.recovery.restore.response",
        "{restored}"
    );
    assert_eq!(
        fs::read_to_string(Path::new(&tree_a).join("a.txt")).unwrap(),
        "hello a\n"
    );

    service.cli("stop");
}

#[tokio::test]
async fn daemon_start_scrubs_ephemeral_provider_tmpdir_and_session_env() {
    let scratch = tempfile::tempdir_in("/tmp").unwrap();
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    let repo = scratch.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    fs::write(repo.join("base.txt"), "base\n").unwrap();
    git(&repo, &["add", "base.txt"]);
    git(&repo, &["commit", "-m", "init"]);
    fs::write(repo.join("dirty.txt"), "wip\n").unwrap();

    let env_log = scratch.path().join("child-env.txt");
    let fake_claude = format!(
        "#!/bin/sh\nprintf 'TMPDIR=%s\\nGEMINI_HOME=%s\\nBROWSER=%s\\nANTIGRAVITY_AGENT=%s\\nARIES_AGENT_TOKEN=%s\\n' \"${{TMPDIR:-}}\" \"${{GEMINI_HOME:-}}\" \"${{BROWSER:-}}\" \"${{ANTIGRAVITY_AGENT:-}}\" \"${{ARIES_AGENT_TOKEN:-}}\" > \"{}\"\nwhile IFS= read -r line; do\n  echo '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-scrub\",\"model\":\"claude-sonnet-4-6\"}}'\n  echo '{{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"s-scrub\",\"result\":\"ok\",\"total_cost_usd\":0.0}}'\n  exit 0\ndone\n",
        env_log.display()
    );
    install(home, "claude", &fake_claude);

    let profile = scratch.path().join(".aries/providers/antigravity/parker");
    let ephemeral_run = profile.join("runs/bcecf67b-2406-46fc-a8aa-f69899f88552");
    let browser = profile.join("browser");
    fs::create_dir_all(&ephemeral_run).unwrap();
    fs::write(&browser, "#!/bin/sh\nexit 0\n").unwrap();

    service.cli_with_env(
        "start",
        &[
            ("TMPDIR", ephemeral_run.to_str().unwrap()),
            ("GEMINI_HOME", profile.to_str().unwrap()),
            ("BROWSER", browser.to_str().unwrap()),
            ("ANTIGRAVITY_AGENT", "1"),
            ("ARIES_AGENT_TOKEN", "leaked-agent-token"),
        ],
    );

    fs::remove_dir_all(&ephemeral_run).unwrap();

    let mut socket = service.connect(true).await;
    let created = ask(
        &mut socket,
        json!({
            "type": "workspace.create.request",
            "source": {"kind": "directory", "path": fs::canonicalize(&repo).unwrap()},
            "agent": {"config": {"provider": "claude"}, "initialPrompt": "hi"}
        }),
    )
    .await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    let parent_id = created["payload"]["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    finished(&mut socket).await;

    let captured = fs::read_to_string(&env_log).unwrap();
    assert!(
        !captured.contains("bcecf67b-2406-46fc-a8aa-f69899f88552"),
        "{captured}"
    );
    assert!(captured.contains("GEMINI_HOME=\n"), "{captured}");
    assert!(captured.contains("BROWSER=\n"), "{captured}");
    assert!(captured.contains("ANTIGRAVITY_AGENT=\n"), "{captured}");
    assert!(!captured.contains("leaked-agent-token"), "{captured}");

    let spawned = ask(
        &mut socket,
        json!({
            "type": "agent.worker.spawn.request",
            "parentAgentId": parent_id,
            "to": "claude",
            "isolation": "worktree",
            "prompt": "check dirty snapshot"
        }),
    )
    .await;
    assert_eq!(spawned["type"], "agent.worker.spawn.response", "{spawned}");

    service.cli("stop");
}
