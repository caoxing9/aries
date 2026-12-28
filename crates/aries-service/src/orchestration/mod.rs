//! Lightweight cross-provider agent orchestration:
//! - Unified `lineage` on ordinary persisted `Agent` records (no parallel state machine)
//! - Seamless in-place provider handoff (`segments` + `handoff` timeline item) and clean-thread fork
//! - Supervised workers (`shared-readonly` for review/`/btw`, isolated `worktree` by default for writes)
//! - Coalesced parent Inbox with Cohort Barrier (`wakeGroupId`), Defer-not-Skip, `REVERSE_CHAT_FORBIDDEN`,
//!   causal depth cap, circuit breaker, unforgeable host envelopes, and whole-tree stop barrier.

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

/// Maximum causal delegation depth before requiring human continuation.
pub const MAX_DEPTH: u8 = 4;
/// Maximum workers allowed in one parallel wake group.
pub const MAX_WORKERS_PER_GROUP: usize = 4;
/// Consecutive failed delegated workers before tripping the parent circuit breaker.
pub const MAX_CONSECUTIVE_FAILURES: u64 = 3;
/// Maximum queued inbox deliveries retained per parent to bound state.json growth.
pub const MAX_INBOX_PER_PARENT: usize = 64;
/// Default character budget for a structured handoff brief.
pub const HANDOFF_BUDGET_CHARS: usize = 12_000;
/// Default per-worker inactivity timeout (30 minutes) to prevent cohort barrier deadlocks.
/// Set `config["orchestration"]["workerTimeoutSecs"]` to `0` to disable.
pub const DEFAULT_WORKER_TIMEOUT_SECS: u64 = 1_800;
/// Maximum durable items retained per collaboration board to bound state.json growth.
pub const MAX_BOARD_ITEMS: usize = 200;
/// Maximum inline UTF-8 content size accepted by `agent.board.publish.request` (2 MiB).
const MAX_BOARD_CONTENT_BYTES: usize = 2 * 1024 * 1024;
/// Maximum file size copied from a caller's workspace into the shared board (8 MiB).
const MAX_BOARD_SOURCE_BYTES: usize = 8 * 1024 * 1024;
/// Default byte cap when reading board items or worker artifact previews (64 KiB).
const DEFAULT_PREVIEW_MAX_BYTES: usize = 64 * 1024;
/// Maximum byte cap allowed when reading board items or worker artifact previews (256 KiB).
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
/// Maximum number of attachments allowed on a single `agent.worker.spawn.request` `context`.
const MAX_CONTEXT_ATTACHMENTS: usize = 16;
/// Maximum bytes read per attached file or board item in spawn `context`.
const MAX_ATTACHED_FILE_BYTES: usize = 16 * 1024;
/// Maximum chars per attached message excerpt in spawn `context`.
const MAX_ATTACHED_MESSAGE_CHARS: usize = 12_000;
/// Maximum combined chars for composed `forkFallbackContext`.
const MAX_CONTEXT_TOTAL_CHARS: usize = 36_000;

const SKILL_CONTENT: &str = r#"---
name: aries-orchestration
description: Cross-provider collaboration via Aries (`aries_orch` MCP tool or local `aries` CLI). Use only when the user asks for another provider, model, or account, or when an independent cross-provider review or clearly separable parallel track is worth it; same-provider parallel work uses your provider's native subagent, swarm, or workflow tools.
---

When to delegate:
- The user asks for another collaborator (`@codex`, "ask Gemini to review", "use gpt-x at high"): do it with the provider, model, effort, and role/isolation they asked for. If the user says not to delegate, don't.
- Ordinary chat, merely mentioning or discussing a model, and small or simple changes: handle them yourself.
- Delegate on your own only when the gain is clear: an independent review or cross-check, or well-separated work that can run in parallel. One focused delegation beats many.
- Same-provider parallel work: use your provider's native tools, not Aries.

