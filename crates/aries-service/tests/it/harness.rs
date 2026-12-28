use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command, time::Duration};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Service(pub tempfile::TempDir);

impl Service {
    pub fn daemon_cmd(&self, action: &str, extra_path: &[&Path]) -> Command {
        let home = self.0.path();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_aries-service"));
        cmd.args(["daemon", action, "--home"])
            .arg(home)
            .env("ARIES_SERVICE_LISTEN", "127.0.0.1:0")
            .env(
                "PATH",
                std::env::join_paths(std::iter::once(home).chain(extra_path.iter().copied()))
                    .unwrap(),
            );
        cmd
    }

    pub fn local_credential(&self) -> String {
        fs::read_to_string(self.0.path().join("local-credential")).unwrap()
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

pub async fn connect_ws(home: &Path) -> Socket {
    let pid: Value = serde_json::from_slice(&fs::read(home.join("aries.pid")).unwrap()).unwrap();
    let url = format!("ws://{}/ws", pid["listen"].as_str().unwrap());
    let (socket, _) = connect_async(url).await.unwrap();
    socket
}

pub async fn send(socket: &mut Socket, data: Value) {
    socket.send(Message::text(data.to_string())).await.unwrap();
}

pub async fn read_timeout(socket: &mut Socket, timeout: Duration) -> Value {
    let frame = tokio::time::timeout(timeout, socket.next())
        .await
        .unwrap_or_else(|_| panic!("no frame within {timeout:?}"))
        .expect("the socket closed")
        .expect("a frame");
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

pub async fn ask_with_timeout(socket: &mut Socket, mut request: Value, timeout: Duration) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    request["requestId"] = json!(id);
    send(socket, json!({"type":"session","message":request})).await;
    loop {
        let message = read_timeout(socket, timeout).await;
        if message.pointer("/message/payload/requestId") == Some(&json!(id)) {
            return message["message"].clone();
        }
    }
}

pub fn install(dir: &Path, name: &str, script: &str) {
    let cli = dir.join(name);
    fs::write(&cli, script).unwrap();
    fs::set_permissions(cli, fs::Permissions::from_mode(0o700)).unwrap();
}
