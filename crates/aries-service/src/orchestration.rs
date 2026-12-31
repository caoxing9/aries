mod access;
mod board;
pub(crate) mod brief;
mod context;
mod delivery;
mod delivery_finish;
pub(crate) mod execution;
mod followup;
mod hosted;
mod inbox;
mod limits;
pub(crate) use limits::{Limits, paused_after_failures};
mod mcp;
mod operation;
mod reconcile;
mod router;
mod rpc;
mod settlement;
mod stuck;
mod teardown;
#[cfg(test)]
mod tests;
mod timeouts;
mod tree;
mod turn_subagents;
mod wake;
mod wiring;

use crate::{
    git,
    host::{self, Host, Shared},
    provider::{self, FailureKind, Outcome},
    state::{State, id},
};
use serde_json::{Value, json};
use std::{cmp::Reverse, fs, path::Path};

pub const DEFAULT_MAX_DEPTH: u8 = 4;
pub const DEFAULT_MAX_WORKERS_PER_GROUP: usize = 4;
pub const DEFAULT_MAX_CONSECUTIVE_FAILURES: u64 = 3;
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
pub(crate) use context::{build_handoff_brief, context_brief};
pub(crate) use delivery_finish::{on_permission_asked, on_permission_settled};
#[cfg(test)]
pub(crate) use mcp::mcp_tools;
pub use mcp::{MESSAGES_ONLY, run_mcp_stdio};
pub(crate) use mcp::{
    OrchMcpCall, OrchMcpQualifier, OrchMcpTool, ParsedOrchMcpCall, parse_orch_mcp_call,
};
pub(crate) use operation::fail_active_operations_on_restart;
pub(crate) use reconcile::{on_human_message, reconcile_inboxes};
pub(crate) use router::list_targets;
#[cfg(test)]
pub(crate) use router::resolve_target;
pub(crate) use rpc::{handle_async, handle_sync, handles_async};
pub(crate) use settlement::{on_finished, refresh_unapplied_direct_workers};
pub(crate) use teardown::{
    on_dismiss_collaboration, on_parent_archive, on_parent_cancel, teardown_automation_children,
};
#[cfg(test)]
pub(crate) use tree::depth_of;
pub(crate) use tree::{
    AgentIndex, active_workers_compaction_summary, agent_by_token, has_active_notifying_subtree,
    is_ancestor, is_collaboration_stopped, is_notifying_worker, root_of, workers_under,
};
#[cfg(test)]
pub(crate) use turn_subagents::{
    DockCrownMode, LiveSubagentsProjection, TurnSubagent, TurnSubagentKind, TurnSubagentOrigin,
    TurnSubagentStatus, TurnSubagentsGroup,
};
pub(crate) use turn_subagents::{
    SubagentDockPhase, TurnSubagentsSnapshot, filter_snapshot_for_seq_range,
    has_turn_subagents_signal, project_turn_subagents,
};
pub(crate) use wake::maybe_flush_inbox;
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
