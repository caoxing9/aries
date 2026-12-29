mod cli;
mod protocol;
mod session;
mod tasks;

pub use cli::commands;
pub(crate) use cli::{refresh_models, with_skills_marked};
pub(crate) use protocol::{answered_named, detail, said};
pub use session::run;

#[cfg(test)]
pub(crate) use protocol::answered;

#[cfg(test)]
use super::{
    Start,
    diff::{self, clip},
};
#[cfg(all(test, unix))]
use cli::MODELS_WAIT;
#[cfg(test)]
use cli::{build_cli_args, effective_cli_mode};
#[cfg(test)]
use protocol::{answers, elicitation_params, granted_key};
#[cfg(test)]
use serde_json::{Value, json};
#[cfg(test)]
use tasks::TaskTracker;

#[cfg(test)]
mod tests;
