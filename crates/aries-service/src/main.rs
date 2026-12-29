mod account;
mod agent_env;
mod agent_usage;
mod artifacts;
mod borrow;
mod claude_usage;
mod computer;
mod config;
mod env;
mod experiments;
mod files;
#[cfg(test)]
mod formal_verify;
mod git;
mod habits;
mod history;
mod host;
mod import;
mod lens;
mod limits;
mod magpie;
mod mcp_servers;
mod memory;
mod models;
mod orchestration;
mod pack;
#[cfg(test)]
mod pbt_tests;
#[cfg(test)]
mod perf_bench;
mod pictures;
mod platform;
mod plugin;
mod policy;
mod projects;
mod provider;
mod push;
mod schedule;
mod shell;
mod skills;
mod skills_market;
mod skills_usage;
mod speech;
mod state;
mod terminal;
mod timeline;
mod todo;
mod transfer;
mod vars;
mod worktree_gc;

use futures_util::{SinkExt, StreamExt};
use host::{Host, Shared, envelope};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    env::{self as environment},
    fs, io,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    rc::Rc,
    time::Duration,
};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::{broadcast, mpsc},
    time::{MissedTickBehavior, interval, timeout},
};
use tokio_tungstenite::{WebSocketStream, accept_async, tungstenite::Message};

type Error = Box<dyn std::error::Error>;

#[cfg(unix)]
struct UnixSocketGuard(Option<PathBuf>);

#[cfg(unix)]
impl UnixSocketGuard {
    fn cleanup(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(unix)]
impl Drop for UnixSocketGuard {
    fn drop(&mut self) {
        self.cleanup();
    }
}

#[cfg(unix)]
fn bind_unix_socket(home: &Path) -> Option<(UnixListener, UnixSocketGuard, PathBuf)> {
    use std::os::unix::fs::PermissionsExt;
    let path = home.join("aries.sock");
    let _ = fs::remove_file(&path);
    match UnixListener::bind(&path) {
        Ok(listener) => {
            if let Err(error) = fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
                eprintln!("Could not set permissions on {}: {error}", path.display());
            }
            Some((listener, UnixSocketGuard(Some(path.clone())), path))
        }
        Err(error) => {
            eprintln!(
                "Unix socket {} unavailable ({error}); using loopback TCP only",
                path.display()
            );
            None
        }
    }
}

#[cfg(unix)]
async fn accept_unix(listener: &Option<UnixListener>) -> io::Result<UnixStream> {
    match listener {
        Some(listener) => listener.accept().await.map(|(stream, _)| stream),
        None => std::future::pending().await,
    }
}

/// The system asks the service to end (shutdown, logout, `kill`).
#[cfg(unix)]
async fn terminated(signal: &mut Option<tokio::signal::unix::Signal>) {
    match signal {
        Some(signal) => {
            signal.recv().await;
        }
        None => std::future::pending().await,
    }
}

#[cfg(not(unix))]
async fn terminated(_signal: &mut Option<()>) {
    std::future::pending().await
}

#[cfg(not(unix))]
async fn accept_unix(_listener: &Option<()>) -> io::Result<tokio::net::TcpStream> {
    std::future::pending().await
}

enum SessionAuth {
    /// Host-authenticated interactive desktop UI connection.
    InteractiveUi { session_id: String },
    /// Host-authenticated non-interactive local client (CLI, bridge, diagnostics).
    LocalClient { session_id: String },
    /// Scoped agent session authenticated solely by an active agent's `ARIES_TODO_TOKEN`.
    /// Never requires `local-credential` and is restricted to `todo/agent/*` RPCs only.
    TodoAgent { agent_token: String },
}

struct SessionConfirmGuard(Option<String>);

impl Drop for SessionConfirmGuard {
    fn drop(&mut self) {
        if let Some(session_id) = self.0.take() {
            todo::clear_session_confirms(&session_id);
        }
    }
}

struct WatchedAgentsGuard {
    shared: Shared,
    ids: Option<Vec<String>>,
}

impl WatchedAgentsGuard {
    fn new(shared: Shared) -> Self {
        Self { shared, ids: None }
    }

    fn set(&mut self, next: Vec<String>) {
        if let Some(prev) = self.ids.take() {
            self.shared.borrow_mut().unwatch_agents(&prev);
        }
        self.shared.borrow_mut().watch_agents(&next);
        self.ids = Some(next);
    }

    fn matches(&self, agent_id: Option<&str>) -> bool {
        self.ids
            .as_ref()
            .is_none_or(|watched| watched.iter().any(|id| agent_id == Some(id.as_str())))
    }
}

impl Drop for WatchedAgentsGuard {
    fn drop(&mut self) {
        if let Some(prev) = self.ids.take() {
            self.shared.borrow_mut().unwatch_agents(&prev);
        }
    }
}

struct WatchedDiffGuard {
    shared: Shared,
    cwd: Option<String>,
    rx: Option<broadcast::Receiver<tokio_tungstenite::tungstenite::Utf8Bytes>>,
}

impl WatchedDiffGuard {
    fn new(shared: Shared) -> Self {
        Self {
            shared,
            cwd: None,
            rx: None,
        }
    }

    fn watch(&mut self, cwd: String, initial_digest: Option<Vec<u8>>) {
        if self.cwd.as_deref() == Some(cwd.as_str()) {
            return;
        }
        self.clear();
        let rx = host::watch_diff(&self.shared, &cwd, initial_digest);
        self.cwd = Some(cwd);
        self.rx = Some(rx);
    }

    fn clear(&mut self) {
        self.rx = None;
        if let Some(cwd) = self.cwd.take() {
            host::unwatch_diff(&self.shared, &cwd);
        }
    }
}

impl Drop for WatchedDiffGuard {
    fn drop(&mut self) {
        self.clear();
    }
}

const MAX_CONSECUTIVE_OUT_FRAMES: usize = 4;

async fn next_writer_message(
    out_rx: &mut mpsc::Receiver<Message>,
    dl_rx: &mut mpsc::Receiver<Message>,
    dl_open: &mut bool,
    out_streak: &mut usize,
) -> Option<Message> {
    loop {
        if *dl_open && *out_streak >= MAX_CONSECUTIVE_OUT_FRAMES {
            match dl_rx.try_recv() {
                Ok(msg) => {
                    *out_streak = 0;
                    return Some(msg);
                }
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    *dl_open = false;
                }
                Err(mpsc::error::TryRecvError::Empty) => {
                    *out_streak = 0;
                }
            }
        }
        tokio::select! {
            m = out_rx.recv() => match m {
                Some(msg) => {
                    *out_streak += 1;
                    return Some(msg);
                }
                None => return None,
            },
            m = dl_rx.recv(), if *dl_open => match m {
                Some(msg) => {
                    *out_streak = 0;
                    return Some(msg);
                }
                None => {
                    *dl_open = false;
                }
            },
        }
    }
}