How to delegate well:
- The service already owns provider and model discovery. Never write Python, shell, or config-parsing code to discover them. Call `aries_orch` with `action: "targets"` when you need the current list, or omit `to` on `action: "delegate"` and let the service choose a ready provider from another family.
- Write a self-contained prompt and share no more than the task needs. What a worker is given besides your prompt:
  - `worker` with no `context`: nothing.
  - `reviewer` with no `context`: also your current uncommitted diff. Right for reviewing your code changes; for a read-only independent opinion or consultation, pass `context: "clean"` so your changes are not shared.
  - `context`: `clean` (prompt only), `brief` (summary of this conversation), `diff` (current changes), `attach` (with `path`). The worker can still read the workspace it runs in.
- Respect intent: review or read-only requests use `role: "reviewer"` (read-only); writers default to an isolated worktree. Never widen permissions beyond what the user allowed.
- Accounts marked `allowAutoRoute: false` in `targets` are reserved for the user: you cannot pick them (by id, label, `provider:model`, model name, or fallback). If the user asks for one, do not hand the task to another provider or account instead; tell them to start their message with `@<account>` to address it directly.
- You own the outcome: check worker results, summarize them, and close worktree deliverables cleanly.
  - For agent-managed workers with unapplied worktree or isolated-dir changes: inspect via `diff`/`artifacts`/`read` and call `apply` before telling the user changes are done.
  - For user-owned workers (`managedBy: "user"`): do not call `apply`; summarize their findings and changes so the user can review and apply.
- Never write shell `sleep`/polling loops (`while ... aries worker status`). Either end your turn so notifying worker results arrive automatically, or call blocking `wait` (`action: "wait"` / `aries worker wait`) when you need the result in the same turn. Follow each tool response's `next` field and watch for `[Aries Inbox]` mid-turn notifications of completed siblings.

`aries_orch` MCP tool (or the `aries` CLI; `ARIES_AGENT_TOKEN` is already set):

- Targets: `{"action": "targets"}` — providers, models (`efforts`), capabilities, quota, `allowAutoRoute`.
  CLI: `aries delegate --list [--json]`
- Preview a target without starting anything: `{"action": "route", "to": "...", "route": {...}}` (same fields as delegate; same answer delegate would get).
- Delegate (async): `{"action": "delegate", "to": "<provider|provider:model|route:different_family+prefer_quota>", "route": {"strategy": "any|different_provider|different_family", "preferQuota": true, "requireCapabilities": [], "excludeProviders": [], "fallback": []}, "prompt": "...", "role": "worker|reviewer", "isolation": "readonly|isolated|worktree|shared", "context": "clean|brief|diff|attach", "path": "<file or board:itemId to attach>", "notifyParent": true, "group": "<id>", "label": "<name>", "effort": "<level>"}`
  `notifyParent` defaults to `true` (results come back to you automatically after your turn ends). With `false` nothing is delivered back: use it only for work whose result you will not report, and don't promise the user its result. Fallbacks are opt-in and never reach manual-only accounts.
  CLI: `aries delegate [--to <target> | --route different_provider|different_family|any] [--prefer-quota] [--require CAP] [--fallback SPEC1,SPEC2] [--role worker|reviewer] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|diff] [--attach FILE|board:ID]... [--notify|--no-notify] [--group <id>] [--label <name>] [--effort <level>] <<'EOF'`
  `<focused instructions>`
  `EOF`
  `effort` / `--effort` sets the worker's reasoning strength: one of the ids the target model's `efforts` lists in `targets`, passed as listed; left out, the worker runs at the model's default. Each id is its own level, lowest to highest typically `low`, `medium`, `high`, `xhigh` (extra high), `max`, `ultra`: never swap one for another (`high` is not `xhigh`, `xhigh` is not `max`), and when the user names a level ("high", "高"), pass that one.
