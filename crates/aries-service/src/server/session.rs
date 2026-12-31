use super::{
    compat::legacy_compactions,
    dispatch::{self, RequestOutcome, SessionContext},
    guards::{Done, SessionAuth, WatchedAgentsGuard, WatchedDiffGuard},
};
use crate::{
    borrow,
    host::{Shared, envelope},
    lens, peers, state, todo, transfer,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{collections::HashMap, env as environment, rc::Rc, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{
        Semaphore,
        broadcast::error::RecvError,
        mpsc::{self, error::TryRecvError},
    },
    time::timeout,
};
use tokio_tungstenite::{accept_async, tungstenite::Message};

pub(super) const MAX_CONSECUTIVE_OUT_FRAMES: usize = 4;

pub(super) async fn next_writer_message(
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
                Err(TryRecvError::Disconnected) => *dl_open = false,
                Err(TryRecvError::Empty) => *out_streak = 0,
            }
        }
        tokio::select! {
            m = out_rx.recv() => {
                let msg = m?;
                *out_streak += 1;
                return Some(msg);
            }
            m = dl_rx.recv(), if *dl_open => match m {
                Some(msg) => {
                    *out_streak = 0;
                    return Some(msg);
                }
                None => *dl_open = false,
            },
        }
    }
}

fn authenticate_hello(hello: &Value, shared: &Shared, token: &str) -> Option<SessionAuth> {
    if hello["type"] != "hello" || hello["protocolVersion"] != 1 {
        return None;
    }
    let kind = hello.pointer("/auth/kind").and_then(Value::as_str);
    let cred = hello.pointer("/auth/token").and_then(Value::as_str);
    match (kind, cred) {
        (Some("localCredential"), Some(supplied)) if supplied == token => {
            let session_id = state::id();
            Some(if hello["capabilities"]["todo_interactive"] == true {
                SessionAuth::InteractiveUi { session_id }
            } else {
                SessionAuth::LocalClient { session_id }
            })
        }
        (Some("todoAgent"), Some(tok)) if todo::is_valid_agent_token(shared, tok) => {
            Some(SessionAuth::TodoAgent {
                agent_token: tok.to_owned(),
            })
        }
        _ => None,
    }
}

async fn send(tx: &mpsc::Sender<Message>, msg: Message) -> bool {
    tx.send(msg).await.is_ok()
}

