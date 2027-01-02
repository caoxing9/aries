use crate::harness::{Service, Socket, ask_with_timeout, connect_ws, install, read_timeout, send};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::broadcast, task::JoinHandle};
use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};

const CLAUDE: &str = r#"#!/bin/bash
case " $* " in *" --input-format "*) ;; *) exit 2 ;; esac
here=$(dirname "$0")
say() { printf '%s\n' "$1"; }
text() { say "{\"type\":\"assistant\",\"parent_tool_use_id\":null,\"message\":{\"id\":\"$1\",\"content\":[{\"type\":\"text\",\"text\":\"$2\"}]}}"; }
ended() {
    say "$1"
    say '{"type":"system","subtype":"session_state_changed","state":"idle"}'
}
while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
    case "$line" in
        *'"type":"control_request"'*)
            say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{}}}" ;;
        *'"type":"user"'*)
            printf '%s\n' "$line" >> "$here/prompts"
            printf '%s\n' "$*" > "$here/args"
            say '{"type":"system","subtype":"init","session_id":"s1","permissionMode":"default"}'
            case "$line" in
                *SLOW*)
                    text m1 'First half.'
                    over='{"type":"result","is_error":false}'
                    while [ ! -f "$here/go" ]; do
                        if IFS= read -r -t 1 more; then
                            case "$more" in
                                *interrupt*)
                                    id=$(printf '%s' "$more" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
                                    say "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$id\",\"response\":{}}}"
                                    over='{"type":"result","subtype":"error_during_execution","is_error":true}'
                                    break ;;
                            esac
                        fi
                    done
                    [ -f "$here/go" ] && text m2 ' Second half.'
                    ended "$over" ;;
                *FAIL*)
                    ended '{"type":"result","is_error":true,"result":"The model is not there"}' ;;
                *)
                    text m1 'Done there.'
                    ended '{"type":"result","is_error":false}' ;;
            esac ;;
    esac
done
"#;

const CATALOG: &str = r#"{"fetchedAt":1000,"staleAt":9000000000000,"catalog":{"config":{"models":[
    {"id":"claude-there-1","name":"There 1"}]}}}"#;

const PEER: &str = "host_mini";

struct Machine(Service);

impl Machine {
    fn start() -> Self {
        let machine = Self(Service(tempfile::tempdir().unwrap()));
        let home = machine.home();
        install(home, "claude", CLAUDE);
        let models = home.join("claude-home/cache/model-catalog");
        fs::create_dir_all(&models).unwrap();
        fs::write(models.join("me-cc.json"), CATALOG).unwrap();
        machine.run("start");
        machine
    }

    fn run(&self, what: &str) {
        let done = self
            .0
            .daemon_cmd(what, &[Path::new("/usr/bin"), Path::new("/bin")])
            .env_remove("ARIES_AGENT_TOKEN")
            .env("CLAUDE_CONFIG_DIR", self.home().join("claude-home"))
            .output()
            .unwrap();
        assert!(done.status.success(), "{done:?}");
    }

    fn at(&self) -> PathBuf {
        self.home().join("aries.pid")
    }

    fn home(&self) -> &Path {
        self.0.0.path()
    }

    fn prompts(&self) -> String {
        fs::read_to_string(self.home().join("prompts")).unwrap_or_default()
    }

    async fn connect(&self, lent: Option<&str>, events: bool) -> Socket {
        let mut socket = connect_ws(self.home()).await;
        send(
            &mut socket,
            json!({"type":"hello","protocolVersion":1,"lent":lent,"capabilities":{"events":events},
                "auth":{"kind":"localCredential","token":self.0.local_credential()}}),
        )
        .await;
        read_timeout(&mut socket, Duration::from_secs(10)).await;
        socket
    }
}

#[derive(Default)]
struct Told {
    calls: Vec<Value>,
    answers: Vec<Value>,
    offline: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Losing {
    Message,
    Receipt,
}

struct Bridge {
    url: String,
    cut: broadcast::Sender<()>,
    losing: Arc<Mutex<Option<Losing>>>,
    _task: JoinHandle<()>,
}

async fn bridge(to: &Machine) -> Bridge {
    let at = to.at();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let (cut, _) = broadcast::channel(4);
    let cuts = cut.clone();
    let losing = Arc::new(Mutex::new(None));
    let to_lose = losing.clone();
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (at, mut cut, to_lose) = (at.clone(), cuts.subscribe(), to_lose.clone());
            tokio::spawn(async move {
                let Ok(pid) = fs::read(at) else {
                    return;
                };
                let pid: Value = serde_json::from_slice(&pid).unwrap();
                let there = format!("ws://{}/ws", pid["listen"].as_str().unwrap());
                let Ok((mut far, _)) = connect_async(there).await else {
                    return;
                };
                let mut near = accept_async(stream).await.unwrap();
                let hello = near.next().await.unwrap().unwrap();
                let mut hello: Value = serde_json::from_str(hello.to_text().unwrap()).unwrap();
                hello["lent"] = json!("laptop");
                hello["bridged"] = json!(true);
                far.send(Message::text(hello.to_string())).await.unwrap();
                let mut loses_receipt = false;
                loop {
                    let sent = tokio::select! {
                        _ = cut.recv() => return,
                        Some(Ok(frame)) = near.next() => {
                            if frame.to_text().is_ok_and(|t| t.contains("send_agent_message_request")) {
                                match to_lose.lock().unwrap().take() {
                                    Some(Losing::Message) => return,
                                    lost => loses_receipt = lost == Some(Losing::Receipt),
                                }
                            }
                            far.send(frame).await
                        }
                        frame = far.next() => match frame {
                            Some(Ok(_)) if loses_receipt => return,
                            Some(Ok(frame)) => near.send(frame).await,
                            _ => return,
                        },
                        else => return,
                    };
                    if sent.is_err() {
                        return;
                    }
                }
            });
        }
    });
    Bridge {
        url,
        cut,
        losing,
        _task: task,
    }
}

