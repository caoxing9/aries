use super::process::{self, Process};
use serde_json::{Value, json};
use std::{collections::HashMap, io};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RpcError {
    pub code: i64,
    pub message: String,
}

pub(crate) struct JsonRpc<S> {
    process: Option<Process>,
    next: u64,
    sent: HashMap<u64, S>,
}

impl<S> JsonRpc<S> {
    pub(crate) fn new() -> Self {
        Self {
            process: None,
            next: 0,
            sent: HashMap::new(),
        }
    }

    pub(crate) fn attach(&mut self, process: Process) {
        self.process = Some(process);
    }

    pub(crate) fn process(&self) -> Option<&Process> {
        self.process.as_ref()
    }

    pub(crate) fn take_process(&mut self) -> Option<Process> {
        self.process.take()
    }

    pub(crate) fn is_alive(&self) -> bool {
        self.process.is_some()
    }

    pub(crate) fn reset(&mut self) {
        self.process = None;
        self.sent.clear();
    }

    pub(crate) async fn next_line(&mut self) -> Option<String> {
        process::line(&mut self.process).await
    }

    pub(crate) async fn send(&mut self, message: &Value) -> io::Result<()> {
        process::send(&mut self.process, message).await
    }

    pub(crate) async fn request(&mut self, method: &str, params: Value, tag: S) -> io::Result<u64> {
        self.next += 1;
        let id = self.next;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await?;
        self.sent.insert(id, tag);
        Ok(id)
    }

    pub(crate) async fn notify(&mut self, method: &str, params: Value) -> io::Result<()> {
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    pub(crate) async fn respond(&mut self, id: &Value, result: Value) -> io::Result<()> {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await
    }

    pub(crate) async fn refuse_unsupported(&mut self, id: &Value, message: &str) -> io::Result<()> {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": message,
            },
        }))
        .await
    }

    pub(crate) fn take_sent(&mut self, id: u64) -> Option<S> {
        self.sent.remove(&id)
    }

    pub(crate) fn retain_sent(&mut self, f: impl FnMut(&u64, &mut S) -> bool) {
        self.sent.retain(f);
    }

    pub(crate) async fn call_with<F>(
        &mut self,
        method: &str,
        params: Value,
        cli_name: &str,
        mut on_notification: F,
    ) -> io::Result<Result<Value, RpcError>>
    where
        F: FnMut(&Value),
    {
        if self.process.is_none() {
            return Err(io::Error::other(format!("{cli_name} stopped")));
        }
        self.next += 1;
        let id = self.next;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await?;
        loop {
            let Some(line) = self.next_line().await else {
                let why = match self.process.take() {
                    Some(process) => process.ended().await,
                    None => "no exit status".to_owned(),
                };
                return Err(io::Error::other(format!("{cli_name} stopped ({why})")));
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["id"] == id && message["method"].is_null() {
                return Ok(match message.get("error") {
                    Some(error) if !error.is_null() => Err(RpcError {
                        code: error["code"].as_i64().unwrap_or(0),
                        message: error["message"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| error.to_string()),
                    }),
                    _ => Ok(message["result"].clone()),
                });
            }
            if message["method"].is_string() && !message["id"].is_null() {
                self.refuse_unsupported(&message["id"], "Not supported during initialization")
                    .await?;
                continue;
            }
            if message["method"].is_string() {
                on_notification(&message);
            }
        }
    }
}

pub(crate) struct RpcClient {
    rpc: JsonRpc<()>,
    cli_name: &'static str,
}

impl RpcClient {
    pub(crate) fn new(process: Process, cli_name: &'static str) -> Self {
        let mut rpc = JsonRpc::new();
        rpc.attach(process);
        Self { rpc, cli_name }
    }

    pub(crate) fn process(&self) -> Option<&Process> {
        self.rpc.process()
    }

    pub(crate) async fn call_result(
        &mut self,
        method: &str,
        params: Value,
    ) -> io::Result<Result<Value, RpcError>> {
        self.rpc
            .call_with(method, params, self.cli_name, |_| {})
            .await
    }

    pub(crate) async fn call(&mut self, method: &str, params: Value) -> io::Result<Value> {
        self.call_result(method, params)
            .await?
            .map_err(|error| io::Error::other(error.message))
    }
}
