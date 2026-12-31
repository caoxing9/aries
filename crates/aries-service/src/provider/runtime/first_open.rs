pub(crate) mod approvals;

use crate::{
    platform::gatekeeper,
    provider::{Emit, Event, FailureKind, Outcome, update},
};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(crate) const NOT_OPENED_YET: &str =
    "macOS asks before this version first runs: start a chat with it to see its limits";

const NOT_ALLOWED: &str = "macOS was not allowed to open this agent's command. \
     Send the message again and choose Open when macOS asks";

pub(crate) fn system_asks_first(program: &Path) -> bool {
    cfg!(target_os = "macos")
        && gatekeeper::opening(&update::launched_program(program))
            == gatekeeper::Opening::AwaitsApproval
}

pub(crate) fn unattended_executable(family: &str, settings: &Value) -> Option<PathBuf> {
    super::discovery::executable(family, settings).filter(|program| !system_asks_first(program))
}

pub(crate) fn awaits_first_open(family: &str, settings: &Value) -> bool {
    super::discovery::executable(family, settings)
        .is_some_and(|program| system_asks_first(&program))
}

pub(crate) fn explaining_a_refused_open(
    family: &'static str,
    settings: Value,
    mut emit: Emit,
) -> Emit {
    Box::new(move |event| {
        let refused = matches!(event, Event::Idle(Outcome::Failed { .. }))
            && awaits_first_open(family, &settings);
        emit(if refused {
            Event::Idle(Outcome::failed_with(FailureKind::Fatal, NOT_ALLOWED))
        } else {
            event
        });
    })
}

pub(crate) fn version_without_opening(program: &Path) -> Option<String> {
    update::cask_version(&update::launched_program(program))
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