struct Desktop {
    told: Arc<Mutex<Told>>,
    asks: tokio::sync::mpsc::UnboundedSender<Value>,
    task: JoinHandle<()>,
}

impl Drop for Desktop {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn desktop(here: &Machine, there: &Machine, url: String, trusted: bool) -> Desktop {
    let mut desk = here.connect(None, false).await;
    let mut owner = there.connect(Some("laptop"), true).await;
    let served = ask(
        &mut desk,
        json!({"type":"peers/serve","places":[],"computers":[
            {"id":PEER,"name":"Mini 01","trusted":trusted},
            {"id":"host_off","name":"Asleep","trusted":true},
        ]}),
    )
    .await;
    assert_eq!(served["type"], "peers/serve/response", "{served}");
    let told = Arc::new(Mutex::new(Told::default()));
    let credential = there.home().join("local-credential");
    let (asks, mut to_ask) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let seen = told.clone();
    let task = tokio::spawn(async move {
        let mut lent = Value::Null;
        loop {
            let frame = tokio::select! {
                Some(ask) = to_ask.recv() => {
                    send(&mut desk, json!({"type":"session","message":ask})).await;
                    continue;
                }
                frame = read_timeout(&mut desk, Duration::from_secs(120)) => frame,
            };
            let message = &frame["message"];
            if message["type"] == "peers/ask/response" {
                seen.lock()
                    .unwrap()
                    .answers
                    .push(message["payload"].clone());
            }
            if message["type"] != "peers.call" {
                continue;
            }
            let call = message["payload"].clone();
            let offline = seen.lock().unwrap().offline || call["host"] == "host_off";
            let said = match call["op"].as_str().unwrap() {
                _ if offline => json!({"error":"It is not connected"}),
                "endpoint" => {
                    let token = fs::read_to_string(&credential).unwrap();
                    json!({"result":{"url":url,"token":token}})
                }
                "open" if lent == json!([call["place"], call["folder"]]) => {
                    json!({"result":{"place":call["place"],"cwd":""}})
                }
                "open" => {
                    let made = ask(&mut owner, json!({"type":"borrow/open","name":"web"})).await;
                    let (place, cwd) = (&made["payload"]["id"], &made["payload"]["cwd"]);
                    ask(&mut owner, json!({"type":"borrow/serve","ids":[place]})).await;
                    lent = json!([place, call["folder"]]);
                    json!({"result":{"place":place,"cwd":cwd}})
                }
                _ => json!({"result":{}}),
            };
            seen.lock().unwrap().calls.push(call.clone());
            let mut result = said;
            result["type"] = json!("peers/result");
            result["callId"] = call["callId"].clone();
            send(&mut desk, json!({"type":"session","message":result})).await;
        }
    });
    Desktop { told, asks, task }
}

impl Desktop {
    fn calls(&self, op: &str) -> Vec<Value> {
        let told = self.told.lock().unwrap();
        let of = told.calls.iter().filter(|call| call["op"] == op);
        of.cloned().collect()
    }
}

async fn ask(socket: &mut Socket, request: Value) -> Value {
    ask_with_timeout(socket, request, Duration::from_secs(60)).await
}

async fn until<T>(what: &str, mut check: impl AsyncFnMut() -> Option<T>) -> T {
    let started = Instant::now();
    loop {
        if let Some(found) = check().await {
            return found;
        }
        assert!(started.elapsed() < Duration::from_secs(40), "never: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

struct World {
    here: Machine,
    there: Machine,
    bridge: Bridge,
    desktop: Desktop,
    own: Socket,
    parent: String,
    project: PathBuf,
}

impl World {
    async fn new() -> Self {
        Self::with_trust(true).await
    }

    async fn with_trust(trusted: bool) -> Self {
        let (here, there) = (Machine::start(), Machine::start());
        let bridge = bridge(&there).await;
        let desktop = desktop(&here, &there, bridge.url.clone(), trusted).await;
        let project = here.home().join("web");
        fs::create_dir(&project).unwrap();
        let project = project.canonicalize().unwrap();
        fs::write(project.join("README.md"), "# web\n").unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["add", "."],
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                "init",
            ],
        ] {
            let done = Command::new("git")
                .args(args)
                .current_dir(&project)
                .status();
            assert!(done.unwrap().success());
        }
        let mut own = here.connect(None, false).await;
        let made = ask(
            &mut own,
            json!({"type":"workspace.create.request","source":{"kind":"directory","path":project},
                "agent":{"config":{"provider":"claude"}}}),
        )
        .await;
        let parent = made["payload"]["agent"]["id"].as_str().unwrap().to_owned();
        Self {
            here,
            there,
            bridge,
            desktop,
            own,
            parent,
            project,
        }
    }

    async fn spawn(&mut self, more: Value) -> Value {
        let mut request = json!({"type":"agent.worker.spawn.request","parentAgentId":self.parent,
            "agentHost":"mini 01","isolation":"shared","notifyParent":false});
        for (key, value) in more.as_object().unwrap() {
            request[key] = value.clone();
        }
        ask(&mut self.own, request).await
    }

    async fn worker(&mut self, more: Value) -> String {
        let made = self.spawn(more).await;
        assert_eq!(made["type"], "agent.worker.spawn.response", "{made}");
        assert_eq!(made["payload"]["agentHost"]["name"], "Mini 01", "{made}");
        made["payload"]["workerId"].as_str().unwrap().to_owned()
    }

    async fn agent(&mut self, id: &str) -> Value {
        let said = ask(
            &mut self.own,
            json!({"type":"fetch_agent_request","agentId":id}),
        )
        .await;
        said["payload"]["agent"].clone()
    }

    async fn settled(&mut self, id: &str) -> Value {
        until("the worker's turn ends", async || {
            let agent = self.agent(id).await;
            let over = !matches!(agent["status"].as_str(), Some("running" | "initializing"));
            over.then_some(agent)
        })
        .await
    }

    async fn items(&mut self, id: &str, kind: &str) -> Vec<Value> {
        let page = ask(
            &mut self.own,
            json!({"type":"fetch_agent_timeline_request","agentId":id,"limit":200}),
        )
        .await;
        page["payload"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["item"].clone())
            .filter(|item| item["type"] == kind)
            .collect()
    }

    async fn said(&mut self, id: &str) -> String {
        let said = self.items(id, "assistant_message").await;
        said.iter()
            .filter_map(|item| item["text"].as_str())
            .collect()
    }

    async fn lent(&self) -> Vec<Value> {
        let mut socket = self.there.connect(Some("laptop"), true).await;
        let said = ask(&mut socket, json!({"type":"fetch_agents_request"})).await;
        said["payload"]["entries"].as_array().unwrap().clone()
    }
}

#[tokio::test]
async fn a_paired_computer_is_listed_and_routed_to_by_name() {
    let mut world = World::new().await;
    let targets = ask(
        &mut world.own,
        json!({"type":"agent.orchestration.targets.request"}),
    )
    .await;
    let hosts = &targets["payload"]["agentHosts"];
    assert_eq!(
        (&hosts[0]["name"], &hosts[0]["status"]),
        (&json!("Mini 01"), &json!("online"))
    );
    let provider = &hosts[0]["providers"][0];
    assert_eq!(provider["provider"], "claude", "{hosts}");
    let models = provider["models"].as_array().unwrap();
    assert!(
        models.iter().any(|m| m["id"] == "claude-there-1"),
        "{hosts}"
    );
    assert_eq!(hosts[1]["status"], "offline");
    assert!(hosts[1]["error"].as_str().unwrap().contains("Asleep"));

    let mut route = async |more: Value| {
        let mut request = json!({"type":"agent.orchestration.route.request"});
        for (key, value) in more.as_object().unwrap() {
            request[key] = value.clone();
        }
        ask(&mut world.own, request).await
    };
    for spec in ["Mini 01", "mini 01", PEER] {
        let said = route(json!({"agentHost":spec})).await;
        assert_eq!(said["payload"]["provider"], "claude", "{said}");
        assert_eq!(said["payload"]["agentHost"]["id"], PEER, "{said}");
    }
    let said = route(json!({"to":"codex"})).await;
    assert!(said["payload"]["agentHost"].is_null(), "{said}");
    for (more, why) in [
        (json!({"agentHost":"Studio"}), "Mini 01, Asleep"),
        (json!({"agentHost":"Asleep"}), "cannot be reached"),
        (
            json!({"agentHost":"Mini 01","to":"codex"}),
            "Only Claude Code",
        ),
        (json!({"agentHost":""}), "name or id"),
        (json!({"agentHost":{"id":PEER}}), "name or id"),
    ] {
        let said = route(more.clone()).await;
        assert_eq!(said["type"], "rpc_error", "{more}: {said}");
        let error = said["payload"]["error"].as_str().unwrap();
        assert!(error.contains(why), "{more}: {error}");
    }
}

#[tokio::test]
async fn a_worker_of_another_computer_works_in_a_worktree_here_and_reports_back() {
    let mut world = World::new().await;
    let id = world
        .worker(json!({"prompt":"Tidy the readme","isolation":"worktree","notifyParent":true,"label":"tidy"}))
        .await;
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "idle", "{done}");
    assert_eq!(world.said(&id).await, "Done there.");

    let opened = world.desktop.calls("open");
    let worktree = done["cwd"].as_str().unwrap();
    assert_eq!(opened[0]["folder"], worktree);
    assert_ne!(Path::new(worktree), world.project);
    assert!(Path::new(worktree).join("README.md").is_file());
    assert_eq!(opened[0]["readOnly"], false);
    assert_eq!(opened[0]["worker"], id.as_str());
    let there = world.there.prompts();
    assert!(there.contains("Tidy the readme"), "{there}");
    until("the parent is told", async || {
        world.here.prompts().contains("Done there.").then_some(())
    })
    .await;
    assert!(!world.here.prompts().contains("Tidy the readme"));

    let listed = ask(
        &mut world.own,
        json!({"type":"agent.worker.list.request","parentAgentId":world.parent,"workerIds":[id]}),
    )
    .await;
    assert_eq!(
        listed["payload"]["workers"][0]["agentHost"]["name"], "Mini 01",
        "{listed}"
    );

    let sent = ask(
        &mut world.own,
        json!({"type":"agent.worker.send.request","parentAgentId":world.parent,"workerId":id,"text":"And the license"}),
    )
    .await;
    assert_eq!(sent["type"], "agent.worker.send.response", "{sent}");
    until("the follow-up is answered", async || {
        (world.said(&id).await == "Done there.Done there.").then_some(())
    })
    .await;
    world.settled(&id).await;
    assert_eq!(world.desktop.calls("open").len(), 1, "one connection");
    assert_eq!(world.lent().await.len(), 1, "one conversation there");
    assert_eq!(world.there.prompts().lines().count(), 2);

    fs::write(Path::new(worktree).join("README.md"), "# Tidy\n").unwrap();
    let applied = until("its diff is settled", async || {
        let said = ask(
            &mut world.own,
            json!({"type":"agent.worker.apply.request","workerId":id,"removeWorktree":true}),
        )
        .await;
        (!said.to_string().contains("still settling")).then_some(said)
    })
    .await;
    assert_eq!(applied["type"], "agent.worker.apply.response", "{applied}");
    assert_eq!(
        fs::read_to_string(world.project.join("README.md")).unwrap(),
        "# Tidy\n"
    );
    let cleaned = ask(
        &mut world.own,
        json!({"type":"agent.worker.cleanup.request","workerId":id,"force":true}),
    )
    .await;
    assert_eq!(
        cleaned["type"], "agent.worker.cleanup.response",
        "{cleaned}"
    );
    until("its place is given back", async || {
        (!world.desktop.calls("close").is_empty()).then_some(())
    })
    .await;
    let left = world.lent().await;
    assert!(left.iter().all(|a| !a["archivedAt"].is_null()), "{left:?}");
}

#[tokio::test]
async fn a_read_only_worker_is_lent_the_folder_only_to_read() {
    let mut world = World::new().await;
    let id = world
        .worker(json!({"prompt":"Look around","isolation":"readonly"}))
        .await;
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "idle", "{done}");
    assert_eq!(done["currentModeId"], "plan");
    let opened = world.desktop.calls("open");
    assert_eq!(
        opened[0]["folder"].as_str().map(Path::new),
        Some(&*world.project)
    );
    assert_eq!(opened[0]["readOnly"], true);
    assert!(
        world
            .desktop
            .calls("unasked")
            .iter()
            .all(|c| c["on"] == false)
    );
    assert!(world.there.prompts().contains("READ-ONLY"));
}

