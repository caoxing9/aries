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
description: Cross-provider multi-model collaboration via Aries (`aries_orch` MCP tool or local `aries` CLI). Prefer your provider's own native subagent, swarm, or workflow tools for same-provider parallel work; use Aries ONLY when collaborating across different providers, models, or accounts.
---

Prefer this provider's own native subagent, swarm, or workflow tools for intra-provider parallel work. Use Aries orchestration when a task benefits from collaborating with another provider, model, or account (second opinions, independent cross-checks, complementary capabilities, or cross-provider parallel tracks).

Use the `aries_orch` MCP tool when available, or fall back to the local `aries` CLI (`ARIES_AGENT_TOKEN` is already set in your environment):

- Discover ready providers, models, capabilities, and cached quota dynamically:
  MCP: `aries_orch` with `{"action": "targets"}`
  CLI: `aries delegate --list [--json]`
- Delegate asynchronously (never blocks; results arrive automatically in a coalesced follow-up turn for both `worker` and `reviewer` roles). Specify an explicit target (`provider` or `provider:model`) OR declarative routing (`route:different_provider`, `route:different_family`, `route:prefer_quota`, or a `route` object with `strategy`, `preferQuota`, `requireCapabilities`, `excludeProviders`, and opt-in `fallback`):
  MCP: `aries_orch` with `{"action": "delegate", "to": "<target|route:different_family+prefer_quota>", "route": {"strategy": "different_family", "preferQuota": true}, "prompt": "...", "role": "worker|reviewer", "isolation": "readonly|isolated|worktree|shared", "group": "<id>", "label": "<name>", "effort": "<level>"}`
  CLI:
  `aries delegate (--to <provider|provider:model> | --route different_provider|different_family|any) [--prefer-quota] [--require CAP] [--fallback SPEC1,SPEC2] [--role worker|reviewer] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|diff] [--attach FILE] [--notify|--no-notify] [--group <id>] [--label <name>] [--effort <level>] <<'EOF'`
  `<focused instructions>`
  `EOF`
  `effort` / `--effort` sets the worker's reasoning strength: one of the ids the target model's `efforts` lists in `targets`, passed as listed; left out, the worker runs at the model's default. Each id is its own level, lowest to highest typically `low`, `medium`, `high`, `xhigh` (extra high), `max`, `ultra`: never swap one for another (`high` is not `xhigh`, `xhigh` is not `max`), and when the user names a level ("high", "高"), pass that one.
- Inspect, follow up, read diffs/artifacts, apply/cleanup worktrees, or stop workers:
  MCP: `aries_orch` with `action: "status" | "send" | "read" | "diff" | "artifacts" | "apply" | "cleanup" | "cancel"`
  CLI:
  `aries worker status [id...]`
  `aries worker send <id> <<'EOF' ... EOF`
  `aries worker read <id> [--tail 20] [--full]`
  `aries worker diff <id> [--json]`
  `aries worker artifacts <id> [--path <rel>] [--json]`
  `aries worker apply <id> [--keep-worktree] [--path <rel>...] [--overwrite] [--json]`
  `aries worker cleanup <id> [--force] [--json]`
  `aries worker cancel <id>`
  Prefer `aries_orch` `action: "apply"` (or `aries worker apply <id>`) over manual `git diff | git apply` so Aries tracks applied state and removes temporary worktrees cleanly.
- Share, update, or remove durable notes, reports, verdicts, or files on the conversation's Shared Notes board (zero truncation):
  MCP: `aries_orch` with `{"action": "board", "op": "list"|"read"|"publish"|"update"|"delete", "itemId": "...", "title": "...", "kind": "note|file|diff|verdict", "prompt": "<content>", "path": "<sourcePath>"}`
  CLI:
  `aries board list [--json]`
  `aries board read <itemId> [--json]`
  `aries board publish --title "<title>" [--kind note|file|diff|verdict] [--summary "..."] [--file <path>] [content...]`
  `aries board update <itemId> [--title "<title>"] [--summary "..."] [content...]`
  `aries board delete <itemId> | --all`

