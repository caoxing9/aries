pub(crate) mod approvals;

use crate::{platform::gatekeeper, provider::update};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(crate) const NOT_OPENED_YET: &str =
    "macOS asks before this version first runs: start a chat with it to see its limits";

pub(crate) fn system_asks_first(program: &Path) -> bool {
    cfg!(target_os = "macos")
        && gatekeeper::opening(&update::launched_program(program))
            == gatekeeper::Opening::AwaitsApproval
}

pub(crate) fn unattended_executable(family: &str, settings: &Value) -> Option<PathBuf> {
    super::discovery::executable(family, settings).filter(|program| !system_asks_first(program))
}

pub(crate) fn version_without_opening(program: &Path) -> Option<String> {
    update::cask_version(&update::launched_program(program))
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