#[tokio::test]
async fn a_turn_goes_on_after_the_connection_is_lost() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"SLOW work"})).await;
    until("the first half", async || {
        (world.said(&id).await == "First half.").then_some(())
    })
    .await;
    world.bridge.cut.send(()).unwrap();
    until("it says so", async || {
        (!world.items(&id, "retry").await.is_empty()).then_some(())
    })
    .await;
    assert_eq!(world.agent(&id).await["status"], "running");
    fs::write(world.there.home().join("go"), "").unwrap();
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "idle", "{done}");
    assert_eq!(world.said(&id).await, "First half.\n\n Second half.");
    assert_eq!(world.there.prompts().lines().count(), 1, "said once");
    assert_eq!(world.items(&id, "user_message").await.len(), 1);
}

#[tokio::test]
async fn a_turn_the_other_computer_dropped_by_restarting_is_not_said_to_be_done() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"SLOW work"})).await;
    until("the first half", async || {
        (world.said(&id).await == "First half.").then_some(())
    })
    .await;
    world.there.run("stop");
    world.there.run("start");
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "error", "{done}");
    let error = done["lastError"].as_str().unwrap();
    assert!(error.starts_with("Mini 01: "), "{error}");
    assert_eq!(world.said(&id).await, "First half.");
}

#[tokio::test]
async fn canceling_stops_the_agent_there() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"SLOW work"})).await;
    until("the first half", async || {
        (world.said(&id).await == "First half.").then_some(())
    })
    .await;
    assert_eq!(world.lent().await[0]["status"], "running");
    let said = ask(
        &mut world.own,
        json!({"type":"agent.worker.cancel.request","parentAgentId":world.parent,"workerId":id}),
    )
    .await;
    assert_eq!(said["type"], "agent.worker.cancel.response", "{said}");
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "idle", "{done}");
    until("it is stopped there", async || {
        (world.lent().await[0]["status"] != "running").then_some(())
    })
    .await;
}

