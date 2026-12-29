mod cli;
mod protocol;
mod session;
mod tasks;

pub use cli::commands;
pub(crate) use cli::{
    background_sessions, refresh_models, stop_background_session, with_skills_marked,
};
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
use cli::{InFlightList, MODELS_WAIT, background_sessions_with, stop_background_session_with};
#[cfg(test)]
use cli::{build_cli_args, effective_cli_mode, is_valid_session_id, parse_background_sessions};
#[cfg(test)]
use protocol::{answers, elicitation_params, granted_key};
#[cfg(test)]
use serde_json::{Value, json};
#[cfg(test)]
use tasks::TaskTracker;

#[cfg(test)]
mod tests;
