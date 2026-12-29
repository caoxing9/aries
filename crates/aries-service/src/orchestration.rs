mod access;
mod board;
pub(crate) mod brief;
mod context;
pub(crate) mod delivery;
pub(crate) mod execution;
mod followup;
mod handlers_async;
pub(crate) mod inbox;
pub(crate) mod lifecycle;
pub(crate) mod mcp;
pub(crate) mod operation;
mod router;
mod rpc;
pub(crate) mod stuck;
#[cfg(test)]
mod tests;
mod tree;
mod wiring;

use crate::{
    git,
    host::{self, Host, Shared, envelope},
    provider::{self, FailureKind, Outcome},
    state::{State, id},
};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    fs,
    path::Path,
    time::{Duration, Instant},
};

pub const MAX_DEPTH: u8 = 4;
pub const MAX_WORKERS_PER_GROUP: usize = 4;
pub const MAX_CONSECUTIVE_FAILURES: u64 = 3;
pub const MAX_INBOX_PER_PARENT: usize = 64;
pub const HANDOFF_BUDGET_CHARS: usize = 12_000;
pub const DEFAULT_WORKER_TIMEOUT_SECS: u64 = 1_800;
pub const MAX_BOARD_ITEMS: usize = 200;

const MAX_BOARD_CONTENT_BYTES: usize = 2 * 1024 * 1024;
const MAX_BOARD_SOURCE_BYTES: usize = 8 * 1024 * 1024;
const DEFAULT_PREVIEW_MAX_BYTES: usize = 64 * 1024;
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_CONTEXT_ATTACHMENTS: usize = 16;
const MAX_ATTACHED_FILE_BYTES: usize = 16 * 1024;
const MAX_ATTACHED_MESSAGE_CHARS: usize = 12_000;
const MAX_CONTEXT_TOTAL_CHARS: usize = 36_000;

#[cfg(test)]
use access::auto_answer_permission_in;
pub(crate) use access::{access_policy_for, auto_answer_permission};
pub(crate) use board::{
    board_dir, board_runs_dir, board_shared_dir, board_shared_dir_if_exists, remove_dirs_blocking,
    remove_isolated_run_dir_async, take_board_for_root, take_board_shared_only,
};
#[cfg(test)]
pub(crate) use board::{
    copy_isolated_dir_artifacts, list_all_run_dir_relative_paths,
    list_all_run_dir_relative_paths_checked, shared_entry_name,
};
pub(crate) use context::build_handoff_brief;
pub(crate) use handlers_async::handle_async;
pub(crate) use lifecycle::{
    maybe_flush_inbox, on_dismiss_collaboration, on_finished, on_human_message, on_parent_archive,
    on_parent_cancel, on_permission_asked, on_permission_settled, reconcile_inboxes,
    refresh_unapplied_direct_workers, teardown_automation_children,
};
pub use mcp::{MESSAGES_ONLY, run_mcp_stdio};
pub(crate) use router::{list_targets, resolve_target};
pub(crate) use rpc::handle_sync;
pub(crate) use tree::{
    AgentIndex, active_workers_compaction_summary, agent_by_token, depth_of,
    has_active_notifying_subtree, is_ancestor, is_collaboration_stopped, is_notifying_worker,
    root_of, workers_under,
};
#[cfg(test)]
use wiring::SKILL_CONTENT;
pub(crate) use wiring::{
    can_message_in, can_orchestrate_in, ensure_claude_messages_plugin, ensure_claude_plugin,
    environment, orchestration_enabled, strip_internal_fields, system_prompt_hint,
};
#[cfg(test)]
pub(crate) use wiring::{can_orchestrate, ready_provider_ids};

fn now() -> Value {
    json!(chrono::Utc::now().to_rfc3339())
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

fn is_safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}
