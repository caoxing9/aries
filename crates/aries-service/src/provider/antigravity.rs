mod asks;
mod auth;
mod catalog;
mod ephemeral;
mod mcp;
mod oauth;
mod profile;
mod session;
mod sessions;
mod subagents;
mod swarm;
mod tools;
mod turn;

pub use auth::{login, logout, refresh_models};
pub use catalog::commands;
pub use mcp::{list_mcp_servers, mutate_mcp_server};
pub use session::run;
pub use sessions::{list_sessions, load_session};

pub(crate) use catalog::{discover_agents, features, features_with_agents, models, plan};
pub(crate) use oauth::{Pending, forward, reply_for};
#[cfg(test)]
pub(crate) use profile::AUTH_STATE_FILE;
pub(crate) use profile::{
    APP_DATA, DEFAULT_HOME, HOME_VAR, PROGRAM, REMOVED, auth_status, home, method, read_auth_state,
};

pub(super) use profile::sanitized_settings;

#[cfg(test)]
use super::{Command, Emit, Event, FailureKind, Outcome, Start};
#[cfg(test)]
use asks::{
    PendingAsks, ask_question_items, elicitation_content, elicitation_form, format_question_reply,
};
#[cfg(test)]
use catalog::{Choice, offered_models, offered_plan, record_probe_options, save_models, save_plan};
#[cfg(test)]
use mcp::{session_mcp_servers, session_mcp_servers_for};
#[cfg(test)]
use oauth::{code_sign_in_link, sign_in_link};
#[cfg(all(test, unix))]
use profile::link_user_config;
#[cfg(test)]
use profile::{RunDir, environment, forget_account, profile_settings, save_auth_state, supported};
#[cfg(test)]
use serde_json::{Value, json};
#[cfg(test)]
use session::{AcpTransport, Antigravity};
#[cfg(test)]
use sessions::SessionReplay;
#[cfg(test)]
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
#[cfg(test)]
use subagents::SubagentTracker;
#[cfg(test)]
use tools::ToolTracker;
#[cfg(test)]
use turn::{
    SessionChoices, TurnState, agent_mode, answered, fallback_prompt_prefix,
    resume_fallback_prompt_prefix, session_open_params,
};

#[cfg(test)]
mod tests;
