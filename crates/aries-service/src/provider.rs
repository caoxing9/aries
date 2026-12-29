pub(crate) mod acp;
pub(crate) mod antigravity;
pub(crate) mod claude;
pub(crate) mod codex;
pub(crate) mod compaction;
pub(crate) mod complete;
pub(crate) mod contract;
pub(crate) mod diff;
pub(crate) mod dsh;
pub(crate) mod elicitation;
pub(crate) mod gemini;
pub(crate) mod grok;
pub(crate) mod install;
pub(crate) mod registry;
pub(crate) mod runtime;

pub use crate::policy::{AccessPolicy, OrchestrationPolicy};
pub use contract::*;
pub use registry::*;
pub use runtime::failure::*;
#[cfg(test)]
pub use runtime::replay::earlier;

pub(crate) use runtime::{
    discovery::*,
    input::*,
    mcp::*,
    process::{Process, line, send},
    turn::*,
};

use serde_json::{Value, json};
use std::io;
use tokio::sync::mpsc;

pub fn start<F>(
    mut start: Start,
    experiments: crate::experiments::LiveExperiments,
    extra_env: F,
    outdated: crate::models::watch::Outdated,
    emit: Emit,
) -> (mpsc::UnboundedSender<Command>, tokio::task::JoinHandle<()>)
where
    F: std::future::Future<Output = Vec<(String, String)>> + 'static,
{
    let (commands, inbox) = mpsc::unbounded_channel();
    let task = tokio::task::spawn_local(async move {
        for (name, value) in extra_env.await {
            match start.env.iter_mut().find(|(key, _)| *key == name) {
                Some(entry) => entry.1 = value,
                None => start.env.push((name, value)),
            }
        }
        match ProviderFamily::parse(start.family) {
            Some(ProviderFamily::Codex) => codex::run(start, experiments, inbox, emit).await,
            Some(ProviderFamily::Gemini | ProviderFamily::Grok | ProviderFamily::Dsh) => {
                acp::run(start, experiments, inbox, emit, outdated).await
            }
            Some(ProviderFamily::Antigravity) => {
                antigravity::run(start, inbox, emit, outdated).await
            }
            Some(ProviderFamily::Claude) => claude::run(start, experiments, inbox, emit).await,
            None => {
                let mut emit = emit;
                emit(Event::Idle(Outcome::failed(format!(
                    "Unknown provider family: {}",
                    start.family
                ))));
            }
        }
    });
    (commands, task)
}

pub async fn commands(
    family: &str,
    settings: &Value,
    cwd: &str,
    outdated: &crate::models::watch::Outdated,
) -> io::Result<(Value, bool)> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Claude) => claude::commands(settings, cwd)
            .await
            .map(|list| (list, true)),
        Some(ProviderFamily::Codex) => codex::commands(settings, cwd).await,
        Some(ProviderFamily::Antigravity) => antigravity::commands(settings, cwd, outdated)
            .await
            .map(|list| (list, true)),
        Some(ProviderFamily::Gemini | ProviderFamily::Grok | ProviderFamily::Dsh) | None => {
            Ok((json!([]), true))
        }
    }
}

#[cfg(test)]
mod tests;
