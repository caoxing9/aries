//! An agent here working on a folder of another computer: given the folder's
//! tools, whose calls go to the client that serves it and come back.
#![cfg(unix)]

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// A `claude` that writes down what it was started with, and answers a turn.
const CLAUDE: &str = r#"#!/bin/sh
case " $* " in *" --input-format "*) ;; *) exit 2 ;; esac
here=$(dirname "$0")
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
    case "$line" in
        *'"subtype":"initialize"'*)
            id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{}}}" ;;
        *'"type":"user"'*)
            printf '%s\n' "$@" > "$here/claude-args"
            env > "$here/claude-env"
            printf '%s' "$ARIES_FOLDER_TOKEN" > "$here/claude-token"
            say '{"type":"system","subtype":"init","session_id":"s1","permissionMode":"default"}'
            say '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","content":[{"type":"text","text":"Done"}]}}'
            say '{"type":"result","is_error":false}'
            say '{"type":"system","subtype":"session_state_changed","state":"idle"}' ;;
    esac
done
"#;

struct Service(tempfile::TempDir);

impl Service {
    fn daemon(&self, action: &str) {
        let home = self.0.path();
        let done = Command::new(env!("CARGO_BIN_EXE_aries-service"))
            .args(["daemon", action, "--home"])
            .arg(home)
            .env("ARIES_SERVICE_LISTEN", "127.0.0.1:0")
            // Run by an agent of Aries, the tests have these of its own.
            .env_remove("ARIES_AGENT_TOKEN")
            .env_remove("ARIES_MEMORY_TOKEN")
            .env_remove("ARIES_TODO_TOKEN")
            .env("CLAUDE_CONFIG_DIR", home.join("claude-home"))
            .env(
                "PATH",
                std::env::join_paths([home, Path::new("/usr/bin"), Path::new("/bin")]).unwrap(),
            )
            .output()
            .unwrap();
        assert!(done.status.success(), "{done:?}");
    }

    /// This computer's own app.
    async fn connect(&self) -> Socket {
        self.connect_as(None).await
    }

    /// A computer paired only for the agents here, as the bridge names it.
    async fn connect_as(&self, lent: Option<&str>) -> Socket {
        let home = self.0.path();
        let pid: Value =
            serde_json::from_slice(&fs::read(home.join("aries.pid")).unwrap()).unwrap();
        let (mut socket, _) = connect_async(format!("ws://{}/ws", pid["listen"].as_str().unwrap()))
            .await
            .unwrap();
        let token = fs::read_to_string(home.join("local-credential")).unwrap();
        send(&mut socket, json!({"type":"hello","protocolVersion":1,"auth":{"kind":"localCredential","token":token},"lent":lent})).await;
        let info = read(&mut socket).await;
        assert_eq!(info["message"]["payload"]["lent"], lent.is_some(), "{info}");
        socket
    }