#[tokio::test]
async fn a_failure_there_is_the_workers_own_with_the_computers_name() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"FAIL now"})).await;
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "error", "{done}");
    let error = done["lastError"].as_str().unwrap();
    assert!(error.starts_with("Mini 01: "), "{error}");
    assert_eq!(world.items(&id, "error").await.len(), 1);
}

#[tokio::test]
async fn what_its_commands_ask_waits_for_the_user_here() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"SLOW work"})).await;
    let place = until("the folder is lent", async || {
        let agent = world.said(&id).await;
        let served = world.lent().await;
        let cwd = served.first()?["cwd"].as_str()?.to_owned();
        (agent == "First half.").then(|| cwd.split('/').rev().nth(1).unwrap().to_owned())
    })
    .await;
    let what = json!({"kind":"command","text":"pnpm install","cwd":".","folder":"/web","network":true,
        "warning":"With the network: it can send what it reads anywhere"});
    let asked =
        |n: &str| json!({"type":"peers/ask","requestId":n,"askId":n,"place":place,"ask":what});
    world.desktop.asks.send(asked("1")).unwrap();
    let card = until("the user is asked", async || {
        let agent = world.agent(&id).await;
        agent["pendingPermissions"].get(0).cloned()
    })
    .await;
    assert_eq!(card["description"], "pnpm install");
    assert!(card["title"].as_str().unwrap().contains("Mini 01"));
    let status = ask(
        &mut world.own,
        json!({"type":"agent.worker.list.request","parentAgentId":world.parent,"workerIds":[id]}),
    )
    .await;
    assert_eq!(status["payload"]["summary"][0]["phase"], "waiting_human");
    let answer = json!({"type":"agent_permission_response","agentId":id,
        "response":{"behavior":"allow","selectedActionId":"once"}});
    let mut answer = answer;
    answer["requestId"] = card["id"].clone();
    send(&mut world.own, json!({"type":"session","message":answer})).await;
    let told = world.desktop.told.clone();
    let first = until("the desktop hears it", async || {
        told.lock().unwrap().answers.first().cloned()
    })
    .await;
    assert_eq!(first["answer"], "once");

    world.desktop.asks.send(asked("2")).unwrap();
    until("asked again", async || {
        let agent = world.agent(&id).await;
        (agent["pendingPermissions"].as_array()?.len() == 1).then_some(())
    })
    .await;
    world
        .desktop
        .asks
        .send(json!({"type":"peers/unask","askId":"2"}))
        .unwrap();
    until("taken back", async || {
        let agent = world.agent(&id).await;
        agent["pendingPermissions"]
            .as_array()?
            .is_empty()
            .then_some(())
    })
    .await;
    fs::write(world.there.home().join("go"), "").unwrap();
    assert_eq!(world.settled(&id).await["status"], "idle");
}