- Workers: `action: "status" | "wait" | "send" | "read" | "diff" | "artifacts" | "apply" | "cleanup" | "cancel"` with `workerId`.
  - `wait` blocks without polling until targeted worker(s) (optional `workerId`, `workerIds`, `group`, `all: false`) settle or pause for human approval, returns full turn results + `diffStat`/`artifacts`/`toolSummary`, and consumes their inbox deliveries so you are not double-woken. If `waitingOnHuman` is non-empty, tell the user what needs approval and end your turn.
  - `send` accepts `mode` / `deliveryMode`: `"queue" | "steer" | "interrupt"` (`queue` default safely runs behind an active turn; `steer` redirects supported live turns; `interrupt` cancels the active turn first). Sending to a finished or cleaned worker reopens it and reports back automatically.
  - `read` accepts `offset` (character offset for truncated replies) and `full: true`, and returns execution evidence (`toolSummary`, `diffStat`, `artifacts`, `lastFailure`).
  - `status` returns compact operational state (`phase`, live `activity`, `waitingOnHuman`, `lastFailure`, `queuedFollowups`, `unreadCompleted`, `next`).
  CLI: `aries worker status [id...]`, `aries worker wait [id...] [--group <g>] [--any] [--json]`, `aries worker send <id> [--mode queue|steer|interrupt] <<'EOF' ... EOF`, `aries worker read <id> [--tail 20] [--offset N] [--full]`, `aries worker diff <id> [--json]`, `aries worker artifacts <id> [--path <rel>] [--json]`, `aries worker apply <id> [--keep-worktree] [--path <rel>...] [--overwrite] [--json]`, `aries worker cleanup <id> [--force] [--json]`, `aries worker cancel <id>`
  Use `apply` rather than `git diff | git apply` so Aries tracks applied state and removes worktrees.
- Shared Notes board: `{"action": "board", "op": "list|read|publish|update|delete", "itemId": "...", "title": "...", "kind": "note|file|diff|verdict", "prompt": "<content>", "path": "<sourcePath>"}`
  CLI: `aries board list|read <itemId>|publish --title "<t>" [--kind K] [--summary S] [--file P] [content...]|update <itemId> [...]|delete <itemId>|--all`

Defaults: `reviewer` runs `shared-readonly`; `worker` runs in an isolated git `worktree` (from a dirty-tree snapshot when needed), or an isolated output dir (`isolated-dir`) outside git.
"#;

const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-orchestration",
  "description": "Cross-provider multi-model collaboration via Aries (aries_orch MCP tool and local aries CLI).",
  "version": "1.0.0"
}
"#;

const CLAUDE_MESSAGES_MANIFEST: &str = r#"{
  "name": "aries-messages",
  "description": "Messages to the other Aries conversations the user mentions.",
  "version": "1.0.0"
}
"#;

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

mod board;
pub(crate) mod brief;
mod context;
pub(crate) mod delivery;
pub(crate) mod execution;
mod followup;
mod handlers_async;
pub(crate) mod handlers_sync;
pub(crate) mod inbox;
pub(crate) mod lifecycle;
pub(crate) mod mcp;
pub(crate) mod operation;
mod router;
pub(crate) mod stuck;
#[cfg(test)]
mod tests;

pub(crate) use board::{
    board_dir, board_runs_dir, board_shared_dir, board_shared_dir_if_exists, remove_dirs_blocking,
    remove_isolated_run_dir_async, take_board_for_root, take_board_shared_only,
};
#[cfg(test)]
pub(crate) use board::{
    copy_isolated_dir_artifacts, list_all_run_dir_relative_paths,
    list_all_run_dir_relative_paths_checked,
};
pub(crate) use context::build_handoff_brief;
pub(crate) use handlers_async::handle_async;
pub(crate) use handlers_sync::handle_sync;
pub(crate) use lifecycle::{
    AgentIndex, active_workers_compaction_summary, has_active_notifying_subtree,
    is_collaboration_stopped, is_notifying_worker, maybe_flush_inbox, on_dismiss_collaboration,
    on_finished, on_human_message, on_parent_archive, on_parent_cancel, on_permission_asked,
    on_permission_settled, reconcile_inboxes, refresh_unapplied_direct_workers,
    teardown_automation_children, workers_under,
};
pub use mcp::{MESSAGES_ONLY, run_mcp_stdio};
pub(crate) use router::{list_targets, resolve_route, resolve_target};