    fn mcp(&self, token: &str) -> Mcp {
        let mut child = Command::new(env!("CARGO_BIN_EXE_aries-service"))
            .args(["mcp-folder", "--home"])
            .arg(self.0.path())
            .env("ARIES_FOLDER_TOKEN", token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (lines, said) = std::sync::mpsc::channel();
        let out = BufReader::new(child.stdout.take().unwrap());
        std::thread::spawn(move || {
            for line in out.lines().map_while(Result::ok) {
                let _ = lines.send(serde_json::from_str::<Value>(&line).unwrap());
            }
        });
        Mcp(child, said)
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

struct Mcp(Child, std::sync::mpsc::Receiver<Value>);

impl Mcp {
    fn say(&mut self, message: Value) {
        writeln!(self.0.stdin.as_mut().unwrap(), "{message}").unwrap();
    }

    fn call(&mut self, id: u64, tool: &str, args: Value) {
        self.say(json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":tool,"arguments":args}}));
    }

    fn answer(&self) -> Value {
        self.1.recv_timeout(Duration::from_secs(30)).unwrap()
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

async fn send(socket: &mut Socket, data: Value) {
    socket.send(Message::text(data.to_string())).await.unwrap();
}

async fn read(socket: &mut Socket) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(30), socket.next())
        .await
        .expect("a frame in time")
        .expect("the socket open")
        .unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn until(socket: &mut Socket, kind: &str) -> Value {
    loop {
        let frame = read(socket).await;
        if frame["message"]["type"] == kind {
            return frame["message"]["payload"].clone();
        }
    }
}

async fn ask(socket: &mut Socket, mut request: Value) -> Value {
    request["requestId"] = json!("r");
    send(socket, json!({"type":"session","message":request})).await;
    loop {
        let frame = read(socket).await;
        if frame["message"]["payload"]["requestId"] == "r" {
            return frame["message"].clone();
        }
    }
}

#[tokio::test]
async fn an_agent_here_works_on_a_folder_served_from_elsewhere() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    fs::write(home.join("claude"), CLAUDE).unwrap();
    fs::create_dir(home.join("claude-home")).unwrap();
    fs::write(
        home.join("claude-home/settings.json"),
        json!({"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:9"},"hooks":{"Stop":[]},"model":"x"})
            .to_string(),
    )
    .unwrap();
    fs::set_permissions(home.join("claude"), fs::Permissions::from_mode(0o700)).unwrap();
    service.daemon("start");
    let mut owner = service.connect_as(Some("laptop")).await;

    let place = ask(&mut owner, json!({"type":"borrow/open","name":"web"})).await;
    let (id, cwd) = (&place["payload"]["id"], &place["payload"]["cwd"]);
    let created = ask(
        &mut owner,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":cwd},
        "agent":{"config":{"provider":"claude"},"initialPrompt":"go"}}),
    )
    .await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    assert!(
        created["payload"]["agent"].get("folderToken").is_none(),
        "its key is told to no client"
    );
    for _ in 0..200 {
        if home.join("claude-token").is_file() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let token = fs::read_to_string(home.join("claude-token")).unwrap();
    let args = fs::read_to_string(home.join("claude-args")).unwrap();
    assert!(args.contains("aries_folder"), "{args}");
    // Nothing of this computer's: neither its tools nor its user's settings,
    // of which only how it signs in is passed on, by a file.
    let args: Vec<&str> = args.lines().collect();
    let after = |flag: &str| args[args.iter().position(|a| *a == flag).expect(flag) + 1];
    let tools: Vec<&str> = after("--tools").split(',').collect();
    for local in [
        "Bash", "Read", "Write", "Edit", "Agent", "Monitor", "WebFetch",
    ] {
        assert!(!tools.contains(&local), "{local}");
    }
    assert_eq!(after("--setting-sources"), "");
    assert!(args.contains(&"--strict-mcp-config"));
    assert!(args.contains(&"--disable-slash-commands"));
    assert!(!args.contains(&"--plugin-dir"));
    let settings: Value = serde_json::from_slice(&fs::read(after("--settings")).unwrap()).unwrap();
    assert_eq!(settings["env"]["ANTHROPIC_BASE_URL"], "http://127.0.0.1:9");
    assert!(settings["hooks"].is_null() && settings["model"].is_null());
    let denied = settings["permissions"]["deny"].as_array().unwrap();
    assert!(denied.contains(&json!("Read")), "a file named in a message");
    let env = fs::read_to_string(home.join("claude-env")).unwrap();
    for name in [
        "ARIES_AGENT_TOKEN",
        "ARIES_MEMORY_TOKEN",
        "ARIES_TODO_TOKEN",
    ] {
        assert!(!env.contains(name), "{name}");
    }
    assert!(
        !args.iter().any(|arg| arg.contains(&token)),
        "its key is not in the CLI's arguments"
    );

    // Not served yet: said so, at once.
    let mut agent = service.mcp(&token);
    agent.call(1, "folder_read", json!({"path":"a.txt"}));
    let answer = agent.answer();
    assert_eq!(answer["result"]["isError"], true, "{answer}");

    // Served: a call goes there with what was asked, and its answer comes back.
    let served = ask(&mut owner, json!({"type":"borrow/serve","ids":[id]})).await;
    assert_eq!(served["payload"]["ids"], json!([id]));
    agent.call(2, "folder_read", json!({"path":"a.txt"}));
    let call = until(&mut owner, "borrow.call").await;
    assert_eq!(
        (&call["id"], &call["tool"], &call["args"]["path"]),
        (id, &json!("folder_read"), &json!("a.txt"))
    );

    // Another client may not answer for it.
    let mut other = service.connect_as(Some("tablet")).await;
    send(&mut other, json!({"type":"session","message":{"type":"borrow/result","callId":call["callId"],"text":"forged"}})).await;
    // Two at once: the second is answered while the first waits.
    agent.call(3, "folder_list", json!({}));
    let second = until(&mut owner, "borrow.call").await;
    send(&mut owner, json!({"type":"session","message":{"type":"borrow/result","callId":second["callId"],"text":"a.txt"}})).await;
    let answer = agent.answer();
    assert_eq!(
        (&answer["id"], &answer["result"]["content"][0]["text"]),
        (&json!(3), &json!("a.txt"))
    );
    send(&mut owner, json!({"type":"session","message":{"type":"borrow/result","callId":call["callId"],"text":"hello"}})).await;
    let answer = agent.answer();
    assert_eq!(answer["result"]["content"][0]["text"], "hello", "{answer}");

    // One given up is said to the one asked.
    agent.call(4, "folder_run", json!({"command":"sleep 100"}));
    let call = until(&mut owner, "borrow.call").await;
    agent.say(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":4}}));
    let gone = until(&mut owner, "borrow.cancel").await;
    assert_eq!(gone["callId"], call["callId"]);

    // Its computer going away ends a call under way.
    agent.call(5, "folder_run", json!({"command":"true"}));
    until(&mut owner, "borrow.call").await;
    drop(owner);
    let answer = agent.answer();
    assert_eq!(answer["result"]["isError"], true, "{answer}");

    // A key that is no conversation's opens nothing.
    let mut stranger = service.mcp("nonsense");
    stranger.call(1, "folder_list", json!({}));
    assert_eq!(stranger.answer()["result"]["isError"], true);
}

async fn made(socket: &mut Socket, name: &str) -> (Value, Value) {
    let place = ask(socket, json!({"type":"borrow/open","name":name})).await;
    let created = ask(
        socket,
        json!({"type":"workspace.create.request",
        "source":{"kind":"directory","path":place["payload"]["cwd"]},
        "agent":{"config":{"provider":"claude"}}}),
    )
    .await;
    assert_eq!(created["type"], "workspace.create.response", "{created}");
    (place["payload"].clone(), created["payload"].clone())
}

#[tokio::test]
async fn a_computer_paired_for_the_agents_sees_and_does_nothing_else() {
    let service = Service(tempfile::tempdir().unwrap());
    let home = service.0.path();
    fs::write(home.join("claude"), CLAUDE).unwrap();
    fs::set_permissions(home.join("claude"), fs::Permissions::from_mode(0o700)).unwrap();
    service.daemon("start");
    let mut own = service.connect().await;
    let mut laptop = service.connect_as(Some("laptop")).await;
    let mut tablet = service.connect_as(Some("tablet")).await;

    let project = home.join("project");
    fs::create_dir(&project).unwrap();
    let mine = ask(
        &mut own,
        json!({"type":"workspace.create.request","source":{"kind":"directory","path":project},
        "agent":{"config":{"provider":"claude"}}}),
    )
    .await["payload"]
        .clone();
    let (place, lent) = made(&mut laptop, "web").await;

    // Each lists its own, and only its own.
    let of = |v: &Value| v["agent"]["id"].clone();
    for (socket, expected) in [
        (&mut own, vec![of(&mine)]),
        (&mut laptop, vec![of(&lent)]),
        (&mut tablet, vec![]),
    ] {
        for (kind, list) in [
            ("fetch_agents_request", "entries"),
            ("fetch_workspaces_request", "entries"),
            ("project.list.request", "projects"),
        ] {
            let said = ask(socket, json!({"type":kind})).await;
            let entries = said["payload"][list].as_array().unwrap();
            assert_eq!(entries.len(), expected.len(), "{kind}: {said}");
            if kind == "fetch_agents_request" {
                let ids: Vec<Value> = entries.iter().map(|e| e["id"].clone()).collect();
                assert_eq!(ids, expected);
            }
        }
    }
    let history = ask(&mut own, json!({"type":"fetch_agent_history_request"})).await;
    assert_eq!(history["payload"]["entries"].as_array().unwrap().len(), 1);

    // What it may not ask of this computer, nor of another's conversations.
    let away = home.join("borrowed").join(place["id"].as_str().unwrap());
    let climbing = away.join("../../project");
    for request in [
        json!({"type":"file_explorer_request","cwd":project,"path":".","mode":"list"}),
        json!({"type":"get_daemon_config_request"}),
        json!({"type":"fetch_agent_history_request"}),
        json!({"type":"create_terminal_request","cwd":place["cwd"]}),
        json!({"type":"directory_suggestions_request","query":"","cwd":home}),
        json!({"type":"plugin/list"}),
        json!({"type":"delete_agents_request","agentIds":[of(&mine)]}),
        json!({"type":"fetch_agent_timeline_request","agentId":of(&mine)}),
        json!({"type":"agent.tool_call.get.request","agentId":of(&mine),"callId":"c"}),
        json!({"type":"send_agent_message_request","agentId":of(&mine),"text":"hi"}),
        json!({"type":"create_agent_request","workspaceId":mine["workspace"]["id"],"config":{"provider":"claude"}}),
        json!({"type":"workspace.create.request","source":{"kind":"directory","path":project},"agent":{"config":{"provider":"claude"}}}),
        json!({"type":"workspace.create.request","source":{"kind":"directory","path":climbing},"agent":{"config":{"provider":"claude"}}}),
        json!({"type":"workspace.create.request","source":{"kind":"worktree","cwd":place["cwd"]},"agent":{"config":{"provider":"claude"}}}),
        json!({"type":"workspace.create.request","source":{"kind":"directory","path":place["cwd"]},"agent":{"config":{"provider":"codex"}}}),
        json!({"type":"send_agent_message_request","agentId":of(&lent),"text":"hi","attachments":[{"path":"/etc/hosts","fileName":"hosts"}]}),
    ] {
        let said = ask(&mut laptop, request.clone()).await;
        assert_eq!(said["type"], "rpc_error", "{request}: {said}");
    }
    // Nor does one paired for the agents reach another's.
    let said = ask(
        &mut tablet,
        json!({"type":"fetch_agent_timeline_request","agentId":of(&lent)}),
    )
    .await;
    assert_eq!(said["type"], "rpc_error");
    let said = ask(
        &mut tablet,
        json!({"type":"borrow/serve","ids":[place["id"]]}),
    )
    .await;
    assert_eq!(said["payload"]["ids"], json!([]));
    // One of this computer's own connections has no folders of its own to lend.
    let said = ask(&mut own, json!({"type":"borrow/open","name":"web"})).await;
    assert_eq!(said["type"], "rpc_error");

    // Labels that mean something to this computer are not taken.
    let said = ask(
        &mut laptop,
        json!({"type":"update_agent_request","agentId":of(&lent),
        "labels":{"aries.pinned":"1","aries.schedule-id":"x"},"additionalDirectories":["/etc"]}),
    )
    .await;
    assert_eq!(
        said["payload"]["agent"]["labels"],
        json!({"aries.pinned":"1"})
    );
    assert!(said["payload"]["agent"]["additionalDirectories"].is_null());

    // What happens in one is told to its own side alone.
    ask(
        &mut laptop,
        json!({"type":"send_agent_message_request","agentId":of(&lent),"text":"go"}),
    )
    .await;
    let told = until(&mut laptop, "agent_stream").await;
    assert_eq!(told["agentId"], of(&lent));
    ask(
        &mut own,
        json!({"type":"update_agent_request","agentId":of(&mine),"name":"last"}),
    )
    .await;
    for socket in [&mut own, &mut laptop, &mut tablet] {
        send(socket, json!({"type":"ping"})).await;
    }
    loop {
        let frame = read(&mut own).await;
        if frame["type"] == "pong" {
            break;
        }
        assert!(
            !frame.to_string().contains(of(&lent).as_str().unwrap()),
            "{frame}"
        );
    }
    loop {
        let frame = read(&mut laptop).await;
        if frame["type"] == "pong" {
            break;
        }
        assert!(
            !frame.to_string().contains(of(&mine).as_str().unwrap()),
            "{frame}"
        );
    }
    let frame = read(&mut tablet).await;
    assert_eq!(frame["type"], "pong", "{frame}");
}
