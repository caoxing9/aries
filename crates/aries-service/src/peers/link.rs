use super::{Peer, desk};
use crate::state::id;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{collections::VecDeque, time::Duration};
use tokio::{
    net::TcpStream,
    time::{Instant, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

pub(super) const ANSWER: Duration = Duration::from_secs(30);
const DESK: Duration = Duration::from_secs(20);
pub(super) const DIAL: Duration = Duration::from_secs(45);

pub(super) struct Link {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    heard: VecDeque<Value>,
    last: Instant,
}

pub(super) fn cannot_reach(peer: &Peer, why: &str) -> String {
    format!("'{}' cannot be reached: {why}", peer.name)
}

impl Link {
    pub(super) async fn open(peer: Peer, within: Duration) -> Result<Self, String> {
        let dialed = timeout(within, Self::dial(&peer.id)).await;
        dialed
            .unwrap_or_else(|_| {
                Err(format!(
                    "it did not answer in {} s. Is it on, with Aries open there?",
                    within.as_secs()
                ))
            })
            .map_err(|why| cannot_reach(&peer, &why))
    }

    async fn dial(peer: &str) -> Result<Self, String> {
        let at = desk::call(peer, json!({"op": "endpoint"}), DESK).await?;
        let url = at["url"].as_str().ok_or("it has no address")?;
        let (socket, _) = connect_async(url)
            .await
            .map_err(|error| error.to_string())?;
        let mut link = Self {
            socket,
            heard: VecDeque::new(),
            last: Instant::now(),
        };
        link.say(json!({
            "type": "hello",
            "protocolVersion": 1,
            "auth": {"kind": "localCredential", "token": at["token"]},
            "capabilities": {"compaction_status": true},
        }))
        .await?;
        loop {
            let frame = link.frame().await.ok_or("the connection ended")?;
            if frame["type"] == "hello.rejected" {
                return Err(frame["reason"].as_str().unwrap_or("it refused").to_owned());
            }
            if frame.pointer("/message/payload/status") == Some(&json!("server_info")) {
                return Ok(link);
            }
        }
    }

    async fn say(&mut self, frame: Value) -> Result<(), String> {
        self.socket
            .send(Message::text(frame.to_string()))
            .await
            .map_err(|_| "The connection ended".to_owned())
    }

    async fn frame(&mut self) -> Option<Value> {
        loop {
            let Message::Text(text) = self.socket.next().await?.ok()? else {
                self.last = Instant::now();
                continue;
            };
            self.last = Instant::now();
            if let Ok(frame) = serde_json::from_str(&text) {
                return Some(frame);
            }
        }
    }

    pub(super) async fn next(&mut self) -> Option<Value> {
        if let Some(message) = self.heard.pop_front() {
            return Some(message);
        }
        loop {
            let mut frame = self.frame().await?;
            if frame["type"] == "session" {
                return Some(frame["message"].take());
            }
        }
    }

    pub(super) async fn send(&mut self, message: Value) -> Result<(), String> {
        self.say(json!({"type": "session", "message": message}))
            .await
    }

    pub(super) async fn ping(&mut self) -> Result<(), String> {
        self.say(json!({"type": "ping"})).await
    }

    pub(super) fn silent_for(&self) -> Duration {
        self.last.elapsed()
    }

    pub(super) async fn request(&mut self, mut message: Value) -> Result<Value, Failed> {
        let request_id = id();
        message["requestId"] = json!(request_id);
        self.send(message).await.map_err(Failed::Lost)?;
        let answered = timeout(ANSWER, async {
            loop {
                let mut frame = self.frame().await?;
                if frame["type"] != "session" {
                    continue;
                }
                let message = frame["message"].take();
                if message.pointer("/payload/requestId") == Some(&json!(request_id)) {
                    return Some(message);
                }
                self.heard.push_back(message);
            }
        })
        .await;
        match answered {
            Ok(Some(message)) if message["type"] == "rpc_error" => Err(Failed::Refused(
                message["payload"]["error"]
                    .as_str()
                    .unwrap_or("It refused")
                    .to_owned(),
            )),
            Ok(Some(mut message)) => Ok(message["payload"].take()),
            Ok(None) => Err(Failed::Lost("The connection ended".into())),
            Err(_) => Err(Failed::Lost("It did not answer in time".into())),
        }
    }
}

#[derive(Debug)]
pub(super) enum Failed {
    Lost(String),
    Refused(String),
}

impl Failed {
    pub(super) fn why(self) -> String {
        match self {
            Self::Lost(why) | Self::Refused(why) => why,
        }
    }
}