#[tokio::test]
async fn one_that_cannot_be_reached_is_never_replaced_by_this_computer() {
    let mut world = World::new().await;
    let refused = async |world: &mut World, more: Value| {
        let said = world.spawn(more.clone()).await;
        assert_eq!(said["type"], "rpc_error", "{more}: {said}");
        said["payload"]["error"].as_str().unwrap().to_owned()
    };
    for more in [
        json!({"prompt":"x","agentHost":"Asleep","isolation":"worktree"}),
        json!({"prompt":"x","agentHost":"Studio"}),
        json!({"prompt":"x","to":"codex"}),
        json!({"prompt":"x","agentHost":7}),
    ] {
        refused(&mut world, more).await;
    }
    world.desktop.told.lock().unwrap().offline = true;
    let why = refused(&mut world, json!({"prompt":"x","isolation":"worktree"})).await;
    assert!(why.contains("'Mini 01' cannot be reached"), "{why}");
    world.desktop.task.abort();
    let why = until("the desktop is gone", async || {
        let why = refused(&mut world, json!({"prompt":"x"})).await;
        why.contains("desktop app").then_some(why)
    })
    .await;
    assert!(why.contains("Mini 01") || why.contains("mini 01"), "{why}");
    let listed = ask(
        &mut world.own,
        json!({"type":"agent.worker.list.request","parentAgentId":world.parent}),
    )
    .await;
    assert_eq!(listed["payload"]["workers"], json!([]));
    let trees = Command::new("git")
        .args(["worktree", "list"])
        .current_dir(&world.project)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&trees.stdout).lines().count(), 1);
    assert_eq!(world.here.prompts() + &world.there.prompts(), "");
}

