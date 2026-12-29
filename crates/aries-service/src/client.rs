use crate::{borrow, state};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::timeout,
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

pub(crate) async fn request_service(home: &Path, message: Value) -> Result<Value, crate::Error> {
    request(home, message).await
}

pub(crate) async fn request_service_with_todo_token(
    home: &Path,
    todo_token: &str,
    message: Value,
) -> Result<Value, crate::Error> {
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
) -> Result<Value, crate::Error> {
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
        Err::<Value, crate::Error>("The service closed the connection".into())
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

async fn request_with_auth(
    home: &Path,
    auth: Value,
    message: Value,
) -> Result<Value, crate::Error> {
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

pub(crate) async fn request(home: &Path, message: Value) -> Result<Value, crate::Error> {
    let token = fs::read_to_string(home.join("local-credential"))
        .map_err(|_| "The Aries service is not running")?;
    request_with_auth(
        home,
        json!({"kind": "localCredential", "token": token}),
        message,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_use_exchange_wait_exceeds_server_timeout() {
        assert!(exchange_wait_for(Some("plugin/use")) > Duration::from_secs(60));
        assert!(exchange_wait_for(Some("agent.worker.spawn.request")) >= Duration::from_secs(180));
        assert_eq!(
            exchange_wait_for(Some("todo/list")),
            Duration::from_secs(40)
        );
    }
}
