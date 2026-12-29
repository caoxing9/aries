pub(crate) mod engine;
pub(crate) mod open;
pub(crate) mod wire;

#[cfg(test)]
pub(super) use wire::tool_request;
pub(super) use wire::{evaluate_acp, merge_call_update, row};

use super::{Command, Emit, Event, Outcome, ProviderFamily, Start};
use tokio::sync::mpsc::UnboundedReceiver;

pub async fn run(
    start: Start,
    experiments: crate::experiments::LiveExperiments,
    inbox: UnboundedReceiver<Command>,
    emit: Emit,
    outdated: crate::models::watch::Outdated,
) {
    match ProviderFamily::parse(start.family) {
        Some(ProviderFamily::Gemini) => {
            engine::AcpEngine::run(
                start,
                experiments,
                inbox,
                emit,
                outdated,
                super::gemini::GeminiHooks::new(),
            )
            .await;
        }
        Some(ProviderFamily::Grok) => {
            engine::AcpEngine::run(
                start,
                experiments,
                inbox,
                emit,
                outdated,
                super::grok::GrokHooks::new(),
            )
            .await;
        }
        Some(ProviderFamily::Dsh) => {
            engine::AcpEngine::run(
                start,
                experiments,
                inbox,
                emit,
                outdated,
                super::dsh::DshHooks::new(),
            )
            .await;
        }
        _ => {
            let mut emit = emit;
            emit(Event::Idle(Outcome::failed(format!(
                "Unsupported ACP provider family: {}",
                start.family
            ))));
        }
    }
}

#[cfg(test)]
mod tests;