Defaults: `reviewer` runs `shared-readonly` (inspects the workspace safely without modifying files); `worker` defaults to `isolated` — an isolated git `worktree` inside git repositories (starting from a dirty-tree snapshot when uncommitted changes exist), or an isolated per-worker output directory (`isolated-dir`) in non-git folders so multiple workers can write concurrently without conflict. Never poll in a loop — finish your turn and wait for Aries to deliver coalesced worker results.
"#;

const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-orchestration",
  "description": "Cross-provider multi-model collaboration via Aries (aries_orch MCP tool and local aries CLI).",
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
mod context;
mod handlers_async;
pub(crate) mod handlers_sync;
pub(crate) mod lifecycle;
pub(crate) mod mcp;
mod router;
#[cfg(test)]
mod tests;

pub(crate) use board::{
    board_dir, board_runs_dir, board_shared_dir, board_shared_dir_if_exists, remove_board_for_root,
    remove_board_shared_only, remove_isolated_run_dir,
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
    AgentIndex, has_active_notifying_subtree, is_collaboration_stopped, is_notifying_worker,
    maybe_flush_inbox, on_dismiss_collaboration, on_finished, on_human_message, on_parent_archive,
    on_parent_cancel, on_permission_settled, reconcile_inboxes, teardown_automation_children,
    workers_under,
};
pub use mcp::run_mcp_stdio;
pub(crate) use router::{list_targets, resolve_route, resolve_target};

#[allow(unused_imports)]
use board::*;
#[allow(unused_imports)]
use context::*;
#[allow(unused_imports)]
use lifecycle::*;
#[allow(unused_imports)]
use mcp::*;
#[allow(unused_imports)]
use router::*;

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
            aries_home: Some(home.to_path_buf()),
            memory: crate::memory::enabled(&config),
            // Asking about a tool: no server is started from here.
            browser: None,
            computer: None,
        },
    };
    let is_acp = matches!(family, "antigravity" | "grok" | "gemini");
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
    let mcp_file = root.join(".mcp.json");
    if fs::read_to_string(&manifest_file).ok().as_deref() != Some(CLAUDE_PLUGIN_MANIFEST) {
        fs::create_dir_all(&manifest_dir).ok()?;
        fs::write(&manifest_file, CLAUDE_PLUGIN_MANIFEST).ok()?;
    }
    if fs::read_to_string(&skill_file).ok().as_deref() != Some(SKILL_CONTENT) {
        fs::create_dir_all(&skill_dir).ok()?;
        fs::write(&skill_file, SKILL_CONTENT).ok()?;
    }
    let aries_bin = {
        let candidate = home.join("bin").join("aries");
        #[cfg(unix)]
        {
            candidate
        }
        #[cfg(not(unix))]
        {
            if candidate.is_file() {
                candidate
            } else {
                std::env::current_exe().unwrap_or(candidate)
            }
        }
    };
    let mcp_content = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "aries_orch": {
                    "command": aries_bin.display().to_string(),
                    "args": ["mcp-orch", "--home", home.display().to_string()],
                }
            }
        }))
        .ok()?
    );
    if fs::read_to_string(&mcp_file).ok().as_deref() != Some(mcp_content.as_str()) {
        fs::create_dir_all(&root).ok()?;
        fs::write(&mcp_file, &mcp_content).ok()?;
    }
    Some(root)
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
        "Aries cross-provider orchestration (`{}`): Prefer this provider's native subagent/swarm/workflow tools for same-provider parallel work. When the user mentions or asks for another provider/model (e.g. `@codex`, natural language), OR when a task benefits from collaborating with another provider, model, or account (second opinion, cross-check, or cross-provider parallel work), read that file and delegate directly via the `aries_orch` MCP tool (or `aries delegate` / `aries worker` CLI). Discover targets dynamically via `targets` / `aries delegate --list`.{}",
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
        obj.remove("pendingHandoff");
        obj.remove("forkFrom");
        obj.remove("forkFallbackContext");
        obj.remove("workerInstructions");
        obj.remove("timeoutBaseAt");
        obj.remove("subtreeStopped");
        obj.remove("limitTries");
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
    if orch_disabled {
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
    if let Ok(cfg) = crate::config::read(&host.home) {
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