#[tokio::test]
async fn a_message_that_arrived_as_the_connection_ended_is_answered_once() {
    let mut world = World::new().await;
    *world.bridge.losing.lock().unwrap() = Some(Losing::Receipt);
    let id = world.worker(json!({"prompt":"Quick"})).await;
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "idle", "{done}");
    assert_eq!(world.said(&id).await, "Done there.");
    assert_eq!(world.there.prompts().lines().count(), 1);
    assert!(world.bridge.losing.lock().unwrap().is_none());
}

#[tokio::test]
async fn a_message_lost_on_the_way_is_sent_again_as_it_was() {
    let mut world = World::new().await;
    *world.bridge.losing.lock().unwrap() = Some(Losing::Message);
    let id = world
        .worker(json!({"prompt":"Quick","isolation":"readonly"}))
        .await;
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "idle", "{done}");
    assert_eq!(world.said(&id).await, "Done there.");
    let there = world.there.prompts();
    assert_eq!(there.lines().count(), 1, "{there}");
    assert_eq!(there.matches("READ-ONLY for you").count(), 1, "{there}");
}

#[tokio::test]
async fn one_canceled_while_out_of_reach_is_stopped_soon_after() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"SLOW work"})).await;
    until("the first half", async || {
        (world.said(&id).await == "First half.").then_some(())
    })
    .await;
    world.desktop.told.lock().unwrap().offline = true;
    world.bridge.cut.send(()).unwrap();
    until("it says so", async || {
        (!world.items(&id, "retry").await.is_empty()).then_some(())
    })
    .await;
    ask(
        &mut world.own,
        json!({"type":"agent.worker.cancel.request","parentAgentId":world.parent,"workerId":id}),
    )
    .await;
    assert_eq!(world.settled(&id).await["status"], "idle");
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(world.lent().await[0]["status"], "running");
    world.desktop.told.lock().unwrap().offline = false;
    let back = Instant::now();
    until("it is stopped there", async || {
        (world.lent().await[0]["status"] != "running").then_some(())
    })
    .await;
    assert!(
        back.elapsed() < Duration::from_secs(12),
        "{:?}",
        back.elapsed()
    );
}

#[tokio::test]
async fn a_follow_up_goes_on_after_the_other_computer_restarted_or_fails_when_it_is_off() {
    let mut world = World::new().await;
    let id = world.worker(json!({"prompt":"One"})).await;
    world.settled(&id).await;
    let follow = |text: &str| json!({"type":"agent.worker.send.request","workerId":id,"text":text});
    world.there.run("stop");
    world.there.run("start");
    let mut two = follow("Two");
    two["parentAgentId"] = json!(world.parent);
    ask(&mut world.own, two).await;
    until("it is answered", async || {
        (world.said(&id).await == "Done there.Done there.").then_some(())
    })
    .await;
    assert_eq!(world.settled(&id).await["status"], "idle");
    world.desktop.told.lock().unwrap().offline = true;
    world.bridge.cut.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut three = follow("Three");
    three["parentAgentId"] = json!(world.parent);
    ask(&mut world.own, three).await;
    let done = world.settled(&id).await;
    assert_eq!(done["status"], "error", "{done}");
    assert!(
        done["lastError"]
            .as_str()
            .unwrap()
            .contains("cannot be reached")
    );
    assert_eq!(world.here.prompts(), "");
    assert!(!world.there.prompts().contains("Three"));
}

#[tokio::test]
async fn a_worker_whose_worktree_is_gone_goes_on_in_a_new_one_told_once_what_was_said() {
    let mut world = World::new().await;
    let id = world
        .worker(json!({"prompt":"One","isolation":"worktree"}))
        .await;
    let first = world.settled(&id).await["cwd"].clone();
    fs::write(
        Path::new(first.as_str().unwrap()).join("README.md"),
        "# 1\n",
    )
    .unwrap();
    until("its diff is applied", async || {
        let said = ask(
            &mut world.own,
            json!({"type":"agent.worker.apply.request","workerId":id,"removeWorktree":true}),
        )
        .await;
        (said["type"] == "agent.worker.apply.response").then_some(())
    })
    .await;
    ask(
        &mut world.own,
        json!({"type":"agent.worker.send.request","parentAgentId":world.parent,"workerId":id,"text":"Two"}),
    )
    .await;
    until("it is answered", async || {
        (world.said(&id).await == "Done there.Done there.").then_some(())
    })
    .await;
    let second = world.settled(&id).await["cwd"].clone();
    assert_ne!(first, second);
    let opened = world.desktop.calls("open");
    assert_eq!(opened.last().unwrap()["folder"], second);
    let there = world.there.prompts();
    let told = there.lines().last().unwrap();
    assert_eq!(told.matches("## Recent Context").count(), 1, "{told}");
    assert!(!told.contains("aries worker read"), "{told}");
}