/// Resolves the unified [`provider::AccessPolicy`] for `agent` from its
/// persisted `lineage` and `currentModeId`.
pub(crate) fn access_policy_for(
    home: &Path,
    config: &Value,
    state: &State,
    agent: &Value,
) -> provider::AccessPolicy {
    let Some(lineage) = agent.get("lineage").filter(|v| v.is_object()) else {
        return provider::AccessPolicy::Standard;
    };
    let is_supervised = lineage["visibility"].as_str() == Some("supervised")
        && lineage["role"].as_str() != Some("handoff")
        && agent["parentAgentId"].as_str().is_some();
    if !is_supervised {
        return provider::AccessPolicy::Standard;
    }
    let agent_id = agent["id"].as_str().unwrap_or_default();
    let isolation = lineage["isolation"].as_str().unwrap_or_default();
    let board_shared = (!agent_id.is_empty())
        .then(|| board_shared_dir_if_exists(home, state, agent_id))
        .flatten();
    let parent_cwd = agent["parentAgentId"]
        .as_str()
        .and_then(|pid| state.agents.get(pid))
        .and_then(|p| p["cwd"].as_str())
        .filter(|s| !s.is_empty());
    let prov = agent["provider"].as_str().unwrap_or_default();
    let fam = provider::family(prov, &config["providers"][prov]).unwrap_or(prov);
    let mode = agent["currentModeId"].as_str().unwrap_or_default();
    let autonomous = provider::mode_rank(fam, mode) >= 2;
    match isolation {
        "shared-readonly" => provider::AccessPolicy::ReadOnly,
        "worktree" => {
            let Some(wt_dir) = lineage["worktreeDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))
            else {
                return provider::AccessPolicy::Standard;
            };
            let workspace_dir = lineage["workspaceDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| lineage["repoRoot"].as_str().filter(|s| !s.is_empty()))
                .or(parent_cwd)
                .unwrap_or(wt_dir)
                .to_owned();
            let git_dir = lineage["worktreeGitDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| provider::policy::resolve_worktree_git_dir(wt_dir));
            provider::AccessPolicy::IsolatedDir {
                run_dir: wt_dir.to_owned(),
                workspace_dir,
                board_shared_dir: board_shared,
                git_dir,
                autonomous,
            }
        }
        "isolated-dir" => {
            let Some(run_dir) = lineage["runDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))
            else {
                return provider::AccessPolicy::Standard;
            };
            let workspace_dir = lineage["workspaceDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or(parent_cwd)
                .unwrap_or(run_dir)
                .to_owned();
            provider::AccessPolicy::IsolatedDir {
                run_dir: run_dir.to_owned(),
                workspace_dir,
                board_shared_dir: board_shared,
                git_dir: None,
                autonomous,
            }
        }
        "shared-rw" => {
            let Some(ws_dir) = agent["cwd"].as_str().filter(|s| !s.is_empty()) else {
                return provider::AccessPolicy::Standard;
            };
            provider::AccessPolicy::SharedWorkspace {
                workspace_dir: ws_dir.to_owned(),
            }
        }
        _ => provider::AccessPolicy::Standard,
    }
}

/// Host-level safety-net permission policy evaluator delegating directly to the
/// unified [`provider::policy`] engine (all 5 provider adapters evaluate the
/// exact same policy at the source before emitting `Event::Asked`).
pub(crate) fn auto_answer_permission(
    host: &Host,
    agent_id: &str,
    request: &Value,
) -> Option<Value> {
    auto_answer_permission_in(&host.home, &host.state, agent_id, request)
}

fn auto_answer_permission_in(
    home: &Path,
    state: &State,
    agent_id: &str,
    request: &Value,
) -> Option<Value> {
    let agent = state.agents.get(agent_id)?;
    let config = crate::config::read(home).unwrap_or(Value::Null);
    let prov = agent["provider"].as_str().unwrap_or_default();
    let family = provider::family(prov, &config["providers"][prov]).unwrap_or("claude");
    let mode = agent["currentModeId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
    let additional_directories = agent["additionalDirectories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let start = provider::Start {
        family,
        cwd,
        settings: Value::Null,
        session: None,
        model: None,
        thinking: None,
        mode,
        cost: 0.0,
        env: Vec::new(),
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories,
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy: access_policy_for(home, &config, state, agent),
        orchestration: provider::OrchestrationContext {
            can_orchestrate: can_orchestrate_in(Some(home), state, agent_id),
            can_message: can_message_in(Some(home), state, agent_id),
            aries_home: Some(home.to_path_buf()),
            memory: crate::memory::enabled(&config),
            todo: crate::todo::enabled(&config),
            // Asking about a tool: no server is started from here.
            computer: None,
            skydive: None,
            borrowed: agent["cwd"]
                .as_str()
                .is_some_and(|cwd| crate::borrow::of_cwd(home, cwd).is_some()),
        },
    };
    let is_acp = provider::uses_acp_permission_protocol(family);
    provider::policy::evaluate_asked(&start, request, is_acp).to_response()
}

/// Ensures the on-demand orchestration skill file exists under `<home>/skills/aries-orchestration/SKILL.md`.
pub(crate) fn ensure_skill(home: &Path) {
    let dir = home.join("skills").join("aries-orchestration");
    let file = dir.join("SKILL.md");
    if fs::read_to_string(&file).ok().as_deref() == Some(SKILL_CONTENT) {
        return;
    }
    if fs::create_dir_all(&dir).is_ok() {
        let _ = fs::write(&file, SKILL_CONTENT);
    }
}

/// Ensures a minimal Claude Code `--plugin-dir` bundle exists under
/// `<home>/orchestration-plugin` so Claude discovers `aries-orchestration`
/// natively as an on-demand skill and attaches the host-managed `aries_orch`
/// stdio MCP server via `.mcp.json` with zero extra system-prompt bloat.
pub(crate) fn ensure_claude_plugin(home: &Path) -> Option<std::path::PathBuf> {
    let root = home.join("orchestration-plugin");
    let manifest_dir = root.join(".claude-plugin");
    let manifest_file = manifest_dir.join("plugin.json");
    let skill_dir = root.join("skills").join("aries-orchestration");
    let skill_file = skill_dir.join("SKILL.md");
    if fs::read_to_string(&manifest_file).ok().as_deref() != Some(CLAUDE_PLUGIN_MANIFEST) {
        fs::create_dir_all(&manifest_dir).ok()?;
        fs::write(&manifest_file, CLAUDE_PLUGIN_MANIFEST).ok()?;
    }
    if fs::read_to_string(&skill_file).ok().as_deref() != Some(SKILL_CONTENT) {
        fs::create_dir_all(&skill_dir).ok()?;
        fs::write(&skill_file, SKILL_CONTENT).ok()?;
    }
    write_plugin_mcp(home, &root, &[])?;
    Some(root)
}

/// The bundle a Claude session gets instead while cross-provider collaboration
/// is off: the tool for messages to mentioned conversations, and no skill.
pub(crate) fn ensure_claude_messages_plugin(home: &Path) -> Option<std::path::PathBuf> {
    let root = home.join("messages-plugin");
    let manifest_dir = root.join(".claude-plugin");
    let manifest_file = manifest_dir.join("plugin.json");
    if fs::read_to_string(&manifest_file).ok().as_deref() != Some(CLAUDE_MESSAGES_MANIFEST) {
        fs::create_dir_all(&manifest_dir).ok()?;
        fs::write(&manifest_file, CLAUDE_MESSAGES_MANIFEST).ok()?;
    }
    write_plugin_mcp(home, &root, &[MESSAGES_ONLY])?;
    Some(root)
}

/// Writes a plugin's `.mcp.json` with the `aries_orch` server, run with `flags`.
fn write_plugin_mcp(home: &Path, root: &Path, flags: &[&str]) -> Option<()> {
    let home_str = home.display().to_string();
    let mut args = vec!["mcp-orch", "--home", home_str.as_str()];
    args.extend(flags);
    let content = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "aries_orch": {
                    "command": provider::aries_bin(home).display().to_string(),
                    "args": args,
                }
            }
        }))
        .ok()?
    );
    let file = root.join(".mcp.json");
    if fs::read_to_string(&file).ok().as_deref() != Some(content.as_str()) {
        fs::create_dir_all(root).ok()?;
        fs::write(&file, &content).ok()?;
    }
    Some(())
}

/// Whether cross-provider orchestration is enabled globally in `config.json`.
pub(crate) fn orchestration_enabled(config: &Value) -> bool {
    config
        .pointer("/orchestration/enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// Whether `agent_id` is eligible to delegate child workers (not read-only
/// reviewer/side-chat, enabled globally and by any owning automation's
/// orchestration policy, and below its effective causal depth cap).
pub(crate) fn can_orchestrate_in(home: Option<&Path>, state: &State, agent_id: &str) -> bool {
    if let Some(home) = home
        && let Ok(cfg) = crate::config::read(home)
        && !orchestration_enabled(&cfg)
    {
        return false;
    }
    can_message_in(home, state, agent_id)
}

/// Whether `agent_id` may write to the conversations the user mentions to it:
/// as `can_orchestrate_in`, whether or not cross-provider collaboration is on.
pub(crate) fn can_message_in(home: Option<&Path>, state: &State, agent_id: &str) -> bool {
    let max_depth = match crate::schedule::orchestration_policy_in(home, state, agent_id) {
        Some(policy) => {
            if !policy.allow_orchestration || policy.max_workers == 0 {
                return false;
            }
            policy.max_depth.min(MAX_DEPTH)
        }
        None => MAX_DEPTH,
    };
    if depth_of(state, agent_id) >= max_depth {
        return false;
    }
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    let role = agent.pointer("/lineage/role").and_then(Value::as_str);
    let isolation = agent.pointer("/lineage/isolation").and_then(Value::as_str);
    !matches!(role, Some("side" | "reviewer")) && isolation != Some("shared-readonly")
}

#[cfg(test)]
pub(crate) fn can_orchestrate(state: &State, agent_id: &str) -> bool {
    can_orchestrate_in(None, state, agent_id)
}

/// Ready, signed-in, auto-routable provider IDs from `config` (for `--to` discovery).
pub(crate) fn ready_provider_ids(config: &Value) -> Vec<String> {
    provider::snapshot(config)["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| {
            e["enabled"] == true
                && e["status"] == "ready"
                && e["signedIn"] == true
                && e["allowAutoRoute"] != false
        })
        .filter_map(|e| e["provider"].as_str().map(str::to_owned))
        .collect()
}

fn ready_provider_hints(config: &Value) -> Vec<String> {
    provider::snapshot(config)["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| {
            e["enabled"] == true
                && e["status"] == "ready"
                && e["signedIn"] == true
                && e["allowAutoRoute"] != false
        })
        .filter_map(|e| {
            let id = e["provider"].as_str()?;
            let note = e["orchestrationNote"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            Some(match note {
                Some(n) => format!("{id} ({})", truncate_chars(n, 60)),
                None => id.to_owned(),
            })
        })
        .collect()
}

/// Compact, cache-stable skill pointer appended to non-Claude providers' system
/// instructions so they discover `aries delegate` on demand without bloating
/// every turn's prompt.
pub(crate) fn system_prompt_hint(
    home: &Path,
    config: &Value,
    state: &State,
    agent_id: &str,
) -> Option<String> {
    if !orchestration_enabled(config) || !can_orchestrate_in(Some(home), state, agent_id) {
        return None;
    }
    ensure_skill(home);
    let skill_path = home
        .join("skills")
        .join("aries-orchestration")
        .join("SKILL.md");
    let providers = ready_provider_hints(config);
    let targets = if providers.is_empty() {
        String::new()
    } else {
        format!(" Ready providers: {}.", providers.join(", "))
    };
    Some(format!(
        "Aries cross-provider collaboration (`{}`): when the user asks for another provider, model, or account (e.g. `@codex`), or an independent cross-provider review or clearly separable parallel track is worth it, read that file and use the `aries_orch` MCP tool (or `aries delegate` / `aries worker`). `delegate` and `send` are async: finish your turn so results arrive automatically or use blocking `wait` when you need results in-turn; follow each tool response's `next` field, apply verified agent-managed worktree changes before reporting done, and never poll or sleep. The service already knows the providers and models, so never write a discovery script. Use `targets` for a list, or delegate without `to` for an automatic different-family route. Handle ordinary chat, mere mentions of a model, and simple changes yourself; respect a request not to delegate; use native subagent/swarm/workflow tools for same-provider work.{}",
        skill_path.display(),
        targets
    ))
}

/// Ensures `agent` has a persistent, host-only opaque token for `aries` CLI delegation.
pub(crate) fn ensure_agent_token(agent: &mut Value) -> String {
    if let Some(existing) = agent["agentToken"].as_str().filter(|s| !s.is_empty()) {
        return existing.to_owned();
    }
    let token = id();
    agent["agentToken"] = json!(token);
    token
}

/// Strips host-private fields before publishing an agent record to clients.
pub(crate) fn strip_internal_fields(agent: &mut Value) {
    if let Some(obj) = agent.as_object_mut() {
        obj.remove("agentToken");
        obj.remove("memoryToken");
        obj.remove("todoToken");
        obj.remove("folderToken");
        obj.remove("pendingHandoff");
        obj.remove("forkFrom");
        obj.remove("forkFallbackContext");
        obj.remove("reviewScope");
        obj.remove("workerInstructions");
        obj.remove("timeoutBaseAt");
        obj.remove("subtreeStopped");
        obj.remove("limitTries");
        obj.remove("peerReturn");
        obj.remove("peerRounds");
        obj.remove("peerInbox");
        if let Some(execution) = obj.get_mut("execution").and_then(Value::as_object_mut) {
            execution.remove("returnRoute");
        }
    }
}

/// Builds process environment variables for an agent session, combining automation
/// env (`schedule::environment`) with orchestration token & `<home>/bin` on `PATH`.
pub(crate) fn environment(host: &mut Host, agent_id: &str) -> Vec<(String, String)> {
    let global_disabled = crate::config::read(&host.home)
        .ok()
        .is_some_and(|cfg| !orchestration_enabled(&cfg));
    let orch_disabled = global_disabled
        || crate::schedule::orchestration_policy_in(Some(&host.home), &host.state, agent_id)
            .is_some_and(|p| !p.allow_orchestration);
    if !orch_disabled {
        ensure_skill(&host.home);
    }
    let mut env = {
        let Some(agent) = host.state.agents.get(agent_id) else {
            return Vec::new();
        };
        crate::schedule::environment(host, agent)
    };
    // The token also carries messages to mentioned conversations, which work
    // with cross-provider collaboration off.
    if orch_disabled && !can_message_in(Some(&host.home), &host.state, agent_id) {
        return env;
    }
    let token = {
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return env;
        };
        let existed = agent["agentToken"].as_str().is_some_and(|s| !s.is_empty());
        let tok = ensure_agent_token(agent);
        if !existed {
            let _ = host.persist();
        }
        tok
    };
    let set_var = |env: &mut Vec<(String, String)>, key: &str, val: String| {
        if let Some((_, existing)) = env.iter_mut().find(|(k, _)| k == key) {
            *existing = val;
        } else {
            env.push((key.to_owned(), val));
        }
    };
    set_var(&mut env, "ARIES_AGENT_TOKEN", token);
    set_var(&mut env, "ARIES_AGENT_ID", agent_id.to_owned());
    set_var(
        &mut env,
        "ARIES_SERVICE_HOME",
        host.home.display().to_string(),
    );
    if !orch_disabled && let Ok(cfg) = crate::config::read(&host.home) {
        let ready = ready_provider_ids(&cfg);
        if !ready.is_empty() {
            set_var(&mut env, "ARIES_READY_PROVIDERS", ready.join(","));
        }
    }
    let bin = host.home.join("bin").display().to_string();
    let current_path = env
        .iter()
        .find(|(k, _)| k == "PATH")
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
    let has_bin = current_path.split(':').any(|part| part == bin);
    if !has_bin {
        let joined = if current_path.is_empty() {
            bin
        } else {
            format!("{bin}:{current_path}")
        };
        set_var(&mut env, "PATH", joined);
    }
    env
}

/// Root conversation id for `agent_id` (cycle-safe, unbounded chain depth).
pub(crate) fn root_of(state: &State, agent_id: &str) -> String {
    let mut cur = agent_id.to_owned();
    let mut visited = std::collections::HashSet::new();
    while visited.insert(cur.clone()) {
        let Some(record) = state.agents.get(&cur) else {
            break;
        };
        if let Some(root) = record
            .pointer("/lineage/rootAgentId")
            .and_then(Value::as_str)
            && !root.is_empty()
        {
            return root.to_owned();
        }
        if let Some(parent) = record["parentAgentId"]
            .as_str()
            .or_else(|| {
                record
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            })
            .filter(|p| !p.is_empty() && *p != cur)
        {
            cur = parent.to_owned();
            continue;
        }
        break;
    }
    cur
}

/// Causal delegation depth of `agent_id` (0 for user-started conversations; cycle-safe).
pub(crate) fn depth_of(state: &State, agent_id: &str) -> u8 {
    if let Some(d) = state
        .agents
        .get(agent_id)
        .and_then(|a| a.pointer("/lineage/depth"))
        .and_then(Value::as_u64)
    {
        return d.min(255) as u8;
    }
    let mut depth: u8 = 0;
    let mut cur = agent_id.to_owned();
    let mut visited = std::collections::HashSet::new();
    while visited.insert(cur.clone()) {
        let Some(parent) = state
            .agents
            .get(&cur)
            .and_then(|a| {
                a["parentAgentId"]
                    .as_str()
                    .or_else(|| a.pointer("/lineage/parentAgentId").and_then(Value::as_str))
            })
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        depth = depth.saturating_add(1);
        cur = parent.to_owned();
    }
    depth
}

/// Checks if `candidate_ancestor` is an ancestor of `agent_id` (or equal), cycle-safe with no depth cap.
pub(crate) fn is_ancestor(state: &State, agent_id: &str, candidate_ancestor: &str) -> bool {
    let mut cur = agent_id;
    let mut visited = std::collections::HashSet::new();
    while visited.insert(cur) {
        if cur == candidate_ancestor {
            return true;
        }
        let Some(parent) = state
            .agents
            .get(cur)
            .and_then(|a| {
                a["parentAgentId"]
                    .as_str()
                    .or_else(|| a.pointer("/lineage/parentAgentId").and_then(Value::as_str))
            })
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        cur = parent;
    }
    false
}

/// Finds the active (non-archived) agent owning `token`.
fn agent_by_token(state: &State, token: &str) -> Result<String, String> {
    if token.trim().is_empty() {
        return Err("Missing agent token".into());
    }
    state
        .agents
        .iter()
        .find(|(_, a)| a["archivedAt"].is_null() && a["agentToken"].as_str() == Some(token))
        .map(|(id, _)| id.clone())
        .ok_or_else(|| "Unknown or inactive agent token".into())
}
