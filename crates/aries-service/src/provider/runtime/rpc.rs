use super::process::{self, Process};
use serde_json::{Value, json};
use std::io;

pub(crate) struct RpcClient {
    process: Option<Process>,
    next: u64,
    cli_name: &'static str,
}

impl RpcClient {
    pub(crate) fn new(process: Process, cli_name: &'static str) -> Self {
        Self {
            process: Some(process),
            next: 0,
            cli_name,
        }
    }

    pub(crate) async fn call(&mut self, method: &str, params: Value) -> io::Result<Value> {
        if self.process.is_none() {
            return Err(io::Error::other(format!("{} stopped", self.cli_name)));
        }
        self.next += 1;
        let id = self.next;
        process::send(
            &mut self.process,
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }),
        )
        .await?;
        loop {
            let Some(line) = process::line(&mut self.process).await else {
                let why = match self.process.take() {
                    Some(process) => process.ended().await,
                    None => "no exit status".to_owned(),
                };
                return Err(io::Error::other(format!(
                    "{} stopped ({why})",
                    self.cli_name
                )));
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["method"].is_string() && !message["id"].is_null() {
                process::send(
                    &mut self.process,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": message["id"],
                        "error": {
                            "code": -32601,
                            "message": "This client does not support that request",
                        },
                    }),
                )
                .await?;
                continue;
            }
            if message["id"] == id && message["method"].is_null() {
                if let Some(error) = message.get("error").filter(|e| !e.is_null()) {
                    let detail = error["message"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| error.to_string());
                    return Err(io::Error::other(detail));
                }
                return Ok(message["result"].clone());
            }
        }
    }
}