#[tokio::test]
async fn a_main_conversation_hands_off_in_place_to_a_paired_computer_and_back_to_this_computer() {
    let mut world = World::new().await;
    let id = world.parent.clone();

    // Complete one local turn, then put the local main conversation into bypassPermissions.
    ask(
        &mut world.own,
        json!({"type":"send_agent_message_request","agentId":id,"text":"Local turn one"}),
    )
    .await;
    until("local turn done", async || {
        let a = world.agent(&id).await;
        (a["status"] == "idle" && world.here.prompts().contains("Local turn one")).then_some(())
    })
    .await;
    let mode_set = ask(
        &mut world.own,
        json!({"type":"set_agent_mode_request","agentId":id,"modeId":"bypassPermissions"}),
    )
    .await;
    assert_ne!(mode_set["type"], "rpc_error", "{mode_set}");

    // 1. Manually hand off in-place from This computer -> Mini 01.
    let to_remote = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "agentHost": PEER,
            "provider": "claude",
            "model": "claude-there-1",
            "mode": "in_place",
            "brief": "## Goal\nContinue on Mini",
            "initialPrompt": "Continue there"
        }),
    )
    .await;
    assert_eq!(to_remote["type"], "agent.handoff.response", "{to_remote}");
    let remote_agent = &to_remote["payload"]["agent"];
    assert_eq!(remote_agent["id"], id);
    assert_eq!(remote_agent["agentHost"]["id"], PEER);
    assert_eq!(remote_agent["agentHost"]["name"], "Mini 01");
    assert_eq!(remote_agent["agentHost"]["readOnly"], false);
    assert_eq!(remote_agent["model"], "claude-there-1");
    assert_eq!(remote_agent["currentModeId"], "bypassPermissions");

    until("remote turn answered", async || {
        let a = world.agent(&id).await;
        (a["status"] == "idle" && world.said(&id).await.contains("Done there.")).then_some(())
    })
    .await;

    let opened = world.desktop.calls("open");
    assert_eq!(opened.len(), 1, "{opened:?}");
    assert_eq!(opened[0]["readOnly"], false);

    // Remote prompt must carry the handoff brief once without duplicating `history()`.
    let there_prompts = world.there.prompts();
    assert!(
        there_prompts.contains("[In-place handoff from claude")
            && there_prompts.contains("Continue on Mini")
            && there_prompts.contains("Continue there"),
        "{there_prompts}"
    );
    assert!(
        !there_prompts.contains("## Recent Context"),
        "handoff brief should not be duplicated by peers::history: {there_prompts}"
    );

    let handoffs_after_remote = world.items(&id, "handoff").await;
    assert_eq!(handoffs_after_remote.len(), 1);
    assert_eq!(handoffs_after_remote[0]["toAgentHost"]["name"], "Mini 01");

    // Re-apply bypassPermissions on the trusted remote conversation before switching back,
    // since the mock Claude init event emits `permissionMode: "default"`.
    let remote_mode_set = ask(
        &mut world.own,
        json!({"type":"set_agent_mode_request","agentId":id,"modeId":"bypassPermissions"}),
    )
    .await;
    assert_ne!(remote_mode_set["type"], "rpc_error", "{remote_mode_set}");

    // 2. Manually hand off in-place BACK from Mini 01 -> This computer.
    let back_local = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "provider": "claude",
            "mode": "in_place",
            "brief": "## Goal\nBack local",
            "initialPrompt": "Finish locally"
        }),
    )
    .await;
    assert_eq!(back_local["type"], "agent.handoff.response", "{back_local}");
    let local_agent = &back_local["payload"]["agent"];
    assert_eq!(local_agent["id"], id);
    assert!(
        local_agent["agentHost"].is_null(),
        "agentHost must be removed when handed back to this computer: {local_agent}"
    );
    assert_eq!(local_agent["currentModeId"], "bypassPermissions");

    until("local turn after switch-back done", async || {
        let a = world.agent(&id).await;
        (a["status"] == "idle" && world.here.prompts().contains("Finish locally")).then_some(())
    })
    .await;
    let here_prompts = world.here.prompts();
    assert!(
        here_prompts.contains("[In-place handoff from claude on Mini 01")
            && here_prompts.contains("Back local")
            && here_prompts.contains("Finish locally"),
        "{here_prompts}"
    );

    // Sweeper must close the old lent folder and archive the remote workspace on Mini 01.
    until("old remote place closed", async || {
        (!world.desktop.calls("close").is_empty()).then_some(())
    })
    .await;
    until("remote workspace archived", async || {
        world.lent().await.is_empty().then_some(())
    })
    .await;

    let handoffs_after_back = world.items(&id, "handoff").await;
    assert_eq!(handoffs_after_back.len(), 2);
    assert_eq!(handoffs_after_back[1]["fromAgentHost"]["name"], "Mini 01");
    assert!(handoffs_after_back[1]["toAgentHost"].is_null());
}