pub(crate) async fn serve_connection<S: AsyncRead + AsyncWrite + Unpin + 'static>(
    stream: S,
    shared: Shared,
    token: Rc<String>,
) -> Result<(), crate::Error> {
    let mut socket = timeout(Duration::from_secs(8), accept_async(stream)).await??;
    let first = timeout(Duration::from_secs(8), socket.next())
        .await?
        .ok_or("Missing hello")??;
    let hello: Value = serde_json::from_str(first.to_text()?)?;
    let Some(session_auth) = authenticate_hello(&hello, &shared, token.as_str()) else {
        let rejected = json!({"type":"hello.rejected","reason":"Invalid hello or credential"});
        socket.send(Message::text(rejected.to_string())).await?;
        return Ok(());
    };
    let is_todo_agent = session_auth.is_todo_agent();
    let _confirm_guard = session_auth.confirm_guard();
    let compaction_status = hello["capabilities"]["compaction_status"] == true;
    let wants_events = !is_todo_agent && hello["capabilities"]["events"] != false;
    let mut events = wants_events.then(|| shared.borrow().events.subscribe());
    let (done, mut finished) = mpsc::unbounded_channel();
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel(256);
    let (dl_tx, mut dl_rx) = mpsc::channel(4);
    let writer_task = tokio::task::spawn_local(async move {
        let (mut dl_open, mut out_streak) = (true, 0usize);
        while let Some(msg) =
            next_writer_message(&mut out_rx, &mut dl_rx, &mut dl_open, &mut out_streak).await
        {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
        let _ = ws_sink.close().await;
    });
    let mut ctx = SessionContext {
        watched_agents: WatchedAgentsGuard::new(shared.clone()),
        watched_diff: WatchedDiffGuard::new(shared.clone()),
        shared,
        session_auth,
        who: borrow::Connection::new(hello["lent"].as_str().map(str::to_owned)),
        desk: peers::Connection::new(),
        bridged: hello["bridged"] == true,
        terminal_output: None,
        slots: HashMap::new(),
        uploads: HashMap::new(),
        done,
        out_tx,
        dl_tx,
        download_sem: Arc::new(Semaphore::new(transfer::MAX_CONCURRENT_DOWNLOADS)),
    };
    let hostname = environment::var("HOSTNAME").unwrap_or_else(|_| "Aries".into());
    let info = envelope(
        "status",
        json!({"status":"server_info","version":env!("CARGO_PKG_VERSION"),"hostname":hostname,"lent":ctx.who.lent().is_some()}),
    );
    if !send(&ctx.out_tx, Message::text(info.to_string())).await {
        drop(ctx);
        let _ = writer_task.await;
        return Ok(());
    }
    loop {
        let mut reply = tokio::select! {
            event = async { events.as_mut().unwrap().recv().await }, if events.is_some() => match event {
                Ok(event) => {
                    if event.is_timeline && !ctx.watched_agents.matches(event.agent_id.as_deref()) {
                        continue;
                    }
                    if ctx.bridged && event.kind == "push.forgotten" {
                        continue;
                    }
                    match lens::event(&ctx.shared, &ctx.who, &event) {
                        Some(lens::EventDelivery::Ready(text))
                            if compaction_status || !event.has_non_completed_compaction =>
                        {
                            if !send(&ctx.out_tx, Message::Text(text)).await { break; }
                            continue;
                        }
                        Some(lens::EventDelivery::Ready(text)) => {
                            let Ok(parsed) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                            parsed
                        }
                        Some(lens::EventDelivery::Mutate(value)) => value,
                        None => continue,
                    }
                }
                Err(RecvError::Lagged(missed)) => {
                    eprintln!("A client fell {missed} events behind; its connection is closed");
                    break;
                }
                Err(RecvError::Closed) => break,
            },
            diff_msg = async { ctx.watched_diff.rx.as_mut().unwrap().recv().await }, if ctx.watched_diff.rx.is_some() => match diff_msg {
                Ok(frame) => {
                    if !send(&ctx.out_tx, Message::Text(frame)).await { break; }
                    continue;
                }
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => { ctx.watched_diff.clear(); continue; }
            },
            Some(done) = finished.recv() => match done {
                Done::Reply(reply) => reply,
                Done::Diff { cwd, subscribed, digest, reply } => {
                    if subscribed { ctx.watched_diff.watch(cwd, digest); }
                    reply
                }
            },
            output = async { ctx.terminal_output.as_mut().unwrap().recv().await }, if ctx.terminal_output.is_some() => {
                match output {
                    Ok((id, end, bytes)) => {
                        if let Some((slot, prev)) = ctx.slots.get_mut(&id) && end > *prev {
                            let mut frame = vec![1, *slot];
                            frame.extend_from_slice(&bytes[bytes.len().saturating_sub((end - *prev) as usize)..]);
                            *prev = end;
                            if !send(&ctx.out_tx, Message::binary(frame)).await { break; }
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        for (id, (slot, prev)) in &mut ctx.slots {
                            let Ok((end, bytes)) = ctx.shared.borrow().terminals.replay(id) else { continue };
                            let mut frame = vec![5, *slot];
                            frame.extend_from_slice(&bytes);
                            *prev = end;
                            if !send(&ctx.out_tx, Message::binary(frame)).await { break; }
                        }
                    }
                    Err(RecvError::Closed) => break,
                }
                continue;
            }
            frame = ws_stream.next() => {
                let Some(frame) = frame else { break };
                let data = match frame? {
                    Message::Text(data) => data,
                    Message::Close(_) => break,
                    Message::Ping(bytes) => {
                        if !send(&ctx.out_tx, Message::Pong(bytes)).await { break; }
                        continue;
                    }
                    Message::Binary(bytes) => {
                        if is_todo_agent || ctx.who.lent().is_some() { continue; }
                        match transfer::Upload::receive(&mut ctx.uploads, &bytes) {
                            Ok(Some(reply)) if !send(&ctx.out_tx, Message::text(reply.to_string())).await => break,
                            Ok(_) => {}
                            Err(error) => eprintln!("An upload frame was refused: {error}"),
                        }
                        continue;
                    }
                    _ => continue,
                };
                let Ok(command) = serde_json::from_str::<Value>(&data) else { continue };
                match command["type"].as_str() {
                    Some("ping") => json!({"type":"pong"}),
                    Some("session") => match dispatch::handle_request(&mut ctx, &command["message"]).await {
                        RequestOutcome::Reply(reply) => reply,
                        RequestOutcome::Handled => continue,
                        RequestOutcome::Disconnect => break,
                    },
                    _ => continue,
                }
            }
        };
        lens::answer(&ctx.shared, &ctx.who, &mut reply);
        if !compaction_status {
            legacy_compactions(&mut reply);
        }
        if !send(&ctx.out_tx, Message::text(reply.to_string())).await {
            break;
        }
    }
    drop(ctx);
    let _ = writer_task.await;
    Ok(())
}