async fn session<S: AsyncRead + AsyncWrite + Unpin + 'static>(
    stream: S,
    shared: Shared,
    token: Rc<String>,
) -> Result<(), Error> {
    let mut socket = timeout(Duration::from_secs(8), accept_async(stream)).await??;
    let first = timeout(Duration::from_secs(8), socket.next())
        .await?
        .ok_or("Missing hello")??;
    let hello: Value = serde_json::from_str(first.to_text()?)?;
    let session_auth = if hello["type"] == "hello" && hello["protocolVersion"] == 1 {
        match (
            hello.pointer("/auth/kind").and_then(Value::as_str),
            hello.pointer("/auth/token").and_then(Value::as_str),
        ) {
            (Some("localCredential"), Some(supplied)) if supplied == token.as_str() => {
                let session_id = state::id();
                if hello["capabilities"]["todo_interactive"] == true {
                    Some(SessionAuth::InteractiveUi { session_id })
                } else {
                    Some(SessionAuth::LocalClient { session_id })
                }
            }
            (Some("todoAgent"), Some(agent_token))
                if todo::is_valid_agent_token(&shared, agent_token) =>
            {
                Some(SessionAuth::TodoAgent {
                    agent_token: agent_token.to_owned(),
                })
            }
            _ => None,
        }
    } else {
        None
    };
    let Some(session_auth) = session_auth else {
        socket
            .send(Message::text(
                json!({"type":"hello.rejected","reason":"Invalid hello or credential"}).to_string(),
            ))
            .await?;
        return Ok(());
    };
    let is_todo_agent = matches!(session_auth, SessionAuth::TodoAgent { .. });
    let _confirm_guard = SessionConfirmGuard(match &session_auth {
        SessionAuth::InteractiveUi { session_id } | SessionAuth::LocalClient { session_id } => {
            Some(session_id.clone())
        }
        SessionAuth::TodoAgent { .. } => None,
    });
    let compaction_status = hello["capabilities"]["compaction_status"] == true;
    let mut events = (!is_todo_agent).then(|| shared.borrow().events.subscribe());
    let mut terminal_output: Option<broadcast::Receiver<(String, u64, std::sync::Arc<[u8]>)>> =
        None;
    let mut slots = HashMap::<String, (u8, u64)>::new();
    let mut uploads = HashMap::new();
    let who = borrow::Connection::new(hello["lent"].as_str().map(str::to_owned));
    let mut watched_agents = WatchedAgentsGuard::new(shared.clone());
    let mut watched_diff = WatchedDiffGuard::new(shared.clone());
    let (done, mut finished) = mpsc::unbounded_channel();
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(256);
    let (dl_tx, mut dl_rx) = mpsc::channel::<Message>(4);
    let download_sem = std::sync::Arc::new(tokio::sync::Semaphore::new(
        transfer::MAX_CONCURRENT_DOWNLOADS,
    ));
    let writer_task = tokio::task::spawn_local(async move {
        let mut dl_open = true;
        let mut out_streak = 0usize;
        while let Some(msg) =
            next_writer_message(&mut out_rx, &mut dl_rx, &mut dl_open, &mut out_streak).await
        {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
        let _ = ws_sink.close().await;
    });
    let info = envelope(
        "status",
        json!({"status":"server_info","version":env!("CARGO_PKG_VERSION"),
        "hostname":environment::var("HOSTNAME").unwrap_or_else(|_|"Aries".into()),
        "lent":who.lent().is_some()}),
    );
    if out_tx.send(Message::text(info.to_string())).await.is_err() {
        drop(out_tx);
        drop(dl_tx);
        let _ = writer_task.await;
        return Ok(());
    }
    loop {
        let mut reply = tokio::select! {
            event = async { events.as_mut().unwrap().recv().await }, if events.is_some() => match event {
                Ok(event) => {
                    if event.is_timeline && !watched_agents.matches(event.agent_id.as_deref()) {
                        continue;
                    }
                    match lens::event(&shared, &who, &event) {
                        Some(lens::EventDelivery::Ready(text))
                            if compaction_status || !event.has_non_completed_compaction =>
                        {
                            if out_tx.send(Message::Text(text)).await.is_err() {
                                break;
                            }
                            continue;
                        }
                        Some(lens::EventDelivery::Ready(text)) => {
                            let Ok(parsed) = serde_json::from_str::<Value>(text.as_str()) else {
                                continue;
                            };
                            parsed
                        }
                        Some(lens::EventDelivery::Mutate(value)) => value,
                        None => continue,
                    }
                }
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    eprintln!("A client fell {missed} events behind; its connection is closed");
                    break;
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            diff_msg = async { watched_diff.rx.as_mut().unwrap().recv().await }, if watched_diff.rx.is_some() => match diff_msg {
                Ok(frame) => {
                    if out_tx.send(Message::Text(frame)).await.is_err() {
                        break;
                    }
                    continue;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    watched_diff.clear();
                    continue;
                }
            },
            Some(done) = finished.recv() => match done {
                Done::Reply(reply) => reply,
                Done::Diff {
                    cwd,
                    subscribed,
                    digest,
                    reply,
                } => {
                    if subscribed {
                        watched_diff.watch(cwd, digest);
                    }
                    reply
                }
            },
            output = async { terminal_output.as_mut().unwrap().recv().await }, if terminal_output.is_some() => {
                match output {
                    Ok((id, end, bytes)) => {
                        if let Some((slot, previous)) = slots.get_mut(&id) && end > *previous {
                            let mut frame = vec![1,*slot];
                            frame.extend_from_slice(&bytes[bytes.len().saturating_sub((end-*previous) as usize)..]);
                            *previous = end;
                            if out_tx.send(Message::binary(frame)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        for (id, (slot, previous)) in &mut slots {
                            let Ok((end, bytes)) = shared.borrow().terminals.replay(id) else { continue };
                            let mut frame = vec![5,*slot];
                            frame.extend_from_slice(&bytes);
                            *previous = end;
                            if out_tx.send(Message::binary(frame)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
                continue;
            }
            frame = ws_stream.next() => {
                let Some(frame) = frame else { break };
                let data = match frame? {
                    Message::Text(data) => data,
                    Message::Close(_) => break,
                    Message::Ping(bytes) => {
                        if out_tx.send(Message::Pong(bytes)).await.is_err() {
                            break;
                        }
                        continue;
                    }
                    Message::Binary(bytes) => {
                        if is_todo_agent || who.lent().is_some() {
                            continue;
                        }
                        match transfer::Upload::receive(&mut uploads,&bytes) {
                            Ok(Some(reply)) => {
                                if out_tx.send(Message::text(reply.to_string())).await.is_err() {
                                    break;
                                }
                            }
                            Ok(None) => {}
                            Err(error) => eprintln!("An upload frame was refused: {error}"),
                        }
                        continue;
                    }
                    _ => continue,
                };
                let Ok(command) = serde_json::from_str::<Value>(&data) else { continue };
                match command["type"].as_str() {
                    Some("ping") => json!({"type":"pong"}),
                    Some("session") => {
                        let request = &command["message"];
                        let kind = request["type"].as_str().unwrap_or_default();
                        if let SessionAuth::TodoAgent { ref agent_token } = session_auth {
                            if matches!(
                                kind,
                                "todo/agent/propose" | "todo/agent/list" | "todo/agent/resolve"
                            ) {
                                let (shared, request, done, todo_session) = (
                                    shared.clone(),
                                    request.clone(),
                                    done.clone(),
                                    todo::TodoSession::agent(agent_token.clone()),
                                );
                                tokio::task::spawn_local(async move {
                                    let reply = todo::handle(&shared, &request, &todo_session)
                                        .await
                                        .unwrap_or_else(|error| {
                                            envelope(
                                                "rpc_error",
                                                json!({"requestId": request["requestId"], "error": error}),
                                            )
                                        });
                                    let _ = done.send(Done::Reply(reply));
                                });
                            } else {
                                let reply = envelope(
                                    "rpc_error",
                                    json!({
                                        "requestId": request["requestId"],
                                        "error": "Todo agent connections are restricted to todo/agent/* RPCs",
                                    }),
                                );
                                let _ = done.send(Done::Reply(reply));
                            }
                            continue;
                        }
                        let admitted;
                        let (request, kind) = if who.lent().is_some() {
                            match lens::admit(&shared, &who, request) {
                                Ok(request) => admitted = request,
                                Err(error) => {
                                    let reply = json!({"requestId":request["requestId"],"error":error});
                                    let _ = done.send(Done::Reply(envelope("rpc_error", reply)));
                                    continue;
                                }
                            }
                            (&admitted, admitted["type"].as_str().unwrap_or_default())
                        } else {
                            (request, kind)
                        };
                        let result = match kind {
                            "agent.timeline.set_subscription.request" => {
                                let ids: Vec<String> = request["agentIds"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
                                watched_agents.set(ids);
                                Ok(envelope("agent.timeline.set_subscription.response",json!({"requestId":request["requestId"]})))
                            }
                            "unsubscribe_checkout_diff_request" => {
                                watched_diff.clear();
                                Ok(envelope("unsubscribe_checkout_diff_response",json!({"requestId":request["requestId"]})))
                            }
                            "file.upload.request" => {
                                let home = shared.borrow().home.clone();
                                match transfer::Upload::begin(&home,request,&mut uploads) {
                                    Ok(()) => continue,
                                    Err(error) => Err(error.to_string()),
                                }
                            }
                            kind if kind.starts_with("schedule/") => schedule::handle(&shared,request),
                            // A conversation's call to a folder of another computer: answered
                            // from there, given up when the agent that asked is gone.
                            "borrow/agent/call" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = tokio::select! {
                                        reply = borrow::call(&shared, &request) => reply,
                                        () = done.closed() => return,
                                    };
                                    let reply = reply.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            kind if kind.starts_with("borrow/") => {
                                let (home, done) = (shared.borrow().home.clone(), done.clone());
                                match borrow::handle(&home, request, &who, move |event| done.send(Done::Reply(event)).is_ok()) {
                                    Some(result) => result,
                                    None => continue,
                                }
                            }
                            // Computer use (`computer`): its switch, and its driver downloaded.
                            kind if kind.starts_with("computer/") => {
                                let home = shared.borrow().home.clone();
                                computer::handle(&home,request)
                            }
                            // A dictation's audio as it is recorded: taken in the order it comes.
                            "speech/start" | "speech/audio" | "speech/abort" => {
                                let (home, done) = (shared.borrow().home.clone(), done.clone());
                                match speech::live(&home, request, move |event| { let _ = done.send(Done::Reply(event)); }) {
                                    Some(result) => result,
                                    None => continue,
                                }
                            }
                            // A model downloaded, a dictation's last words: answered when done.
                            kind if kind.starts_with("speech/") => {
                                let (home, request, done) = (shared.borrow().home.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = speech::handle(home, &request).await.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            // The variables every agent gets: a check may wait on a 1Password unlock.
                            kind if kind.starts_with("env/") => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let home = shared.borrow().home.clone();
                                    let reply = match vars::handle(home, &request).await {
                                        Ok(reply) => {
                                            if matches!(request["type"].as_str(), Some("env/set" | "env/import" | "env/agents/import" | "env/remove" | "env/settings" | "env/op/service-account")) {
                                                shared.borrow_mut().restart_idle_sessions();
                                            }
                                            reply
                                        }
                                        Err(error) => envelope("rpc_error", json!({"requestId":request["requestId"],"error":error})),
                                    };
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            kind if kind.starts_with("skills/") => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let home = shared.borrow().home.clone();
                                    let reply = match skills::handle(&home, &request).await {
                                        Ok(reply) => {
                                            // Most agents read their skills when they start.
                                            if matches!(request["type"].as_str(), Some("skills/share" | "skills/remove" | "skills/create" | "skills/install" | "skills/add" | "skills/agents" | "skills/keep")) {
                                                shared.borrow_mut().restart_idle_sessions();
                                            }
                                            reply
                                        }
                                        Err(error) => envelope("rpc_error", json!({"requestId":request["requestId"],"error":error})),
                                    };
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            // What every agent remembers (`memory`): the
                            // settings' list and changes, and the agents'
                            // own tools, by their token.
                            kind if kind.starts_with("memory/") => {
                                let reply = memory::handle(&shared, request).unwrap_or_else(|error| {
                                    envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                });
                                let _ = done.send(Done::Reply(reply));
                                continue;
                            }
                            // AI-learned recurring workflow habits and live suggestions.
                            kind if kind.starts_with("habits/") => {
                                let reply = habits::handle(&shared, request).unwrap_or_else(|error| {
                                    envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                });
                                let _ = done.send(Done::Reply(reply));
                                continue;
                            }
                            // Follow-ups (`todo`): AI-agent-native deferred loops,
                            // pre-checks, and user-confirmed reminders.
                            kind if kind.starts_with("todo/") => {
                                let todo_session = match &session_auth {
                                    SessionAuth::InteractiveUi { session_id } => {
                                        todo::TodoSession::client(session_id.clone(), true)
                                    }
                                    SessionAuth::LocalClient { session_id } => {
                                        todo::TodoSession::client(session_id.clone(), false)
                                    }
                                    SessionAuth::TodoAgent { agent_token } => {
                                        todo::TodoSession::agent(agent_token.clone())
                                    }
                                };
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = todo::handle(&shared, &request, &todo_session).await.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            // The MCP servers in the agents' own files.
                            kind if kind.starts_with("mcp/") => {
                                let home = shared.borrow().home.clone();
                                let reply = match mcp_servers::handle(&home, request) {
                                    Ok(reply) => {
                                        // Agents read their servers when they start.
                                        if kind != "mcp/list" {
                                            shared.borrow_mut().restart_idle_sessions();
                                        }
                                        reply
                                    }
                                    Err(error) => envelope("rpc_error", json!({"requestId":request["requestId"],"error":error})),
                                };
                                let _ = done.send(Done::Reply(reply));
                                continue;
                            }
                            // A plugin comes from wherever git reaches.
                            kind if kind.starts_with("plugin/") => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = plugin::handle(&shared, &request).await.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            // A reply script may take as long as the
                            // service it writes to.
                            "automation/act" | "automation/trigger" | "automation/try" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = schedule::asked(&shared, &request).await.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            "read_project_config_request" | "write_project_config_request" => {
                                let mut payload = projects::settings(&shared,request).unwrap_or_else(|error|json!({"ok":false,"error":{"message":error},"repoRoot":request["repoRoot"]}));
                                payload["requestId"] = request["requestId"].clone();
                                Ok(envelope(&kind.replace("request","response"),payload))
                            }
                            "file_explorer_request" if request["acceptBinary"] == true => {
                                let cwd = request["cwd"].as_str().unwrap_or_default().to_owned();
                                let known = shared.borrow().state.workspaces.values().any(|workspace|workspace["workspaceDirectory"] == cwd.as_str());
                                if known || host::artifact_read(&mut shared.borrow_mut(),&cwd,request) {
                                    let (dl_tx, download_sem, request, done) = (dl_tx.clone(), download_sem.clone(), request.clone(), done.clone());
                                    tokio::task::spawn_local(async move {
                                        if let Err(error) = transfer::download(dl_tx, download_sem, cwd, request.clone()).await {
                                            let _ = done.send(Done::Reply(envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))));
                                        }
                                    });
                                    continue;
                                } else {Err("Unknown workspace directory".into())}
                            }
                            "agent.artifacts.request" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = match host::artifacts_request_async(&shared, &request).await {
                                        Ok(mut payload) => {
                                            payload["requestId"] = request["requestId"].clone();
                                            envelope("agent.artifacts.response", payload)
                                        }
                                        Err(error) => envelope("rpc_error", json!({"requestId":request["requestId"],"error":error})),
                                    };
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            kind if kind == "file_explorer_request" || kind.starts_with("fs.") => {
                                let cwd = request["cwd"].as_str().unwrap_or_default().to_owned();
                                if cwd.is_empty() {
                                    Err("Missing cwd".into())
                                } else {
                                    let known = {
                                        let host = shared.borrow();
                                        host.state
                                            .workspaces
                                            .values()
                                            .any(|workspace| workspace["workspaceDirectory"] == cwd.as_str())
                                            || host
                                                .state
                                                .projects
                                                .values()
                                                .any(|project| project["projectRootPath"] == cwd.as_str())
                                    };
                                    let allowed = known
                                        || host::artifact_read(&mut shared.borrow_mut(), &cwd, request);
                                    let list_dirs_only = !allowed
                                        && kind == "file_explorer_request"
                                        && request["mode"] == "list"
                                        && request["path"].as_str().is_none_or(|path| path == ".")
                                        && Path::new(&cwd).is_absolute();
                                    if allowed || list_dirs_only {
                                        let (kind_owned, request, done) =
                                            (kind.to_owned(), request.clone(), done.clone());
                                        tokio::task::spawn_local(async move {
                                            let cwd_clone = cwd.clone();
                                            let req_clone = request.clone();
                                            let executed = tokio::task::spawn_blocking(move || {
                                                files::execute(Path::new(&cwd_clone), &req_clone)
                                            })
                                            .await
                                            .map_err(|e| e.to_string())
                                            .and_then(|res| res.map_err(|e| e.to_string()));
                                            let reply = if list_dirs_only {
                                                match executed {
                                                    Ok(mut listed) => {
                                                        if let Some(entries) = listed
                                                            .pointer_mut("/directory/entries")
                                                            .and_then(Value::as_array_mut)
                                                        {
                                                            entries.retain(|entry| entry["kind"] == "directory");
                                                        }
                                                        listed["requestId"] = request["requestId"].clone();
                                                        envelope(&kind_owned.replace("request", "response"), listed)
                                                    }
                                                    Err(error) => envelope(
                                                        "rpc_error",
                                                        json!({"requestId": request["requestId"], "error": error}),
                                                    ),
                                                }
                                            } else {
                                                let mut payload = executed.unwrap_or_else(|error| {
                                                    json!({
                                                        "cwd": cwd,
                                                        "path": request["path"],
                                                        "mode": request["mode"],
                                                        "error": error,
                                                        "result": {"status": "error", "error": error}
                                                    })
                                                });
                                                payload["requestId"] = request["requestId"].clone();
                                                envelope(&kind_owned.replace("request", "response"), payload)
                                            };
                                            let _ = done.send(Done::Reply(reply));
                                        });
                                        continue;
                                    } else {
                                        Err("Unknown workspace directory".into())
                                    }
                                }
                            }
                            // What may take as long as a network does (an
                            // account query, a push, a hook) is answered
                            // when it is done, off this loop: the client
                            // goes on being heard and told meanwhile.
                            "provider.usage.list.request" | "provider.credits.list.request" | "provider.credits.use.request" => {
                                let (kind, request, done) = (kind.to_owned(), request.clone(), done.clone());
                                let home = shared.borrow().home.clone();
                                tokio::task::spawn_local(async move {
                                    let reply = match account::handle(&request, &home).await {
                                        Ok(mut payload) => {
                                            payload["requestId"] = request["requestId"].clone();
                                            envelope(&kind.replace("request","response"),payload)
                                        }
                                        Err(error) => envelope("rpc_error",json!({"requestId":request["requestId"],"error":error})),
                                    };
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            "subscribe_terminal_request" => {
                                let id = request["terminalId"].as_str().unwrap_or_default();
                                slots.remove(id);
                                let replay = shared.borrow().terminals.replay(id);
                                if let (Ok((end, bytes)),Some(slot)) = (replay,(0..=255).find(|slot|!slots.values().any(|(used,_)|used==slot))) {
                                    if terminal_output.is_none() {
                                        terminal_output = Some(shared.borrow().terminals.output.subscribe());
                                    }
                                    slots.insert(id.to_owned(),(slot,end));
                                    let reply = envelope("subscribe_terminal_response",json!({"requestId":request["requestId"],"terminalId":id,"slot":slot}));
                                    if out_tx.send(Message::text(reply.to_string())).await.is_err() {
                                        break;
                                    }
                                    let mut frame = vec![5,slot];
                                    frame.extend_from_slice(&bytes);
                                    if out_tx.send(Message::binary(frame)).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }
                                Err("Cannot attach terminal".into())
                            }
                            "unsubscribe_terminal_request" => {
                                slots.remove(request["terminalId"].as_str().unwrap_or_default());
                                if slots.is_empty() {
                                    terminal_output = None;
                                }
                                continue;
                            }
                            "subscribe_terminals_request" | "create_terminal_request" | "kill_terminal_request" | "terminal_input" => terminal::dispatch(&shared,request),
                            "provider_diagnostic_request" | "provider.install.request" | "provider.installs.request" | "provider.install.cancel.request" | "provider.models.freshen.request" | "refresh_providers_snapshot_request" | "fetch_recent_provider_sessions_request" | "workspace.recovery.restore.request" | "import.projects.request" | "import_agent_request" | "refresh_agent_request"
                            | "provider.login.start.request" | "provider.login.wait.request" | "provider.login.cancel.request"
                            | "provider.login.callback.request" | "provider.logout.request" | "delete_agents_request"
                            | "worktrees.storage.request" | "worktrees.cleanup.request" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = match host::slow(&shared, &request).await {
                                        Some(Ok(reply)) => reply,
                                        Some(Err(error)) => envelope("rpc_error", json!({"requestId":request["requestId"],"error":error})),
                                        None => return,
                                    };
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            "agent.handoff.prepare.request"
                            | "agent.handoff.request"
                            | "agent.worker.mention.request"
                            | "agent.worker.spawn.request"
                            | "agent.worker.read.request"
                            | "agent.worker.wait.request"
                            | "agent.worker.diff.request"
                            | "agent.worker.artifacts.request"
                            | "agent.worker.send.request"
                            | "agent.worker.apply.request"
                            | "agent.worker.cleanup.request"
                            | "agent.worker.reconcile.request"
                            | "agent.worker.cleanup_settled.request" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = match orchestration::handle_async(&shared, &request).await {
                                        Some(Ok(reply)) => reply,
                                        Some(Err(error)) => envelope("rpc_error", json!({"requestId":request["requestId"],"error":error})),
                                        None => return,
                                    };
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            "list_commands_request" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = host::commands(&shared, &request).await.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            // A workspace on a new worktree waits on
                            // its checkout.
                            "workspace.create.request" => {
                                let (shared, request, done) = (shared.clone(), request.clone(), done.clone());
                                tokio::task::spawn_local(async move {
                                    let reply = host::create(&shared, &request).await.unwrap_or_else(|error| {
                                        envelope("rpc_error", json!({"requestId":request["requestId"],"error":error}))
                                    });
                                    let _ = done.send(Done::Reply(reply));
                                });
                                continue;
                            }
                            kind if git::handles(kind) => {
                                let cwd = request["cwd"].as_str().unwrap_or_default().to_owned();
                                let known = {
                                    let host = shared.borrow();
                                    host.state
                                        .workspaces
                                        .values()
                                        .any(|workspace| workspace["workspaceDirectory"] == cwd.as_str())
                                        || host.state.agents.values().any(|agent| {
                                            agent["archivedAt"].is_null()
                                                && agent
                                                    .pointer("/lineage/worktreeDir")
                                                    .and_then(Value::as_str)
                                                    == Some(cwd.as_str())
                                        })
                                };
                                if known {
                                    let (shared_git, kind, mut request, done) = (shared.clone(), kind.to_owned(), request.clone(), done.clone());
                                    // A worktree's base is on record here, not in the request.
                                    if kind == "checkout_merge_request" && request["baseRef"].is_null() {
                                        request["baseRef"] = shared.borrow().state.workspaces.values()
                                            .find(|workspace| workspace["workspaceDirectory"] == cwd.as_str())
                                            .map(|workspace| workspace["gitRuntime"]["baseBranch"].clone())
                                            .unwrap_or(Value::Null);
                                    }
                                    tokio::task::spawn_local(async move {
                                        let pre_digest = if kind == "subscribe_checkout_diff_request" {
                                            git::diff_digest(&cwd).await.ok()
                                        } else {
                                            None
                                        };
                                        let result = git::execute(&kind,&cwd,&request).await;
                                        let auto_archived = if let Ok(ref res) = result
                                            && matches!(kind.as_str(), "checkout_merge_request" | "checkout_pr_merge_request")
                                        {
                                            let merged_sha = res["mergedHeadSha"].as_str();
                                            worktree_gc::after_workspace_merge(&shared_git, &cwd, merged_sha).await
                                        } else {
                                            None
                                        };
                                        let mut payload = result.clone().unwrap_or_else(|error|json!({"cwd":cwd,"error":{"message":error}}));
                                        if let Some(ws_id) = auto_archived {
                                            payload["autoArchivedWorkspaceId"] = json!(ws_id);
                                        }
                                        payload["requestId"] = request["requestId"].clone();
                                        let reply = envelope(&kind.replace("request","response"),payload);
                                        let _ = done.send(if kind == "subscribe_checkout_diff_request" {
                                            Done::Diff {
                                                cwd,
                                                subscribed: result.is_ok(),
                                                digest: if result.is_ok() { pre_digest } else { None },
                                                reply,
                                            }
                                        } else {
                                            Done::Reply(reply)
                                        });
                                    });
                                    continue;
                                } else {Err("Unknown workspace".into())}
                            }
                            _ => host::dispatch(&shared,request),
                        };
                        result.unwrap_or_else(|error| envelope("rpc_error",json!({"requestId":request["requestId"],"error":error})))
                    }
                    _ => continue,
                }
            }
        };
        lens::answer(&shared, &who, &mut reply);
        if !compaction_status {
            legacy_compactions(&mut reply);
        }
        if out_tx.send(Message::text(reply.to_string())).await.is_err() {
            break;
        }
    }
    drop(out_tx);
    drop(dl_tx);
    let _ = writer_task.await;
    Ok(())
}

fn legacy_compactions(frame: &mut Value) {
    fn adapt(item: &mut Value) {
        if item["type"] != "compaction" {
            return;
        }
        let message = match item["status"].as_str() {
            Some("completed") => return,
            Some("loading") => "Context compaction started",
            Some("failed") => "Context compaction failed",
            Some("canceled") => "Context compaction canceled",
            _ => "Context compaction unconfirmed",
        };
        *item = json!({"type":"notification","message":message});
    }

    let rows = match frame["message"]["type"].as_str() {
        Some("agent_stream") => {
            if let Some(item) = frame.pointer_mut("/message/payload/event/item") {
                adapt(item);
            }
            return;
        }
        Some("fetch_agent_timeline_response") => "entries",
        Some("agent.provider_subagents.timeline.get.response") => "rows",
        _ => return,
    };
    if let Some(entries) = frame["message"]["payload"][rows].as_array_mut() {
        for entry in entries {
            if let Some(item) = entry.get_mut("item") {
                adapt(item);
            }
        }
    }
}

enum Done {
    Reply(Value),
    Diff {
        cwd: String,
        subscribed: bool,
        digest: Option<Vec<u8>>,
        reply: Value,
    },
}

fn service_lock(home: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(home.join("service.lock"))
}

fn running(home: &Path) -> Result<bool, Error> {
    match service_lock(home)?.try_lock() {
        Ok(()) => Ok(false),
        Err(fs::TryLockError::WouldBlock) => Ok(true),
        Err(fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

async fn serve(home: PathBuf) -> Result<(), Error> {
    let lock = service_lock(&home)?;
    lock.try_lock()?;
    let cfg: Value = match fs::read(home.join("config.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Value::Null,
        Err(error) => return Err(error.into()),
    };
    let address: SocketAddr = environment::var("ARIES_SERVICE_LISTEN")
        .unwrap_or_else(|_| {
            cfg.pointer("/daemon/listen")
                .and_then(Value::as_str)
                .unwrap_or("127.0.0.1:0")
                .into()
        })
        .parse()?;
    if !address.ip().is_loopback() {
        return Err("The agent service requires a loopback address".into());
    }
    let listener = TcpListener::bind(address).await?;
    let address = listener.local_addr()?;
    #[cfg(unix)]
    let (unix_listener, mut unix_guard, unix_socket_path) = match bind_unix_socket(&home) {
        Some((listener, guard, path)) => (Some(listener), Some(guard), Some(path)),
        None => (None, None, None),
    };
    #[cfg(not(unix))]
    let unix_listener: Option<()> = None;
    // Before anything is read: what the old service kept for this home.
    import::adopt(&home);
    let mut kept = state::State::load(&home)?;
    // Automations kept before integrations and plugins were told apart.
    if schedule::adopt(&home, &mut kept.schedules) {
        kept.save(&home)?;
    }
    let host = Host::new(home.clone(), kept)?;
    todo::recover_orphaned_checks(&home);
    transfer::prune(&home);
    let token = Rc::new(state::id());
    state::write(&home, "local-credential", token.as_bytes())?;
    let mut pid_doc = json!({"listen":address.to_string(),"pid":std::process::id(),"version":env!("CARGO_PKG_VERSION")});
    #[cfg(unix)]
    if let Some(ref sock) = unix_socket_path {
        pid_doc["socket"] = json!(sock.display().to_string());
    }
    state::write(&home, "aries.pid", &serde_json::to_vec(&pid_doc)?)?;
    // `aries` for the agents of automations: this program, under the
    // name their prompts are told.
    #[cfg(unix)]
    {
        let bin = home.join("bin");
        let _ = fs::create_dir_all(&bin);
        let _ = fs::remove_file(bin.join("aries"));
        if let Err(error) = environment::current_exe()
            .and_then(|program| std::os::unix::fs::symlink(program, bin.join("aries")))
        {
            eprintln!("`aries` is not there for automations: {error}");
        }
    }
    // What the browser tools of earlier versions left here (Browser Use's
    // plugin and skill): the browser is one of the apps of computer use now.
    for left in ["browser-plugin", "skills/aries-browser"] {
        let _ = fs::remove_dir_all(home.join(left));
    }
    let host = Rc::new(RefCell::new(host));
    host::start_background_flusher(&host);
    push::start(&host);
    let mut pushes = interval(Duration::from_secs(1));
    let mut again = false;
    let mut poll = interval(Duration::from_millis(200));
    let mut schedules = interval(Duration::from_secs(1));
    // The workspaces' branches and uncommitted lines, counted when one is
    // new or a turn in it began or ended (`watch_checkouts`): this only
    // looks at what is marked.
    let mut checkouts = interval(Duration::from_secs(2));
    checkouts.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut models = interval(Duration::from_secs(10));
    models.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Recover any worker deliveries persisted across a restart and periodically
    // retry failed inbox flushes / keep warm waiting parent sessions alive.
    orchestration::reconcile_inboxes(&host);
    let mut inboxes = interval(Duration::from_secs(2));
    inboxes.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Periodic safe reclamation of archived workspace worktrees and settled worker dirs.
    worktree_gc::spawn_periodic_sweep(&host);
    let mut worktree_gc_tick = interval(Duration::from_secs(600));
    worktree_gc_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Periodic follow-up wakeups, pre-checks, and proposal expiry.
    #[cfg(unix)]
    let mut terminate =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    #[cfg(not(unix))]
    let mut terminate: Option<()> = None;
    let mut todos_tick = interval(Duration::from_secs(60));
    todos_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = schedules.tick() => schedule::due(&host),
            _ = todos_tick.tick() => todo::tick(&host),
            _ = checkouts.tick() => host::watch_checkouts(&host),
            _ = models.tick() => models::watch::poll(&host),
            _ = inboxes.tick() => orchestration::reconcile_inboxes(&host),
            _ = worktree_gc_tick.tick() => worktree_gc::spawn_periodic_sweep(&host),
            _ = pushes.tick() => {
                let host = &mut *host.borrow_mut();
                host.push.tick();
                host.push.live(&host.state);
            }
            // A connection that could not be taken (too many files
            // open, one gone before it was taken) is that connection's
            // loss, not the service's.
            result = listener.accept() => match result {
                Ok((stream, _)) => {
                    let (host, token) = (host.clone(), token.clone());
                    tokio::task::spawn_local(async move {
                        if let Err(error) = session(stream, host, token).await {
                            eprintln!("A connection ended: {error}");
                        }
                    });
                }
                Err(error) => {
                    eprintln!("A connection was not taken: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            result = accept_unix(&unix_listener) => match result {
                Ok(stream) => {
                    let (host, token) = (host.clone(), token.clone());
                    tokio::task::spawn_local(async move {
                        if let Err(error) = session(stream, host, token).await {
                            eprintln!("A unix connection ended: {error}");
                        }
                    });
                }
                Err(error) => {
                    eprintln!("A unix connection was not taken: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            _ = terminated(&mut terminate) => break,
            _ = poll.tick() => {
                if fs::read_to_string(home.join("stop")).ok().as_deref() == Some(token.as_str()) {
                    break;
                }
                // Asked to start again: once the answer to that has gone.
                if host.borrow().restart {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    again = true;
                    break;
                }
            }
        }
    }
    #[cfg(unix)]
    {
        drop(unix_listener);
        if let Some(mut guard) = unix_guard.take() {
            guard.cleanup();
        }
    }
    if !again && host.borrow_mut().push.end_lives() {
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
    host::flush_all_on_shutdown(&host).await;
    fs::remove_file(home.join("aries.pid"))?;
    fs::remove_file(home.join("local-credential"))?;
    let _ = fs::remove_file(home.join("stop"));
    if again {
        // The next one takes the lock this one lets go of, and says so
        // in the same log.
        drop(host);
        drop(lock);
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(home.join("service.log"))?;
        platform::in_background(&mut Command::new(environment::current_exe()?))
            .args(["daemon", "run", "--home"])
            .arg(&home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()?;
    }
    Ok(())
}

pub(crate) async fn request_service(home: &Path, message: Value) -> Result<Value, Error> {
    request(home, message).await
}

/// One scoped request from an agent (`aries mcp-todo` / `aries todo`) using
/// solely `ARIES_TODO_TOKEN` (`auth.kind = "todoAgent"`). Never reads
/// `<home>/local-credential`.
pub(crate) async fn request_service_with_todo_token(
    home: &Path,
    todo_token: &str,
    message: Value,
) -> Result<Value, Error> {
    if todo_token.trim().is_empty() {
        return Err("Missing ARIES_TODO_TOKEN".into());
    }
    request_with_auth(
        home,
        json!({"kind": "todoAgent", "token": todo_token}),
        message,
    )
    .await
}

fn exchange_wait_for(kind: Option<&str>) -> Duration {
    match kind {
        Some("agent.worker.spawn.request") => Duration::from_secs(180),
        Some("agent.worker.wait.request") => Duration::from_secs(320),
        Some("plugin/use") => Duration::from_secs(65),
        Some("borrow/agent/call") => borrow::LIMIT + Duration::from_secs(5),
        _ => Duration::from_secs(40),
    }
}

async fn exchange_with_auth<S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: WebSocketStream<S>,
    auth: Value,
    mut message: Value,
) -> Result<Value, Error> {
    let hello = json!({"type":"hello","protocolVersion":1,"auth":auth});
    socket.send(Message::text(hello.to_string())).await?;
    let id = state::id();
    message["requestId"] = json!(id);
    socket
        .send(Message::text(
            json!({"type":"session","message":message}).to_string(),
        ))
        .await?;
    let wait = exchange_wait_for(message["type"].as_str());
    let answer = timeout(wait, async {
        while let Some(frame) = socket.next().await {
            let Ok(text) = frame?.into_text() else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if frame["type"] == "hello.rejected" {
                return Err("The service refused this client".into());
            }
            if frame.pointer("/message/payload/requestId") == Some(&json!(id)) {
                return Ok(frame["message"].clone());
            }
        }
        Err::<Value, Error>("The service closed the connection".into())
    })
    .await??;
    let _ = socket.close(None).await;
    if answer["type"] == "rpc_error" {
        return Err(answer["payload"]["error"]
            .as_str()
            .unwrap_or("The service refused")
            .into());
    }
    Ok(answer["payload"].clone())
}

/// One request of the service running in `home`, as a client of it,
/// and its answer. Prefers `<home>/aries.sock` on Unix (sandbox-safe,
/// zero loopback TCP needed) and falls back to `ws://<listen>/ws`.
async fn request_with_auth(home: &Path, auth: Value, message: Value) -> Result<Value, Error> {
    #[cfg(unix)]
    {
        let sock_path = home.join("aries.sock");
        if sock_path.exists()
            && let Ok(Ok(stream)) =
                timeout(Duration::from_secs(4), UnixStream::connect(&sock_path)).await
            && let Ok(Ok((socket, _))) = timeout(
                Duration::from_secs(8),
                tokio_tungstenite::client_async("ws://localhost/ws", stream),
            )
            .await
        {
            return exchange_with_auth(socket, auth, message).await;
        }
    }
    let pid: Value = serde_json::from_slice(
        &fs::read(home.join("aries.pid")).map_err(|_| "The Aries service is not running")?,
    )?;
    let url = format!(
        "ws://{}/ws",
        pid["listen"].as_str().ok_or("No service address")?
    );
    let (socket, _) = timeout(
        Duration::from_secs(8),
        tokio_tungstenite::connect_async(url),
    )
    .await??;
    exchange_with_auth(socket, auth, message).await
}

async fn request(home: &Path, message: Value) -> Result<Value, Error> {
    let token = fs::read_to_string(home.join("local-credential"))
        .map_err(|_| "The Aries service is not running")?;
    request_with_auth(
        home,
        json!({"kind": "localCredential", "token": token}),
        message,
    )
    .await
}

/// What a file handed on holds, a line each: its packages (and whether
/// each is in it), the settings it fills in by name, and its automation.
fn said_of_a_file(about: &Value) {
    for package in about["packages"].as_array().into_iter().flatten() {
        println!(
            "{}\t{}\t{}\t{}",
            package["id"].as_str().unwrap_or_default(),
            package["kind"].as_str().unwrap_or_default(),
            package["name"].as_str().unwrap_or_default(),
            if package["included"] == true {
                "in the file"
            } else {
                "named only"
            }
        );
    }
    for setting in about["settings"].as_array().into_iter().flatten() {
        println!(
            "setting\t{}.{}{}",
            setting["package"].as_str().unwrap_or_default(),
            setting["name"].as_str().unwrap_or_default(),
            if setting["secret"] == true {
                " (secret)"
            } else {
                ""
            }
        );
    }
    if let Some(name) = about["automation"]["name"].as_str() {
        println!("automation\t{name}");
    }
}

/// `aries plugin list|add|update|remove`, for integrations and plugins
/// alike: each is named by its id, whichever it is (`aries integration`
/// is the same command).
async fn plugins(home: &Path, args: &[String]) -> Result<(), Error> {
    let words: Vec<&str> = {
        let mut words = Vec::new();
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            if arg == "--home" {
                rest.next();
            } else {
                words.push(arg.as_str());
            }
        }
        words
    };
    // Its one-time setup (a sign-in), run here where there is someone
    // to answer it: the plugin's own command, with what follows the id.
    if let ["setup", id, rest @ ..] = words.as_slice() {
        let found = plugin::find(home, id).ok_or("Unknown plugin")?;
        let setup = found["setup"]
            .as_str()
            .ok_or("There is nothing to set up here")?;
        let data = plugin::data(home, id);
        fs::create_dir_all(&data)?;
        let status = platform::sh_std(&format!("{setup} \"$@\""))
            .arg("aries-plugin")
            .args(rest)
            .current_dir(found["dir"].as_str().unwrap_or_default())
            .envs(plugin::environment(home, &found))
            .status()?;
        return if status.success() {
            Ok(())
        } else {
            Err(format!("Setup ended with {status}").into())
        };
    }
    // One as a file to hand on: the package, what it counts on and the
    // settings of each, written where asked (its id's name, here, unless
    // a file is named).
    if let ["pack", id, rest @ ..] = words.as_slice() {
        let settings = if rest.contains(&"--no-settings") {
            "none"
        } else if rest.contains(&"--no-secrets") {
            "plain"
        } else {
            "all"
        };
        let answer = request(
            home,
            json!({"type":"plugin/pack","pluginId":id,"settings":settings}),
        )
        .await?;
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(answer["archive"].as_str().unwrap_or_default())?;
        let file = rest
            .iter()
            .find(|word| !word.starts_with("--"))
            .map(|file| (*file).to_owned())
            .unwrap_or_else(|| {
                answer["fileName"]
                    .as_str()
                    .unwrap_or("plugin.aries")
                    .to_owned()
            });
        fs::write(&file, bytes)?;
        println!("Saved {file}");
        said_of_a_file(&answer["about"]);
        return Ok(());
    }
    // And such a file taken in: said first, then installed. Asking for
    // it here is the saying so that a client waits for.
    if let ["add", file] = words.as_slice()
        && file.ends_with(".aries")
        && Path::new(file).is_file()
    {
        use base64::Engine;
        let read = request(
            home,
            json!({"type":"plugin/unpack","archive":base64::engine::general_purpose::STANDARD.encode(fs::read(file)?)}),
        )
        .await?;
        said_of_a_file(&read["about"]);
        let done = request(home, json!({"type":"plugin/install","token":read["token"]})).await?;
        println!(
            "Installed {}",
            read["about"]["name"].as_str().unwrap_or_default()
        );
        if let Some(name) = done["installed"]["automation"]["name"].as_str() {
            println!(
                "It came with the automation “{name}”: add the file in the app to have that opened, filled in"
            );
        }
        return Ok(());
    }
    let message = match words.as_slice() {
        ["list"] | [] => json!({"type":"plugin/list"}),
        ["add", source] => {
            // A folder is said in full: the service is somewhere else.
            let folder = Path::new(source);
            let source = match fs::canonicalize(folder) {
                Ok(path) if path.is_dir() => path.display().to_string(),
                _ => (*source).to_owned(),
            };
            json!({"type":"plugin/add","source":source})
        }
        ["update", id] => json!({"type":"plugin/update","pluginId":id}),
        ["export", id] => json!({"type":"plugin/export","pluginId":id}),
        ["import", config] => json!({"type":"plugin/import","config":config}),
        ["set", id, pairs @ ..] if !pairs.is_empty() => {
            let mut values = json!({});
            for pair in pairs {
                let (name, value) = pair.split_once('=').ok_or("Usage: aries plugin set ID NAME=VALUE...")?;
                values[name] = json!(value);
            }
            json!({"type":"plugin/set","pluginId":id,"values":values})
        }
        ["remove", id] => json!({"type":"plugin/remove","pluginId":id}),
        ["restore", id] => json!({"type":"plugin/restore","pluginId":id}),
        ["on", id] => json!({"type":"plugin/enable","pluginId":id,"enabled":true}),
        ["off", id] => json!({"type":"plugin/enable","pluginId":id,"enabled":false}),
        _ => return Err("Usage: aries plugin list | add GIT_URL_OR_FOLDER | setup ID [ARGS] | set ID NAME=VALUE... | export ID | import SETTINGS | pack ID [--no-secrets | --no-settings] [FILE] | add FILE.aries | on ID | off ID | update ID | remove ID | restore ID".into()),
    };
    let answer = request(home, message).await?;
    if let Some(config) = answer["config"].as_str() {
        println!("{config}");
        return Ok(());
    }
    if words.first() == Some(&"import") {
        println!("Set");
        return Ok(());
    }
    if let Some(plugin) = answer["plugin"].as_object() {
        if words.first() == Some(&"set") {
            println!("Set");
            return Ok(());
        }
        println!(
            "Installed {} ({})",
            plugin["name"].as_str().unwrap_or_default(),
            plugin["id"].as_str().unwrap_or_default()
        );
        // What is left for this computer to fill in.
        for param in plugin["params"].as_array().into_iter().flatten() {
            if param["filled"] != true {
                println!(
                    "Needs {}: aries plugin set {} {}=…",
                    param["label"].as_str().unwrap_or_default(),
                    plugin["id"].as_str().unwrap_or_default(),
                    param["name"].as_str().unwrap_or_default()
                );
            }
        }
        // A sign-in is an integration's: a plugin has none to ask for.
        if plugin.get("setup").is_some_and(Value::is_string) {
            println!(
                "Set it up once: aries plugin setup {}",
                plugin["id"].as_str().unwrap_or_default()
            );
        }
        return Ok(());
    }
    for plugin in answer["plugins"].as_array().into_iter().flatten() {
        let note = plugin["error"]
            .as_str()
            .or(plugin["description"].as_str())
            .unwrap_or_default();
        println!(
            "{}\t{}\t{}\t{note}",
            plugin["id"].as_str().unwrap_or_default(),
            plugin["kind"].as_str().unwrap_or("unreadable"),
            plugin["name"].as_str().unwrap_or_default()
        );
    }
    Ok(())
}

/// Reads prompt text from `--prompt-file`, positional args, or piped stdin.
fn read_cli_prompt(prompt_file: Option<&str>, words: &[&str]) -> Result<String, Error> {
    if let Some(file) = prompt_file {
        return Ok(fs::read_to_string(file)?);
    }
    if !words.is_empty() {
        return Ok(words.join(" "));
    }
    use std::io::{IsTerminal, Read};
    if !io::stdin().is_terminal() {
        let mut buf = String::new();
        io::stdin().read_to_string(&mut buf)?;
        if !buf.trim().is_empty() {
            return Ok(buf);
        }
    }
    Err("Prompt is required (pass inline words, --prompt-file FILE, or pipe via stdin)".into())
}

/// `aries delegate [--to TARGET | --route STRATEGY] [--prefer-quota] [--require CAP] [--fallback SPEC1,SPEC2] [--role worker|reviewer] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|attach|diff] [--attach FILE] [--notify|--no-notify] [--group ID] [--label NAME] [--prompt-file FILE] [PROMPT...]`
async fn cli_delegate(home: &Path, args: &[String]) -> Result<(), Error> {
    let mut to: Option<String> = None;
    let mut route_strategy: Option<String> = None;
    let mut prefer_quota = false;
    let mut require_caps: Vec<String> = Vec::new();
    let mut exclude_providers: Vec<String> = Vec::new();
    let mut fallbacks: Vec<String> = Vec::new();
    let mut role: Option<String> = None;
    let mut isolation: Option<String> = None;
    let mut group: Option<String> = None;
    let mut label: Option<String> = None;
    let mut effort: Option<String> = None;
    let mut timeout_secs: Option<u64> = None;
    let mut from_dirty: Option<bool> = None;
    let mut notify_parent = true;
    let mut context_mode: Option<String> = None;
    let mut attachments: Vec<Value> = Vec::new();
    let mut prompt_file: Option<String> = None;
    let mut parent: Option<String> = None;
    let mut as_json = false;
    let mut list_only = false;
    let mut words: Vec<&str> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage: aries delegate [--to <provider|provider:model> | --route different_provider|different_family|any] [--prefer-quota] [--require CAP]... [--exclude PROVIDER]... [--fallback SPEC1,SPEC2] [--role worker|reviewer] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|attach|diff] [--attach FILE|board:ITEM_ID]... [--notify|--no-notify] [--group ID] [--label NAME] [--effort LEVEL] [--timeout SECS] [--no-from-dirty] [--prompt-file FILE] [--json] [PROMPT...]\n\
                     Without `--to` or `--route`, an authenticated agent delegates to a ready provider from another family.\n\
                     Use `aries delegate --list [--json]` to list ready providers, models, capabilities, and cached quota.\n\
                     Reads prompt from stdin when piped."
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--list" => list_only = true,
            "--to" => to = Some(rest.next().ok_or("--to needs a value")?.clone()),
            "--route" => route_strategy = Some(rest.next().ok_or("--route needs a value")?.clone()),
            "--prefer-quota" => prefer_quota = true,
            "--require" => {
                let raw = rest.next().ok_or("--require needs a capability name")?;
                for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    require_caps.push(part.to_owned());
                }
            }
            "--exclude" => {
                let raw = rest.next().ok_or("--exclude needs a provider name")?;
                for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    exclude_providers.push(part.to_owned());
                }
            }
            "--fallback" => {
                let raw = rest.next().ok_or("--fallback needs one or more targets")?;
                for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    fallbacks.push(part.to_owned());
                }
            }
            "--role" => role = Some(rest.next().ok_or("--role needs a value")?.clone()),
            "--isolation" => {
                isolation = Some(rest.next().ok_or("--isolation needs a value")?.clone())
            }
            "--group" => group = Some(rest.next().ok_or("--group needs a value")?.clone()),
            "--label" => label = Some(rest.next().ok_or("--label needs a value")?.clone()),
            "--effort" => effort = Some(rest.next().ok_or("--effort needs a value")?.clone()),
            "--timeout" => {
                timeout_secs = Some(
                    rest.next()
                        .ok_or("--timeout needs seconds")?
                        .parse::<u64>()
                        .map_err(|_| "--timeout must be a non-negative integer (seconds)")?,
                );
            }
            "--from-dirty" => from_dirty = Some(true),
            "--no-from-dirty" => from_dirty = Some(false),
            "--notify" => notify_parent = true,
            "--no-notify" => notify_parent = false,
            "--context" => {
                context_mode = Some(rest.next().ok_or("--context needs a value")?.clone())
            }
            "--attach" => {
                let raw = rest.next().ok_or("--attach needs a file path")?.trim();
                if let Some(item_id) = raw.strip_prefix("board:") {
                    attachments.push(json!({"kind": "board", "itemId": item_id.trim()}));
                } else {
                    attachments.push(json!({"kind": "file", "path": raw}));
                }
            }
            "--prompt-file" => {
                prompt_file = Some(rest.next().ok_or("--prompt-file needs a value")?.clone())
            }
            "--parent" => parent = Some(rest.next().ok_or("--parent needs a value")?.clone()),
            "--json" => as_json = true,
            _ => words.push(arg.as_str()),
        }
    }
    if list_only {
        let token = environment::var("ARIES_AGENT_TOKEN").ok();
        let targets = match request(
            home,
            json!({
                "type": "agent.orchestration.targets.request",
                "token": token,
            }),
        )
        .await
        {
            Ok(answer) if answer["providers"].is_array() => answer,
            _ => {
                let cfg = config::read(home)?;
                orchestration::list_targets(&cfg)
            }
        };
        if as_json {
            println!("{}", serde_json::to_string_pretty(&targets)?);
        } else {
            for p in targets["providers"].as_array().into_iter().flatten() {
                let prov = p["provider"].as_str().unwrap_or_default();
                let status = p["status"].as_str().unwrap_or_default();
                let models: Vec<String> = p["models"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|m| {
                        let id = m["id"].as_str()?;
                        if m["isDefault"] == true {
                            Some(format!("{id} (default)"))
                        } else {
                            Some(id.to_owned())
                        }
                    })
                    .collect();
                println!(
                    "{prov}\t[{status}]\t{}",
                    if models.is_empty() {
                        "(default)".to_owned()
                    } else {
                        models.join(", ")
                    }
                );
            }
        }
        return Ok(());
    }
    let prompt = read_cli_prompt(prompt_file.as_deref(), &words)?;
    let token = environment::var("ARIES_AGENT_TOKEN").ok();
    if token.is_none() && parent.is_none() {
        return Err(
            "ARIES_AGENT_TOKEN is not set (run inside an Aries agent session or pass --parent AGENT_ID)"
                .into(),
        );
    }
    let route_val = if route_strategy.is_some()
        || prefer_quota
        || !require_caps.is_empty()
        || !exclude_providers.is_empty()
        || !fallbacks.is_empty()
    {
        let mut r = json!({});
        if let Some(ref strat) = route_strategy {
            r["strategy"] = json!(strat);
        }
        if prefer_quota {
            r["preferQuota"] = json!(true);
        }
        if !require_caps.is_empty() {
            r["requireCapabilities"] = json!(require_caps);
        }
        if !exclude_providers.is_empty() {
            r["excludeProviders"] = json!(exclude_providers);
        }
        if !fallbacks.is_empty() {
            r["fallback"] = json!(fallbacks);
        }
        r
    } else {
        Value::Null
    };
    let context_val = if context_mode.is_some() || !attachments.is_empty() {
        let mode = context_mode.clone().unwrap_or_else(|| "attach".to_owned());
        let mut c = json!({ "mode": mode });
        if !attachments.is_empty() {
            c["attachments"] = json!(attachments);
        }
        c
    } else {
        Value::Null
    };
    let answer = request(
        home,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "parentAgentId": parent,
            "to": to,
            "route": route_val,
            "context": context_val,
            "role": role,
            "isolation": isolation,
            "wakeGroupId": group,
            "label": label,
            "thinkingOptionId": effort,
            "timeoutSecs": timeout_secs,
            "fromDirty": from_dirty,
            "prompt": prompt,
            "notifyParent": notify_parent,
        }),
    )
    .await?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&answer)?);
    } else {
        let route_note = answer["routeReason"]
            .as_str()
            .map(|r| format!(", route={r}"))
            .unwrap_or_default();
        println!(
            "Delegated worker {} ({} / {}, isolation={}, remainingDepth={}{route_note})",
            answer["workerId"].as_str().unwrap_or_default(),
            answer
                .pointer("/agent/provider")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            answer
                .pointer("/agent/model")
                .and_then(Value::as_str)
                .unwrap_or("default"),
            answer["isolation"].as_str().unwrap_or_default(),
            answer["remainingDepth"].as_u64().unwrap_or(0),
        );
        if let Some(next) = answer["next"].as_str() {
            println!("Next: {next}");
        }
    }
    Ok(())
}

/// `aries worker list|status|send|read|diff|artifacts|cancel ...`
async fn cli_worker(home: &Path, args: &[String]) -> Result<(), Error> {
    let mut as_json = false;
    let mut full = false;
    let mut force = false;
    let mut overwrite = false;
    let mut remove_worktree = true;
    let mut prompt_file: Option<String> = None;
    let mut parent: Option<String> = None;
    let mut group: Option<String> = None;
    let mut wait_all = true;
    let mut timeout_secs: Option<u64> = None;
    let mut delivery_mode: Option<String> = None;
    let mut tail: Option<u64> = None;
    let mut offset: Option<u64> = None;
    let mut path_arg: Option<String> = None;
    let mut paths_arg: Vec<String> = Vec::new();
    let mut words: Vec<&str> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage:\n  aries worker status [WORKER_ID...]\n  aries worker wait [WORKER_ID...] [--group GROUP] [--any] [--timeout SECS] [--json]\n  aries worker send WORKER_ID [--mode queue|steer|interrupt] [--prompt-file FILE] [TEXT...]\n  aries worker read WORKER_ID [--tail N] [--offset N] [--full]\n  aries worker diff WORKER_ID [--json]\n  aries worker artifacts WORKER_ID [--path REL_PATH] [--json]\n  aries worker apply WORKER_ID [--keep-worktree] [--path REL_PATH]... [--overwrite] [--json]\n  aries worker cleanup WORKER_ID [--force] [--json]\n  aries worker cancel WORKER_ID"
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--json" => as_json = true,
            "--full" => full = true,
            "--force" => force = true,
            "--overwrite" => overwrite = true,
            "--remove-worktree" => remove_worktree = true,
            "--keep-worktree" => remove_worktree = false,
            "--any" => wait_all = false,
            "--group" => group = Some(rest.next().ok_or("--group needs a value")?.clone()),
            "--timeout" => {
                timeout_secs = Some(
                    rest.next()
                        .ok_or("--timeout needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--timeout must be a positive integer")?,
                );
            }
            "--mode" => delivery_mode = Some(rest.next().ok_or("--mode needs a value")?.clone()),
            "--prompt-file" => {
                prompt_file = Some(rest.next().ok_or("--prompt-file needs a value")?.clone())
            }
            "--parent" => parent = Some(rest.next().ok_or("--parent needs a value")?.clone()),
            "--path" => {
                let p = rest.next().ok_or("--path needs a value")?.clone();
                if path_arg.is_none() {
                    path_arg = Some(p.clone());
                }
                paths_arg.push(p);
            }
            "--tail" => {
                tail = Some(
                    rest.next()
                        .ok_or("--tail needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--tail must be a positive integer")?,
                );
            }
            "--offset" => {
                offset = Some(
                    rest.next()
                        .ok_or("--offset needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--offset must be a non-negative integer")?,
                );
            }
            _ => words.push(arg.as_str()),
        }
    }
    let token = environment::var("ARIES_AGENT_TOKEN").ok();
    match words.as_slice() {
        ["list" | "status", ids @ ..] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.list.request",
                    "token": token,
                    "parentAgentId": parent,
                    "workerIds": if ids.is_empty() { Value::Null } else { json!(ids) },
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else if let Some(summary) = answer["summary"].as_array() {
                for w in summary {
                    let wait_note = w
                        .pointer("/waitingOnHuman/tools")
                        .and_then(Value::as_array)
                        .map(|t| {
                            let names: Vec<&str> = t.iter().filter_map(Value::as_str).collect();
                            format!(" [waiting_human: {}]", names.join(", "))
                        })
                        .unwrap_or_default();
                    let fail_note = w
                        .pointer("/lastFailure/reason")
                        .and_then(Value::as_str)
                        .map(|r| format!(" [failure: {r}]"))
                        .unwrap_or_default();
                    println!(
                        "{}\t{}\t{}\t{}\t{}{}{}",
                        w["workerId"].as_str().unwrap_or_default(),
                        w["phase"].as_str().unwrap_or_default(),
                        w["provider"].as_str().unwrap_or_default(),
                        w["isolation"].as_str().unwrap_or("-"),
                        w["label"].as_str().unwrap_or_default(),
                        wait_note,
                        fail_note,
                    );
                }
            } else {
                for w in answer["workers"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{}\t{}\t{}\t{}",
                        w["id"].as_str().unwrap_or_default(),
                        w["status"].as_str().unwrap_or_default(),
                        w["provider"].as_str().unwrap_or_default(),
                        w.pointer("/lineage/isolation")
                            .and_then(Value::as_str)
                            .unwrap_or("-"),
                        w["title"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["wait", ids @ ..] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.wait.request",
                    "token": token,
                    "parentAgentId": parent,
                    "workerIds": if ids.is_empty() { Value::Null } else { json!(ids) },
                    "wakeGroupId": group,
                    "all": wait_all,
                    "timeoutSecs": timeout_secs,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                for w in answer["completed"].as_array().into_iter().flatten() {
                    println!(
                        "[{}] {} ({}) · {}",
                        w["phase"].as_str().unwrap_or("completed"),
                        w["label"]
                            .as_str()
                            .or_else(|| w["workerId"].as_str())
                            .unwrap_or_default(),
                        w["provider"].as_str().unwrap_or_default(),
                        w["workerId"].as_str().unwrap_or_default(),
                    );
                    if let Some(reply) = w["lastReply"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        println!("{reply}");
                    }
                }
                for w in answer["waitingOnHuman"].as_array().into_iter().flatten() {
                    let tools: Vec<&str> = w["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect();
                    println!(
                        "[waiting_human] {} ({}) needs approval: {}",
                        w["label"]
                            .as_str()
                            .or_else(|| w["workerId"].as_str())
                            .unwrap_or_default(),
                        w["workerId"].as_str().unwrap_or_default(),
                        tools.join(", "),
                    );
                }
                for w in answer["stillRunning"].as_array().into_iter().flatten() {
                    println!(
                        "[running] {} ({})",
                        w["label"]
                            .as_str()
                            .or_else(|| w["workerId"].as_str())
                            .unwrap_or_default(),
                        w["workerId"].as_str().unwrap_or_default(),
                    );
                }
                if answer["timedOut"] == true {
                    println!("Timed out waiting for workers.");
                }
                if let Some(next) = answer["next"].as_str() {
                    println!("Next: {next}");
                }
            }
            Ok(())
        }
        ["send", worker_id, rest_words @ ..] => {
            let text = read_cli_prompt(prompt_file.as_deref(), rest_words)?;
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.send.request",
                    "token": token,
                    "workerId": worker_id,
                    "text": text,
                    "deliveryMode": delivery_mode,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                let delivery = answer["delivery"].as_str().unwrap_or("dispatched");
                println!("Sent to worker {worker_id} ({delivery})");
                if let Some(next) = answer["next"].as_str() {
                    println!("Next: {next}");
                }
            }
            Ok(())
        }
        ["read", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.read.request",
                    "token": token,
                    "workerId": worker_id,
                    "tail": tail,
                    "offset": offset,
                    "full": full,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Worker {} ({} / {}) [{}]",
                    worker_id,
                    answer["provider"].as_str().unwrap_or_default(),
                    answer["model"].as_str().unwrap_or("default"),
                    answer["status"].as_str().unwrap_or_default(),
                );
                if let Some(diff) = answer.get("diffStat").filter(|d| d.is_object()) {
                    println!(
                        "Diff: +{} / -{}",
                        diff["additions"].as_u64().unwrap_or(0),
                        diff["deletions"].as_u64().unwrap_or(0)
                    );
                }
                if offset.is_some() {
                    println!("\n{}", answer["lastReply"].as_str().unwrap_or_default());
                } else {
                    for m in answer["messages"].as_array().into_iter().flatten() {
                        println!(
                            "\n[{}] {}",
                            m["role"].as_str().unwrap_or_default(),
                            m["text"].as_str().unwrap_or_default()
                        );
                    }
                }
                if let Some(next) = answer["next"].as_str() {
                    println!("\nNext: {next}");
                }
            }
            Ok(())
        }
        ["diff", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.diff.request",
                    "token": token,
                    "workerId": worker_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                let files = answer["files"].as_array();
                let count = files.map_or(0, Vec::len);
                let add = answer
                    .pointer("/diffStat/additions")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let del = answer
                    .pointer("/diffStat/deletions")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                println!("Worker {worker_id} diff ({count} files, +{add} -{del}):");
                for f in files.into_iter().flatten() {
                    println!(
                        "  {} (+{} -{})",
                        f["path"].as_str().unwrap_or_default(),
                        f["additions"].as_u64().unwrap_or(0),
                        f["deletions"].as_u64().unwrap_or(0),
                    );
                    for h in f["hunks"].as_array().into_iter().flatten() {
                        println!(
                            "    @@ -{},{} +{},{} @@",
                            h["oldStart"].as_u64().unwrap_or(0),
                            h["oldCount"].as_u64().unwrap_or(0),
                            h["newStart"].as_u64().unwrap_or(0),
                            h["newCount"].as_u64().unwrap_or(0),
                        );
                        for line in h["lines"].as_array().into_iter().flatten() {
                            let prefix = match line["type"].as_str() {
                                Some("add") => '+',
                                Some("remove") => '-',
                                _ => ' ',
                            };
                            println!(
                                "    {prefix}{}",
                                line["content"].as_str().unwrap_or_default()
                            );
                        }
                    }
                }
            }
            Ok(())
        }
        ["artifacts", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.artifacts.request",
                    "token": token,
                    "workerId": worker_id,
                    "path": path_arg,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else if let Some(file) = answer.get("file").filter(|f| f.is_object()) {
                if file["isBinary"] == true {
                    println!(
                        "{} (binary, {} bytes)",
                        file["relativePath"].as_str().unwrap_or_default(),
                        file["sizeBytes"].as_u64().unwrap_or(0),
                    );
                } else {
                    print!("{}", file["content"].as_str().unwrap_or_default());
                    if file["truncated"] == true {
                        println!("\n…(truncated)");
                    }
                }
            } else {
                for a in answer["artifacts"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{} bytes\t{}",
                        a["relativePath"].as_str().unwrap_or_default(),
                        a["sizeBytes"].as_u64().unwrap_or(0),
                        a["modifiedAt"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["apply", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.apply.request",
                    "token": token,
                    "workerId": worker_id,
                    "removeWorktree": remove_worktree,
                    "overwrite": overwrite,
                    "paths": if paths_arg.is_empty() { Value::Null } else { json!(paths_arg) },
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Applied worker {worker_id}");
            }
            Ok(())
        }
        ["cleanup", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.cleanup.request",
                    "token": token,
                    "workerId": worker_id,
                    "force": force,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Cleaned up worker {worker_id}");
            }
            Ok(())
        }
        ["cancel", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.cancel.request",
                    "token": token,
                    "workerId": worker_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Canceled worker {worker_id}");
            }
            Ok(())
        }
        _ => Err(
            "Usage: aries worker status|wait|send|read|diff|artifacts|apply|cleanup|cancel ..."
                .into(),
        ),
    }
}

/// `aries board list|read|publish|update|delete ...`
async fn cli_board(home: &Path, args: &[String]) -> Result<(), Error> {
    let mut as_json = false;
    let mut clear_all = false;
    let mut agent_id: Option<String> = None;
    let mut board_id: Option<String> = None;
    let mut title: Option<String> = None;
    let mut kind: Option<String> = None;
    let mut summary: Option<String> = None;
    let mut source_file: Option<String> = None;
    let mut max_bytes: Option<u64> = None;
    let mut words: Vec<&str> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage:\n  aries board list [--agent AGENT_ID | --board BOARD_ID] [--json]\n  aries board read ITEM_ID [--max-bytes N] [--json]\n  aries board publish --title TITLE [--kind note|file|diff|verdict] [--summary TEXT] [--file PATH] [--json] [CONTENT...]\n  aries board update ITEM_ID [--title TITLE] [--summary TEXT] [--json] [CONTENT...]\n  aries board delete (ITEM_ID | --all) [--agent AGENT_ID | --board BOARD_ID] [--json]"
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--json" => as_json = true,
            "--all" => clear_all = true,
            "--agent" => agent_id = Some(rest.next().ok_or("--agent needs a value")?.clone()),
            "--board" => board_id = Some(rest.next().ok_or("--board needs a value")?.clone()),
            "--title" => title = Some(rest.next().ok_or("--title needs a value")?.clone()),
            "--kind" => kind = Some(rest.next().ok_or("--kind needs a value")?.clone()),
            "--summary" => summary = Some(rest.next().ok_or("--summary needs a value")?.clone()),
            "--file" | "--source" => {
                source_file = Some(rest.next().ok_or("--file needs a path")?.clone())
            }
            "--max-bytes" => {
                max_bytes = Some(
                    rest.next()
                        .ok_or("--max-bytes needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--max-bytes must be a positive integer")?,
                );
            }
            _ => words.push(arg.as_str()),
        }
    }
    let token = environment::var("ARIES_AGENT_TOKEN").ok();
    match words.as_slice() {
        ["list"] | [] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.list.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                for it in answer["items"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t[{}]\t{}\t{}",
                        it["id"].as_str().unwrap_or_default(),
                        it["kind"].as_str().unwrap_or("note"),
                        it["title"].as_str().unwrap_or_default(),
                        it["summary"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["read", item_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.read.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "itemId": item_id,
                    "maxBytes": max_bytes,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                print!("{}", answer["content"].as_str().unwrap_or_default());
                if answer["truncated"] == true {
                    println!("\n…(truncated)");
                }
            }
            Ok(())
        }
        ["publish", rest_words @ ..] => {
            let title = title.ok_or("--title is required for `aries board publish`")?;
            let content = if source_file.is_none() {
                Some(read_cli_prompt(None, rest_words)?)
            } else {
                None
            };
            let answer = request(
                home,
                json!({
                    "type": "agent.board.publish.request",
                    "token": token,
                    "agentId": agent_id,
                    "title": title,
                    "kind": kind,
                    "summary": summary,
                    "content": content,
                    "sourcePath": source_file,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Published board item {} -> {}",
                    answer
                        .pointer("/item/id")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    answer["absolutePath"].as_str().unwrap_or_default(),
                );
            }
            Ok(())
        }
        ["update", item_id, rest_words @ ..] => {
            let content = read_cli_prompt(None, rest_words)?;
            let answer = request(
                home,
                json!({
                    "type": "agent.board.update.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "itemId": item_id,
                    "title": title,
                    "summary": summary,
                    "content": content,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Updated board item {} -> {}",
                    answer
                        .pointer("/item/id")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    answer["absolutePath"].as_str().unwrap_or_default(),
                );
            }
            Ok(())
        }
        ["delete", item_id] if !clear_all => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.delete.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "itemId": item_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Deleted board item {item_id}");
            }
            Ok(())
        }
        ["delete"] | ["clear"] if clear_all || words == ["clear"] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.delete.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "clearAll": true,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Cleared {} board item(s)",
                    answer["deletedCount"].as_u64().unwrap_or(0)
                );
            }
            Ok(())
        }
        _ => Err("Usage: aries board list|read|publish|update|delete ...".into()),
    }
}

/// `aries reply|react|trigger`: what an automation's agent, or a
/// program that wants one started, says to the service.
async fn automation(home: &Path, action: &str, args: &[String]) -> Result<(), Error> {
    let mut words = Vec::new();
    let mut event = json!({"vars":{}});
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match (action, arg.as_str()) {
            (_, "--home") => {
                rest.next();
            }
            ("trigger", "--id") => event["id"] = json!(rest.next().ok_or("--id needs a value")?),
            ("trigger", "--var") => {
                let (name, value) = rest
                    .next()
                    .and_then(|pair| pair.split_once('='))
                    .ok_or("--var needs name=value")?;
                event["vars"][name] = json!(value);
            }
            _ => words.push(arg.as_str()),
        }
    }
    if action == "trigger" {
        let [automation] = words.as_slice() else {
            return Err(
                "Usage: aries trigger AUTOMATION [--id EVENT_ID] [--var name=value]...".into(),
            );
        };
        let answer = request(
            home,
            json!({"type":"automation/trigger","automation":automation,"event":event}),
        )
        .await?;
        if answer["duplicate"] == true {
            println!("Already had this event");
        } else {
            println!(
                "Started run {}",
                answer["runId"].as_str().unwrap_or_default()
            );
        }
        return Ok(());
    }
    let token = environment::var("ARIES_RUN_TOKEN")
        .map_err(|_| "This is not an automation's run: there is nobody to answer")?;
    let text = words.join(" ");
    if text.trim().is_empty() {
        return Err(format!(
            "Usage: aries {action} {}",
            if action == "react" { "NAME" } else { "TEXT" }
        )
        .into());
    }
    let answer = request(
        home,
        json!({"type":"automation/act","token":token,"action":action,"text":text}),
    )
    .await?;
    if answer["delivered"] == true {
        println!("Sent");
    } else {
        println!("Noted on the run: this automation has no reply script to send it with");
    }
    Ok(())
}

fn main() -> Result<(), Error> {
    let args: Vec<_> = environment::args().skip(1).collect();
    if matches!(
        (
            args.first().map(String::as_str),
            args.get(1).map(String::as_str)
        ),
        (Some("daemon"), Some("run" | "start"))
    ) {
        env::scrub_daemon();
    }
    env::scrub();
    platform::ensure_home();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> Result<(), Error> {
    let args: Vec<_> = environment::args().skip(1).collect();
    if args.as_slice() == ["--version"] {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let explicit = args
        .windows(2)
        .find(|pair| pair[0] == "--home")
        .map(|pair| PathBuf::from(&pair[1]));
    let home = explicit
        .or_else(|| environment::var_os("ARIES_SERVICE_HOME").map(PathBuf::from))
        .or_else(|| {
            environment::var_os("HOME").map(|home| PathBuf::from(home).join(".aries/service"))
        })
        .ok_or("Missing service home")?;
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(&home)?;
    // The process a speech model runs in (`speech::worker`), started by the service.
    if args.first().is_some_and(|action| action == "speech-worker") {
        let value = |flag: &str| {
            args.windows(2)
                .find(|pair| pair[0] == flag)
                .map(|pair| pair[1].as_str())
                .unwrap_or_default()
        };
        return Ok(speech::work(&home, value("--model"), value("--terms"))?);
    }
    if args.first().is_some_and(|action| action == "import") {
        let source = args
            .get(1)
            .ok_or("Usage: aries-service import LEGACY_HOME --home NEW_HOME")?;
        let lock = service_lock(&home)?;
        lock.try_lock()?;
        let previous = state::State::load(&home)?;
        if !(previous.projects.is_empty()
            && previous.workspaces.is_empty()
            && previous.agents.is_empty())
        {
            return Err("Import requires an empty destination".into());
        }
        let state = import::load(Path::new(source))?;
        state.save(&home)?;
        println!(
            "Imported {} projects, {} workspaces and {} agents",
            state.projects.len(),
            state.workspaces.len(),
            state.agents.len()
        );
        return Ok(());
    }
    // What a plugin offers, used: its answer is this command's.
    if args.first().is_some_and(|action| action == "use") {
        let Some(id) = args.get(1) else {
            return Err("Usage: aries use PLUGIN [ARGUMENTS]".into());
        };
        let answer = match request(
            &home,
            json!({"type":"plugin/use","pluginId":id,"args":&args[2..]}),
        )
        .await
        {
            Ok(answer) => answer,
            Err(error) => {
                let msg = error.to_string();
                eprintln!("{msg}");
                if msg.contains("deadline has elapsed")
                    || msg.contains("Took longer than")
                    || msg.contains("closed the connection")
                {
                    // Distinct exit code (standard timeout code) so callers know the
                    // inner plugin call timed out or disconnected with uncertain outcome.
                    std::process::exit(124);
                }
                std::process::exit(1);
            }
        };
        print!("{}", answer["output"].as_str().unwrap_or_default());
        eprint!("{}", answer["errors"].as_str().unwrap_or_default());
        let code = answer["code"].as_i64().unwrap_or(1);
        if code != 0 {
            std::process::exit(code as i32);
        }
        return Ok(());
    }
    if args
        .first()
        .is_some_and(|action| action == "plugin" || action == "integration")
    {
        return plugins(&home, &args[1..]).await;
    }
    if args.first().is_some_and(|action| action == "delegate") {
        return cli_delegate(&home, &args[1..]).await;
    }
    if args.first().is_some_and(|action| action == "worker") {
        return cli_worker(&home, &args[1..]).await;
    }
    if args.first().is_some_and(|action| action == "board") {
        return cli_board(&home, &args[1..]).await;
    }
    if args.first().is_some_and(|action| action == "mcp-orch") {
        return orchestration::run_mcp_stdio(
            &home,
            args.iter().any(|arg| arg == orchestration::MESSAGES_ONLY),
        )
        .await;
    }
    if args.first().is_some_and(|action| action == "mcp-memory") {
        return memory::run_mcp_stdio(&home).await;
    }
    if args.first().is_some_and(|action| action == "mcp-folder") {
        return borrow::run_mcp_stdio(&home).await;
    }
    if args.first().is_some_and(|action| action == "mcp-todo") {
        return todo::run_mcp_stdio(&home).await;
    }
    if args.first().is_some_and(|action| action == "todo") {
        return todo::run_cli(&home, &args[1..]).await;
    }
    if let Some(action @ ("reply" | "react" | "trigger")) = args.first().map(String::as_str) {
        return automation(&home, action, &args[1..]).await;
    }
    match args
        .first()
        .map(String::as_str)
        .zip(args.get(1).map(String::as_str))
    {
        Some(("daemon", "run")) => tokio::task::LocalSet::new().run_until(serve(home)).await,
        Some(("daemon", "start")) => {
            if running(&home)? && home.join("aries.pid").is_file() {
                return Ok(());
            }
            let log = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(home.join("service.log"))?;
            let mut child = platform::in_background(&mut Command::new(environment::current_exe()?))
                .args(["daemon", "run", "--home"])
                .arg(&home)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(log)
                .spawn()?;
            for _ in 0..200 {
                if let Ok(bytes) = fs::read(home.join("aries.pid"))
                    && let Ok(pid) = serde_json::from_slice::<Value>(&bytes)
                    && pid["pid"].as_u64() == Some(u64::from(child.id()))
                {
                    return Ok(());
                }
                if let Some(status) = child.try_wait()? {
                    if running(&home)? && home.join("aries.pid").is_file() {
                        return Ok(());
                    }
                    return Err(format!(
                        "Service exited ({status}), see {}",
                        home.join("service.log").display()
                    )
                    .into());
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            child.kill()?;
            child.wait()?;
            Err("Service startup timed out".into())
        }
        Some(("daemon", "stop")) => {
            if !running(&home)? {
                return Ok(());
            }
            state::write(&home, "stop", &fs::read(home.join("local-credential"))?)?;
            for _ in 0..200 {
                if !running(&home)? {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err("Service stop timed out".into())
        }
        _ => Err("Usage: aries-service daemon run|start|stop [--home DIR]".into()),
    }
}

#[cfg(test)]
mod main_tests {
    use super::*;

    #[test]
    fn legacy_live_compaction_never_announces_an_unsuccessful_result_as_success() {
        for (status, message) in [
            ("loading", "Context compaction started"),
            ("failed", "Context compaction failed"),
            ("canceled", "Context compaction canceled"),
            ("unconfirmed", "Context compaction unconfirmed"),
        ] {
            let mut frame = envelope(
                "agent_stream",
                json!({"event":{"type":"timeline",
                "item":{"type":"compaction","status":status}}}),
            );
            legacy_compactions(&mut frame);
            assert_eq!(
                frame["message"]["payload"]["event"]["item"],
                json!({"type":"notification","message":message})
            );
        }
    }

    #[test]
    fn plugin_use_exchange_wait_exceeds_server_timeout() {
        assert!(exchange_wait_for(Some("plugin/use")) > Duration::from_secs(60));
        assert!(exchange_wait_for(Some("agent.worker.spawn.request")) >= Duration::from_secs(180));
        assert_eq!(
            exchange_wait_for(Some("todo/list")),
            Duration::from_secs(40)
        );
    }

    #[tokio::test]
    async fn next_writer_message_does_not_starve_downloads_under_saturated_out_rx() {
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(32);
        let (dl_tx, mut dl_rx) = mpsc::channel::<Message>(8);
        for i in 0..20 {
            out_tx
                .send(Message::text(format!("out-{i}")))
                .await
                .unwrap();
        }
        dl_tx.send(Message::binary(vec![0x11, 1])).await.unwrap();
        dl_tx.send(Message::binary(vec![0x11, 2])).await.unwrap();
        let mut dl_open = true;
        let mut out_streak = 0usize;
        let mut saw_dl = 0usize;
        for _ in 0..(MAX_CONSECUTIVE_OUT_FRAMES * 2 + 4) {
            let msg = next_writer_message(&mut out_rx, &mut dl_rx, &mut dl_open, &mut out_streak)
                .await
                .unwrap();
            if matches!(msg, Message::Binary(_)) {
                saw_dl += 1;
            }
        }
        assert_eq!(saw_dl, 2);
    }
}