#[tokio::test]
async fn manual_handoff_to_a_paired_computer_fails_closed_and_rejects_agent_tokens() {
    let mut world = World::new().await;
    let id = world.parent.clone();

    // Agent-initiated handoff (passing `token`) is strictly refused.
    let by_agent = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "token": "some-agent-token",
            "agentId": id,
            "agentHost": PEER,
            "provider": "claude",
            "mode": "in_place",
            "brief": "Attempted auto switch"
        }),
    )
    .await;
    assert_eq!(by_agent["type"], "rpc_error", "{by_agent}");
    assert!(
        by_agent["payload"]["error"]
            .as_str()
            .unwrap()
            .contains("manually"),
        "{by_agent}"
    );

    // Offline peer fails closed and does not modify the local conversation.
    let offline = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "agentHost": "host_off",
            "provider": "claude",
            "mode": "in_place",
            "brief": "Try offline"
        }),
    )
    .await;
    assert_eq!(offline["type"], "rpc_error", "{offline}");

    // Unknown peer fails closed.
    let unknown = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "agentHost": "no-such-computer",
            "provider": "claude",
            "mode": "in_place",
            "brief": "Try unknown"
        }),
    )
    .await;
    assert_eq!(unknown["type"], "rpc_error", "{unknown}");

    // Missing model on an online peer fails closed.
    let bad_model = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "agentHost": PEER,
            "provider": "claude",
            "model": "claude-does-not-exist",
            "mode": "in_place",
            "brief": "Try missing model"
        }),
    )
    .await;
    assert_eq!(bad_model["type"], "rpc_error", "{bad_model}");

    // Conversation stayed untouched locally after all refusals.
    let intact = world.agent(&id).await;
    assert!(intact["agentHost"].is_null(), "{intact}");
    assert!(world.items(&id, "handoff").await.is_empty());

    // `new_conversation` handoff to an online peer succeeds and creates a promoted remote conversation.
    let fresh = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "agentHost": PEER,
            "provider": "claude",
            "model": "claude-there-1",
            "mode": "new_conversation",
            "brief": "## Goal\nFresh on Mini",
            "initialPrompt": "Start fresh"
        }),
    )
    .await;
    assert_eq!(fresh["type"], "agent.handoff.response", "{fresh}");
    let new_id = fresh["payload"]["agent"]["id"].as_str().unwrap().to_owned();
    assert_ne!(new_id, id);
    assert_eq!(fresh["payload"]["agent"]["agentHost"]["id"], PEER);
    assert_eq!(fresh["payload"]["agent"]["agentHost"]["readOnly"], false);
    until("fresh remote conversation answered", async || {
        let a = world.agent(&new_id).await;
        (a["status"] == "idle" && world.said(&new_id).await.contains("Done there.")).then_some(())
    })
    .await;
    assert!(world.agent(&id).await["agentHost"].is_null());
}

#[tokio::test]
async fn untrusted_paired_computer_caps_handoff_mode_below_bypass() {
    let mut world = World::with_trust(false).await;
    let id = world.parent.clone();

    let mode_set = ask(
        &mut world.own,
        json!({"type":"set_agent_mode_request","agentId":id,"modeId":"bypassPermissions"}),
    )
    .await;
    assert_ne!(mode_set["type"], "rpc_error", "{mode_set}");

    // Even requesting bypassPermissions on an untrusted peer caps at rank 3 (`auto`).
    let handed = ask(
        &mut world.own,
        json!({
            "type": "agent.handoff.request",
            "agentId": id,
            "agentHost": PEER,
            "provider": "claude",
            "model": "claude-there-1",
            "modeId": "bypassPermissions",
            "mode": "in_place",
            "brief": "## Goal\nUntrusted check"
        }),
    )
    .await;
    assert_eq!(handed["type"], "agent.handoff.response", "{handed}");
    assert_eq!(handed["payload"]["agent"]["currentModeId"], "auto");

    // Raising mode to bypassPermissions later on an untrusted peer is also refused.
    let raise_bypass = ask(
        &mut world.own,
        json!({"type":"set_agent_mode_request","agentId":id,"modeId":"bypassPermissions"}),
    )
    .await;
    assert_eq!(raise_bypass["type"], "rpc_error", "{raise_bypass}");
    assert_eq!(world.agent(&id).await["currentModeId"], "auto");
}
