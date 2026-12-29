use super::super::{Process, acp::wire::initialize_params};
use super::profile::{
    APP_DATA, LINK_LINE, LINK_MARK, NOT_SIGNED_IN, REMOVED, RunDir, environment, home, method,
    prepare, private, sanitized_settings, supported,
};
use serde_json::{Value, json};
use std::{io, path::PathBuf, time::Duration};

pub(super) struct EphemeralAcp {
    pub(super) process: Option<Process>,
    _run: RunDir,
    pub(super) home: PathBuf,
    pub(super) method: &'static str,
    pub(super) link: Option<String>,
    next_id: u64,
    fail_on_link: bool,
}

impl EphemeralAcp {
    pub(super) async fn start_unchecked(
        settings: &Value,
        cwd: &str,
        client_caps: Option<Value>,
        timeout: Duration,
        timeout_message: &str,
    ) -> io::Result<(Self, Value)> {
        let home = home(settings).ok_or_else(|| io::Error::other("No folder for Antigravity"))?;
        let method = method(settings);
        let browser = prepare(&home, settings, method)?;
        let run = home.join("runs").join(crate::state::id());
        std::fs::create_dir_all(&run)?;
        private(&run, 0o700)?;
        let run_guard = RunDir(Some(run.clone()));
        let given = environment(&home, &run, &browser, method);
        let env: Vec<(&str, &str)> = given
            .iter()
            .map(|(n, v)| (n.as_str(), v.as_str()))
            .collect();
        let args: Vec<String> = [
            "acp",
            "--gemini-dir",
            &home.display().to_string(),
            "--app-data-dir",
            APP_DATA,
        ]
        .map(str::to_owned)
        .into();
        let clean = sanitized_settings(settings, method);
        let process = Some(Process::spawn_without(
            "antigravity",
            &clean,
            cwd,
            &args,
            &env,
            REMOVED,
        )?);
        let mut acp = Self {
            process,
            _run: run_guard,
            home,
            method,
            link: None,
            next_id: 0,
            fail_on_link: false,
        };
        let init_id = acp
            .send_request("initialize", initialize_params(client_caps))
            .await?;
        let started = tokio::time::timeout(timeout, acp.answer_with_updates(init_id, |_| {}))
            .await
            .map_err(|_| io::Error::other(timeout_message))??
            .map_err(|(_, said)| io::Error::other(said))?;
        Ok((acp, started))
    }

    pub(super) async fn start(
        settings: &Value,
        cwd: &str,
        client_caps: Option<Value>,
        timeout: Duration,
    ) -> io::Result<(Self, Value)> {
        let (acp, started) = Self::start_unchecked(
            settings,
            cwd,
            client_caps,
            timeout,
            "Antigravity did not start in time",
        )
        .await?;
        let version = started["agentInfo"]["version"].as_str().unwrap_or_default();
        if !supported(version) {
            return Err(io::Error::other(format!(
                "Antigravity CLI {version} is not one Aries runs: update it to 1.5.1 or later (brew upgrade --cask antigravity-cli, or agy update)"
            )));
        }
        Ok((acp, started))
    }

    pub(super) fn fail_on_sign_in_link(&mut self) {
        self.fail_on_link = true;
    }

    pub(super) async fn send_request(&mut self, method: &str, params: Value) -> io::Result<u64> {
        self.next_id += 1;
        let id = self.next_id;
        let process = self
            .process
            .as_mut()
            .ok_or_else(|| io::Error::other("Antigravity stopped"))?;
        process
            .send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await?;
        Ok(id)
    }

    pub(super) async fn authenticate(&mut self) -> io::Result<Result<Value, (i64, String)>> {
        self.request("authenticate", json!({"methodId": self.method}))
            .await
    }

    pub(super) async fn request(
        &mut self,
        method: &str,
        params: Value,
    ) -> io::Result<Result<Value, (i64, String)>> {
        self.request_with_updates(method, params, |_| {}).await
    }

    pub(super) async fn request_with_updates<F>(
        &mut self,
        method: &str,
        params: Value,
        on_update: F,
    ) -> io::Result<Result<Value, (i64, String)>>
    where
        F: FnMut(&Value),
    {
        let id = self.send_request(method, params).await?;
        self.answer_with_updates(id, on_update).await
    }

    pub(super) async fn answer_with_updates<F>(
        &mut self,
        id: u64,
        mut on_update: F,
    ) -> io::Result<Result<Value, (i64, String)>>
    where
        F: FnMut(&Value),
    {
        if self.fail_on_link && self.link.is_some() {
            return Err(io::Error::other(NOT_SIGNED_IN));
        }
        loop {
            let tick = tokio::time::sleep(Duration::from_millis(250));
            tokio::select! {
                line = super::super::line(&mut self.process) => {
                    let Some(line) = line else {
                        let why = match self.process.take() {
                            Some(p) => p.ended().await,
                            None => String::new(),
                        };
                        return Err(io::Error::other(format!("Antigravity stopped ({why})")));
                    };
                    let Ok(message) = serde_json::from_str::<Value>(&line) else {
                        if let Some(url) = line.trim().strip_prefix(LINK_LINE.trim_end()) {
                            self.link.get_or_insert_with(|| url.trim().to_owned());
                        }
                        if self.fail_on_link && line.contains("https://accounts.google.com/") {
                            return Err(io::Error::other(NOT_SIGNED_IN));
                        }
                        continue;
                    };
                    if message["method"] == "session/update" && message["id"].is_null() {
                        on_update(&message["params"]);
                    }
                    if message["id"].as_u64() == Some(id) && message["method"].is_null() {
                        return Ok(match message.get("error") {
                            Some(error) if !error.is_null() => Err((
                                error["code"].as_i64().unwrap_or_default(),
                                error["message"].as_str().unwrap_or("failed").to_owned(),
                            )),
                            _ => Ok(message["result"].clone()),
                        });
                    }
                    if !message["method"].is_null() && !message["id"].is_null() {
                        let refused = json!({
                            "jsonrpc": "2.0",
                            "id": message["id"],
                            "error": {"code": -32601, "message": "Not supported while signing in"},
                        });
                        if let Some(p) = self.process.as_mut() {
                            p.send(&refused).await?;
                        }
                    }
                }
                _ = tick => {}
            }
            if self.link.is_none()
                && let Some(p) = self.process.as_ref()
            {
                self.link = p.find_stderr(|line| {
                    line.strip_prefix(LINK_MARK)
                        .map(|url| url.trim().to_owned())
                        .filter(|url| !url.is_empty())
                });
            }
            if self.fail_on_link && self.link.is_some() {
                return Err(io::Error::other(NOT_SIGNED_IN));
            }
        }
    }

    pub(super) async fn close_session(&mut self, session_id: &str) {
        if self.process.is_some() {
            let _ = self
                .send_request("session/close", json!({"sessionId": session_id}))
                .await;
        }
    }
}
