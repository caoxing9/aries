use super::super::{Process, ProviderFamily, antigravity, codex, grok, runtime::rpc::RpcClient};
use serde_json::{Value, json};
use std::{
    future::Future,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    time::Duration,
};
use tokio::sync::mpsc::UnboundedSender;

#[derive(Clone)]
pub(crate) struct LoginPending(antigravity::Pending);

impl LoginPending {
    pub(crate) fn is_code_login(&self) -> bool {
        matches!(self.0, antigravity::Pending::Code { .. })
    }
}

pub(crate) enum LoginReply {
    Code(String),
    Forwarded,
}

pub(crate) async fn submit_login_reply(
    pending: &LoginPending,
    pasted: &str,
) -> Result<LoginReply, String> {
    let answer = antigravity::reply_for(&pending.0, pasted)?;
    match pending.0 {
        antigravity::Pending::Code { .. } => Ok(LoginReply::Code(answer)),
        antigravity::Pending::Loopback { .. } => {
            antigravity::forward(&answer).await?;
            Ok(LoginReply::Forwarded)
        }
    }
}

pub(crate) struct StartedLogin {
    pub started: Value,
    pub pending: Option<LoginPending>,
    pub submit: Option<UnboundedSender<String>>,
    pub done: Pin<Box<dyn Future<Output = Result<(), String>>>>,
}

pub(crate) async fn start_login(
    family: &str,
    settings: &Value,
    device: bool,
) -> Result<StartedLogin, String> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Codex) => {
            let (started, done) = codex::login(settings, device)
                .await
                .map_err(|error| error.to_string())?;
            Ok(StartedLogin {
                started,
                pending: None,
                submit: None,
                done: Box::pin(done),
            })
        }
        Some(ProviderFamily::Antigravity) => {
            let (started, pending, submit, done) = antigravity::login(settings)
                .await
                .map_err(|error| error.to_string())?;
            Ok(StartedLogin {
                started,
                pending: pending.map(LoginPending),
                submit,
                done,
            })
        }
        Some(ProviderFamily::Grok) => {
            let (started, done) = grok::login(settings)
                .await
                .map_err(|error| error.to_string())?;
            Ok(StartedLogin {
                started,
                pending: None,
                submit: None,
                done: Box::pin(done),
            })
        }
        _ => Err(format!("{family} does not sign in from here")),
    }
}

pub(crate) async fn logout(family: &str, settings: &Value) -> Result<(), String> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => antigravity::logout(settings).await,
        Some(ProviderFamily::Grok) => grok::logout(settings).await,
        _ => Err(format!("{family} does not sign out from here")),
    }
}

pub(crate) fn is_logged_in(family: &str, settings: &Value) -> bool {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => antigravity::auth_status(settings)["loggedIn"] == true,
        _ => false,
    }
}

pub(crate) fn antigravity_method(settings: &Value) -> &'static str {
    antigravity::method(settings)
}

pub(crate) fn antigravity_home(settings: &Value) -> Option<PathBuf> {
    antigravity::home(settings)
}

pub(crate) fn antigravity_read_auth_state(home: &Path, expected_method: &str) -> Option<String> {
    antigravity::read_auth_state(home, expected_method)
}

pub(crate) fn antigravity_removed_env() -> &'static [&'static str] {
    antigravity::REMOVED
}

pub(crate) async fn check_grok_cli(grok: &Path, settings: &Value) -> io::Result<()> {
    grok::check(grok, settings).await
}

pub(crate) fn grok_acp_initialize() -> Value {
    grok::initialize()
}

pub(crate) async fn grok_billing(grok: &Path, command: tokio::process::Command) -> Option<Value> {
    let process = Process::from_command("grok", grok.to_path_buf(), command).ok()?;
    let mut rpc = RpcClient::new(process, "Grok Build");
    let exchange = async {
        let init = rpc.call("initialize", grok_acp_initialize()).await.ok()?;
        if init.is_null() {
            return None;
        }
        let result = rpc.call("_x.ai/billing", json!({})).await.ok()?;
        (!result.is_null()).then_some(result)
    };
    tokio::time::timeout(Duration::from_secs(25), exchange)
        .await
        .ok()?
}
