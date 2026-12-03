//! Lightweight cross-provider agent orchestration:
//! - Unified `lineage` on ordinary persisted `Agent` records (no parallel state machine)
//! - Seamless in-place provider handoff (`segments` + `handoff` timeline item) and clean-thread fork
//! - Supervised workers (`shared-readonly` for review/`/btw`, isolated `worktree` by default for writes)
//! - Coalesced parent Inbox with Cohort Barrier (`wakeGroupId`), Defer-not-Skip, `REVERSE_CHAT_FORBIDDEN`,
//!   causal depth cap, circuit breaker, unforgeable host envelopes, and whole-tree stop barrier.

use crate::{
    git,
    host::{self, Host, Shared, envelope},
    provider::{self, Outcome},
    state::{State, id},
};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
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

const SKILL_CONTENT: &str = r#"---
name: aries-orchestration
description: Delegate parallel subtasks or cross-provider reviews to another coding agent via the local `aries` CLI. Use ONLY when a task genuinely benefits from independent parallel work or a second-opinion review from another model/provider — never for ordinary single-agent coding.
---

Use the `aries` CLI (already on `PATH` with `ARIES_AGENT_TOKEN` set; available `--to` providers are listed in `ARIES_READY_PROVIDERS`, e.g. `claude`, `codex`, `antigravity`, `grok`, or `provider:model`):

- Delegate asynchronously (never blocks; results arrive automatically in a coalesced follow-up turn):
  `aries delegate --to <provider|provider:model> [--role worker|reviewer] [--isolation readonly|worktree|shared] [--group <id>] [--label <name>] <<'EOF'`
  `<focused instructions>`
  `EOF`
- Inspect, follow up, read, or stop workers:
  `aries worker status [id...]`
  `aries worker send <id> <<'EOF' ... EOF`
  `aries worker read <id> [--tail 20]`
  `aries worker cancel <id>`

Defaults: `reviewer` runs `shared-readonly` (sees uncommitted edits safely); `worker` defaults to an isolated git `worktree` when in a git repo. Never poll in a loop — finish your turn and wait for Aries to deliver coalesced worker results.
"#;

const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-orchestration",
  "description": "Delegate parallel subtasks or cross-provider reviews via the local aries CLI.",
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

/// Host-level deterministic permission policy for orchestration:
/// 1. Parent agents calling Aries's own `aries delegate` / `aries worker ...` CLI
///    are auto-approved (guarded by `ARIES_AGENT_TOKEN`, depth/group caps, and
///    permission ceilings) so orchestration doesn't spam Bash prompts.
/// 2. Supervised read-only workers (`/btw`, `Review with…`, read-only `delegate`):
///    - Auto-deny `ExitPlanMode` and any write/edit tool (hard read-only, zero popup)
///    - Auto-allow structured read/search tools (native provider isolation handles
///      shell/sandboxing: Claude strips write+Bash tools, Codex uses kernel
///      `sandbox = "read-only"` + `approvalPolicy = "never"`, and ACP providers
///      receive parent context + workspace snapshot instead of fragile bash regexes)
/// 3. Supervised `worktree` workers:
///    - Auto-allow structured read/search tools
///    - Auto-allow file edits/writes strictly inside the isolated `worktreeDir`
///      when the worker's permission rank allows edits (`rank >= 2`).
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
    let kind = request["kind"].as_str().unwrap_or_default();
    if kind == "question" {
        return None;
    }
    let agent = state.agents.get(agent_id)?;
    let name = request["name"].as_str().unwrap_or_default();
    let detail = &request["detail"];
    let detail_type = detail["type"].as_str().unwrap_or_default();
    let shell_cmd = detail["command"]
        .as_str()
        .or_else(|| request.pointer("/input/command").and_then(Value::as_str))
        .or_else(|| request.pointer("/input/CommandLine").and_then(Value::as_str));

    // Rule A: allow standalone `aries delegate` / `aries worker` invocations for eligible agents.
    if (detail_type == "shell" || matches!(name, "Bash" | "shell" | "run_command"))
        && shell_cmd.is_some_and(is_safe_aries_orch_cli)
        && can_orchestrate(state, agent_id)
    {
        return Some(json!({"behavior": "allow", "selectedActionId": "allow"}));
    }

    // Rule B applies only to supervised orchestration workers (`/btw`, reviewers, delegated workers).
    let lineage = agent.get("lineage").filter(|v| v.is_object())?;
    let is_supervised = lineage["visibility"].as_str() == Some("supervised")
        && lineage["role"].as_str() != Some("handoff")
        && agent["parentAgentId"].as_str().is_some();
    if !is_supervised {
        return None;
    }

    let isolation = lineage["isolation"].as_str().unwrap_or_default();
    if isolation == "shared-readonly" {
        if kind == "plan" || name == "ExitPlanMode" {
            return Some(json!({
                "behavior": "deny",
                "selectedActionId": "deny",
                "message": "Read-only side/review session: reply directly with your findings in text instead of calling ExitPlanMode."
            }));
        }
        if is_write_tool(name, detail_type) {
            return Some(json!({
                "behavior": "deny",
                "selectedActionId": "deny",
                "message": "Read-only worker: file modifications are not permitted. Inspect and reply without editing files."
            }));
        }
        if is_read_tool(name, detail_type) {
            return Some(json!({"behavior": "allow", "selectedActionId": "allow"}));
        }
        return None;
    }

    if isolation == "worktree" {
        if is_read_tool(name, detail_type) {
            return Some(json!({"behavior": "allow", "selectedActionId": "allow"}));
        }
        if is_write_tool(name, detail_type) {
            let wt_dir = lineage["worktreeDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))?;
            let config = crate::config::read(home).unwrap_or(Value::Null);
            let prov = agent["provider"].as_str().unwrap_or_default();
            let fam = provider::family(prov, &config["providers"][prov]).unwrap_or(prov);
            let rank = provider::mode_rank(fam, agent["currentModeId"].as_str().unwrap_or_default());
            if rank >= 2 {
                let target_path = detail["filePath"]
                    .as_str()
                    .or_else(|| request.pointer("/input/file_path").and_then(Value::as_str))
                    .or_else(|| request.pointer("/input/Path").and_then(Value::as_str))
                    .or_else(|| request.pointer("/input/TargetFile").and_then(Value::as_str))
                    .or_else(|| request.pointer("/input/notebook_path").and_then(Value::as_str));
                let allowed_path = match target_path {
                    Some(p) => path_within_dir(p, wt_dir),
                    // Codex `apply_patch` does not include individual paths in requestApproval;
                    // its sandbox is already pinned to `worktreeDir`.
                    None => name == "apply_patch",
                };
                if allowed_path {
                    return Some(json!({"behavior": "allow", "selectedActionId": "allow"}));
                }
            }
        }
    }

    None
}

fn is_read_tool(name: &str, detail_type: &str) -> bool {
    matches!(detail_type, "read" | "search" | "think")
        || matches!(
            name,
            "Read"
                | "Grep"
                | "Glob"
                | "LS"
                | "ViewFile"
                | "read_file"
                | "view_file"
                | "view_file_outline"
                | "view_code_item"
                | "list_dir"
                | "grep_search"
                | "find_by_name"
        )
}

fn is_write_tool(name: &str, detail_type: &str) -> bool {
    matches!(detail_type, "edit" | "write")
        || matches!(
            name,
            "Edit"
                | "Write"
                | "MultiEdit"
                | "NotebookEdit"
                | "apply_patch"
                | "write_file"
                | "edit_file"
                | "write_to_file"
                | "replace_file_content"
                | "multi_replace_file_content"
        )
}

fn path_within_dir(path: &str, dir: &str) -> bool {
    let p = Path::new(path);
    let base = Path::new(dir);
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    if p.is_absolute() {
        p.starts_with(base)
    } else {
        !path.trim().is_empty()
    }
}

/// Strictly verifies a standalone `aries delegate` or `aries worker` command
/// (optionally using a single-quoted heredoc `<<'EOF' ... EOF` and `>/dev/null`).
fn is_safe_aries_orch_cli(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return false;
    }
    let mut lines = trimmed.lines();
    let header = lines.next().unwrap_or_default().trim();
    let remaining: Vec<&str> = lines.collect();

    // Check optional single-quoted heredoc (`<<'DELIM'`).
    let header_clean = if !remaining.is_empty() {
        let Some(pos) = header.find("<<'") else {
            return false;
        };
        let after = &header[pos + 3..];
        let Some(end_q) = after.find('\'') else {
            return false;
        };
        let delim = &after[..end_q];
        if delim.is_empty() || !delim.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
        let trailing = after[end_q + 1..].trim();
        if !trailing.is_empty() && !is_safe_devnull_redirect(trailing) {
            return false;
        }
        // Final line must be the ONLY closing delimiter (prevents commands injected after an earlier EOF).
        if remaining.last().map(|l| l.trim()) != Some(delim)
            || remaining[..remaining.len() - 1]
                .iter()
                .any(|l| l.trim() == delim)
        {
            return false;
        }
        header[..pos].trim()
    } else {
        header
    };

    // Strip benign trailing `>/dev/null` / `2>&1` redirects from the command line.
    let stripped = strip_devnull_redirects(header_clean);
    if stripped.contains(';')
        || stripped.contains("&&")
        || stripped.contains("||")
        || stripped.contains('|')
        || stripped.contains('`')
        || stripped.contains("$(")
        || stripped.contains('>')
        || stripped.contains('<')
    {
        return false;
    }
    let tokens: Vec<&str> = stripped.split_whitespace().collect();
    matches!(
        tokens.as_slice(),
        ["aries" | "aries-service", "delegate", ..]
            | [
                "aries" | "aries-service",
                "worker",
                "status" | "list" | "read" | "send" | "cancel",
                ..
            ]
    )
}

fn is_safe_devnull_redirect(s: &str) -> bool {
    s.split_whitespace()
        .all(|t| matches!(t, ">/dev/null" | "2>/dev/null" | "2>&1" | "&>/dev/null"))
}

fn strip_devnull_redirects(s: &str) -> String {
    let mut parts: Vec<&str> = s.split_whitespace().collect();
    while let Some(&last) = parts.last() {
        if is_safe_devnull_redirect(last) {
            parts.pop();
        } else {
            break;
        }
    }
    parts.join(" ")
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
/// natively as an on-demand skill with zero extra system-prompt bloat.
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
    Some(root)
}

/// Whether `agent_id` is eligible to delegate child workers (not read-only
/// reviewer/side-chat and below `MAX_DEPTH`).
pub(crate) fn can_orchestrate(state: &State, agent_id: &str) -> bool {
    if depth_of(state, agent_id) >= MAX_DEPTH {
        return false;
    }
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    let role = agent.pointer("/lineage/role").and_then(Value::as_str);
    let isolation = agent.pointer("/lineage/isolation").and_then(Value::as_str);
    !matches!(role, Some("side" | "reviewer")) && isolation != Some("shared-readonly")
}

/// Ready, enabled provider IDs from `config` (for `--to` discovery).
pub(crate) fn ready_provider_ids(config: &Value) -> Vec<String> {
    provider::snapshot(config)["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["enabled"] == true && e["status"] == "ready")
        .filter_map(|e| e["provider"].as_str().map(str::to_owned))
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
    if !can_orchestrate(state, agent_id) {
        return None;
    }
    ensure_skill(home);
    let skill_path = home
        .join("skills")
        .join("aries-orchestration")
        .join("SKILL.md");
    let providers = ready_provider_ids(config);
    let targets = if providers.is_empty() {
        String::new()
    } else {
        format!(" Ready providers: {}.", providers.join(", "))
    };
    Some(format!(
        "Aries orchestration skill (`{}`): ONLY when the user asks for parallel subtasks, cross-provider delegation, or a second-opinion review, read that file first and use the local `aries` CLI (`aries delegate` / `aries worker`). Never invoke it for ordinary single-agent coding.{}",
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
        obj.remove("pendingHandoff");
        obj.remove("forkFrom");
        obj.remove("forkFallbackContext");
        obj.remove("workerInstructions");
    }
}

/// Builds process environment variables for an agent session, combining automation
/// env (`schedule::environment`) with orchestration token & `<home>/bin` on `PATH`.
pub(crate) fn environment(host: &mut Host, agent_id: &str) -> Vec<(String, String)> {
    ensure_skill(&host.home);
    let mut env = {
        let Some(agent) = host.state.agents.get(agent_id) else {
            return Vec::new();
        };
        crate::schedule::environment(host, agent)
    };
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

/// Root conversation id for `agent_id`.
pub(crate) fn root_of(state: &State, agent_id: &str) -> String {
    let mut cur = agent_id.to_owned();
    let mut steps = 0;
    while steps < 16 {
        let Some(record) = state.agents.get(&cur) else {
            break;
        };
        if let Some(root) = record.pointer("/lineage/rootAgentId").and_then(Value::as_str)
            && !root.is_empty()
        {
            return root.to_owned();
        }
        if let Some(parent) = record["parentAgentId"]
            .as_str()
            .or_else(|| record.pointer("/lineage/parentAgentId").and_then(Value::as_str))
            .filter(|p| !p.is_empty() && *p != cur)
        {
            cur = parent.to_owned();
            steps += 1;
            continue;
        }
        break;
    }
    cur
}

/// Causal delegation depth of `agent_id` (0 for user-started conversations).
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
    while depth < 16 {
        let Some(parent) = state
            .agents
            .get(&cur)
            .and_then(|a| a["parentAgentId"].as_str())
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        depth += 1;
        cur = parent.to_owned();
    }
    depth
}

/// Checks if `candidate_ancestor` is an ancestor of `agent_id` (or equal).
fn is_ancestor(state: &State, agent_id: &str, candidate_ancestor: &str) -> bool {
    let mut cur = agent_id.to_owned();
    for _ in 0..16 {
        if cur == candidate_ancestor {
            return true;
        }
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
        cur = parent.to_owned();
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

/// Resolves a target spec (`provider`, `provider:model`, or model name) against `config`.
pub(crate) fn resolve_target(
    config: &Value,
    spec: &str,
) -> Result<(String, &'static str, Option<String>), String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err("Target provider or model is required".into());
    }
    let snapshot = provider::snapshot(config);
    let entries = snapshot["entries"].as_array().cloned().unwrap_or_default();

    let pick_model = |entry: &Value, wanted: Option<&str>| -> Option<String> {
        let models = entry["models"].as_array();
        if let Some(w) = wanted.map(str::trim).filter(|s| !s.is_empty()) {
            let low = w.to_ascii_lowercase();
            if let Some(m) = models.into_iter().flatten().find(|m| {
                m["id"]
                    .as_str()
                    .is_some_and(|id| id.eq_ignore_ascii_case(w))
                    || m["label"]
                        .as_str()
                        .is_some_and(|l| l.eq_ignore_ascii_case(w))
            }) {
                return m["id"].as_str().map(str::to_owned);
            }
            if let Some(m) = models.into_iter().flatten().find(|m| {
                m["id"]
                    .as_str()
                    .is_some_and(|id| id.to_ascii_lowercase().contains(&low))
                    || m["label"]
                        .as_str()
                        .is_some_and(|l| l.to_ascii_lowercase().contains(&low))
            }) {
                return m["id"].as_str().map(str::to_owned);
            }
            return Some(w.to_owned());
        }
        models
            .and_then(|list| {
                list.iter()
                    .find(|m| m["isDefault"] == true)
                    .or_else(|| list.first())
            })
            .and_then(|m| m["id"].as_str())
            .map(str::to_owned)
    };

    if let Some((prov_raw, model_raw)) = spec.split_once(':') {
        let prov = prov_raw.trim();
        let settings = &config["providers"][prov];
        if settings["enabled"] == false {
            return Err(format!("Provider '{prov}' is disabled"));
        }
        let family = provider::family(prov, settings)
            .ok_or_else(|| format!("Unknown provider '{prov}'"))?;
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(prov))
            .cloned()
            .unwrap_or(Value::Null);
        let model = pick_model(&entry, Some(model_raw));
        return Ok((prov.to_owned(), family, model));
    }

    // 1. Direct provider id match
    let settings = &config["providers"][spec];
    if let Some(family) = provider::family(spec, settings) {
        if settings["enabled"] == false {
            return Err(format!("Provider '{spec}' is disabled"));
        }
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(spec))
            .cloned()
            .unwrap_or(Value::Null);
        return Ok((spec.to_owned(), family, pick_model(&entry, None)));
    }

    // 2. Match provider label or model id/label across enabled providers
    let low = spec.to_ascii_lowercase();
    for entry in &entries {
        if entry["enabled"] == false {
            continue;
        }
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(family) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        if entry["label"]
            .as_str()
            .is_some_and(|l| l.eq_ignore_ascii_case(spec))
        {
            return Ok((prov.to_owned(), family, pick_model(entry, None)));
        }
        if let Some(m) = entry["models"].as_array().into_iter().flatten().find(|m| {
            m["id"]
                .as_str()
                .is_some_and(|id| id.to_ascii_lowercase().contains(&low))
                || m["label"]
                    .as_str()
                    .is_some_and(|l| l.to_ascii_lowercase().contains(&low))
        }) {
            return Ok((
                prov.to_owned(),
                family,
                m["id"].as_str().map(str::to_owned),
            ));
        }
    }

    let available: Vec<&str> = entries
        .iter()
        .filter(|e| e["enabled"] != false && e["status"] == "ready")
        .filter_map(|e| e["provider"].as_str())
        .collect();
    Err(format!(
        "Could not resolve target '{spec}'. Ready providers: {}",
        if available.is_empty() {
            "none".to_owned()
        } else {
            available.join(", ")
        }
    ))
}

/// Normalizes isolation strings (`readonly` -> `shared-readonly`, `shared` -> `shared-rw`).
fn normalize_isolation(raw: Option<&str>, role: &str, has_git_head: bool) -> &'static str {
    if matches!(role, "reviewer" | "side") {
        return "shared-readonly";
    }
    match raw.map(str::trim).unwrap_or_default() {
        "readonly" | "read-only" | "shared-readonly" => "shared-readonly",
        "worktree" | "isolated" => "worktree",
        "shared" | "shared-rw" => "shared-rw",
        _ => {
            if has_git_head {
                "worktree"
            } else {
                "shared-rw"
            }
        }
    }
}

/// Generates a compact, human-editable structured handoff brief for `agent_id`.
pub(crate) fn build_handoff_brief(
    host: &mut Host,
    agent_id: &str,
    git_excerpt: Option<&str>,
    limit: usize,
) -> Result<Value, String> {
    build_context_brief_inner(host, agent_id, git_excerpt, limit, true)
}

/// Generates a compact portable parent context brief for `/btw` side chats when
/// native session forking is unavailable (or cross-provider). Includes parent
/// status, latest checklist (`todo`), touched files, recent turns, and a live
/// workspace git snapshot — without prompting the side chat to invoke shell CLIs.
fn build_side_context_brief(
    host: &mut Host,
    agent_id: &str,
    git_snapshot: Option<&str>,
    limit: usize,
) -> Option<String> {
    build_context_brief_inner(host, agent_id, git_snapshot, limit, false)
        .ok()
        .and_then(|v| v["brief"].as_str().map(str::to_owned))
        .filter(|s| !s.trim().is_empty())
}

fn build_context_brief_inner(
    host: &mut Host,
    agent_id: &str,
    git_excerpt: Option<&str>,
    limit: usize,
    handoff_footer: bool,
) -> Result<Value, String> {
    let record = host
        .state
        .agents
        .get(agent_id)
        .ok_or("Unknown agent")?
        .clone();
    let provider_name = record["provider"].as_str().unwrap_or_default().to_owned();
    let model_name = record["model"].as_str().unwrap_or_default().to_owned();
    let title = record["title"].as_str().unwrap_or("Conversation").to_owned();
    let status = record["status"].as_str().unwrap_or("idle").to_owned();
    let timeline = host.timeline(agent_id)?;

    let mut first_user: Option<String> = None;
    let mut turns: Vec<(String, String)> = Vec::new();
    let mut touched: Vec<String> = Vec::new();
    let mut latest_todos: Vec<(String, String)> = Vec::new();
    let mut turn_count: usize = 0;

    for item in timeline.items() {
        match item["type"].as_str() {
            Some("user_message") => {
                let t = item["text"].as_str().unwrap_or_default().trim();
                if t.is_empty() {
                    continue;
                }
                turn_count += 1;
                if first_user.is_none() {
                    first_user = Some(truncate_chars(t, 600));
                }
                turns.push(("User".to_owned(), truncate_chars(t, 1200)));
            }
            Some("assistant_message") => {
                let t = item["text"].as_str().unwrap_or_default().trim();
                if t.is_empty() {
                    continue;
                }
                turns.push(("Assistant".to_owned(), truncate_chars(t, 1800)));
            }
            Some("tool_call") => {
                let dt = item["detail"]["type"].as_str().unwrap_or_default();
                if matches!(dt, "edit" | "write")
                    && let Some(fp) = item["detail"]["filePath"].as_str()
                    && !touched.iter().any(|p| p == fp)
                    && touched.len() < 40
                {
                    touched.push(fp.to_owned());
                }
            }
            Some("todo") => {
                if let Some(items) = item["items"].as_array() {
                    let parsed: Vec<(String, String)> = items
                        .iter()
                        .filter_map(|entry| {
                            let label = entry["text"].as_str()?.trim();
                            if label.is_empty() {
                                return None;
                            }
                            let st = entry["status"]
                                .as_str()
                                .unwrap_or(if entry["completed"] == true { "completed" } else { "pending" });
                            Some((st.to_owned(), truncate_chars(label, 120)))
                        })
                        .take(16)
                        .collect();
                    if !parsed.is_empty() {
                        latest_todos = parsed;
                    }
                }
            }
            _ => {}
        }
    }

    let mut brief = String::new();
    if !handoff_footer {
        brief.push_str(&format!("## Parent Conversation Status\n{status}\n\n"));
    }
    brief.push_str(&format!("## Goal\n{}\n", first_user.unwrap_or(title)));

    if !handoff_footer && !latest_todos.is_empty() {
        brief.push_str("\n## Current Checklist\n");
        for (st, label) in &latest_todos {
            brief.push_str(&format!("- [{st}] {label}\n"));
        }
    }

    if !touched.is_empty() {
        brief.push_str("\n## Files Touched\n");
        for fp in &touched {
            brief.push_str(&format!("- `{fp}`\n"));
        }
    }

    if let Some(excerpt) = git_excerpt.map(str::trim).filter(|s| !s.is_empty()) {
        let heading = if handoff_footer {
            "Uncommitted Workspace Changes"
        } else {
            "Workspace Git Snapshot"
        };
        brief.push_str(&format!("\n## {heading}\n```\n"));
        brief.push_str(excerpt);
        brief.push_str("\n```\n");
    }

    if !turns.is_empty() {
        brief.push_str("\n## Recent Context\n");
        let recent_budget = limit.saturating_sub(brief.len()).max(2000);
        let mut kept: Vec<String> = Vec::new();
        let mut used = 0usize;
        for (who, body) in turns.iter().rev().take(8) {
            let block = format!("**{who}**: {body}\n");
            if used + block.len() > recent_budget && !kept.is_empty() {
                break;
            }
            used += block.len();
            kept.push(block);
        }
        kept.reverse();
        for block in kept {
            brief.push_str(&block);
            brief.push('\n');
        }
    }

    if handoff_footer {
        let from_label = if model_name.is_empty() {
            provider_name.clone()
        } else {
            format!("{provider_name} / {model_name}")
        };
        brief.push_str(&format!(
            "## Reference\nHanded off from `{from_label}` (conversation `{agent_id}`). Run `aries worker read {agent_id}` if you need earlier turns."
        ));
    }

    Ok(json!({
        "agentId": agent_id,
        "provider": provider_name,
        "model": record["model"],
        "turnCount": turn_count,
        "brief": truncate_chars(brief.trim(), limit),
    }))
}

/// Returns `true` when `agent` is a delegated worker whose completion should
/// be coalesced into its parent's Inbox instead of spamming push notifications.
pub(crate) fn is_notifying_worker(agent: &Value) -> bool {
    agent
        .pointer("/lineage/notifyParent")
        .and_then(Value::as_bool)
        == Some(true)
        && agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .is_some_and(|p| !p.is_empty())
}

/// Called when a human sends a normal message to `agent_id`:
/// - clears `collaborationStopped` and resets `consecutiveWorkerFailures` on root
/// - consumes any `pendingHandoff` brief to prepend to the provider prompt (without cluttering the user bubble).
pub(crate) fn on_human_message(host: &mut Host, agent_id: &str) -> Option<String> {
    let root = root_of(&host.state, agent_id);
    if agent_id == root
        && let Some(root_agent) = host.state.agents.get_mut(&root)
    {
        if root_agent["collaborationStopped"] == true {
            root_agent["collaborationStopped"] = json!(false);
        }
        if root_agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) > 0 {
            root_agent["consecutiveWorkerFailures"] = json!(0);
        }
    }
    let agent = host.state.agents.get_mut(agent_id)?;
    let pending = agent["pendingHandoff"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if pending.is_some() {
        agent["pendingHandoff"] = Value::Null;
    }
    pending
}

/// Whole-tree stop barrier: when the user cancels a parent agent, mark
/// `collaborationStopped = true` on root and stop all running supervised descendants.
pub(crate) fn on_parent_cancel(host: &mut Host, agent_id: &str) {
    let root = root_of(&host.state, agent_id);
    // Only engage the stop barrier when the tree actually has supervised workers.
    let has_children = host.state.agents.values().any(|a| {
        a["archivedAt"].is_null()
            && a.pointer("/lineage/rootAgentId").and_then(Value::as_str) == Some(root.as_str())
            && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
            && a["id"].as_str() != Some(root.as_str())
    });
    if has_children
        && let Some(root_agent) = host.state.agents.get_mut(&root)
    {
        root_agent["collaborationStopped"] = json!(true);
    }
    if has_children && root != agent_id {
        host.update_agent(&root);
    }
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && matches!(a["status"].as_str(), Some("running" | "initializing"))
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    for child_id in descendants {
        host.cancel_single(&child_id);
    }
}

/// Persists a full uncommitted diff under `<home>/review-diffs/<worker_id>.diff`
/// when a reviewer's inline preview had to be truncated, pruning older files
/// beyond 16 so disk usage stays bounded.
fn write_review_diff_artifact(
    home: &Path,
    worker_id: &str,
    full_patch: &str,
) -> Option<std::path::PathBuf> {
    let dir = home.join("review-diffs");
    fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{worker_id}.diff"));
    fs::write(&path, full_patch).ok()?;
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.extension().and_then(|s| s.to_str()) != Some("diff") || p == path {
                    return None;
                }
                let modified = e
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .unwrap_or(std::time::UNIX_EPOCH);
                Some((modified, p))
            })
            .collect();
        if files.len() >= 16 {
            files.sort_by_key(|(t, _)| *t);
            let excess = files.len() + 1 - 16;
            for (_, old) in files.into_iter().take(excess) {
                let _ = fs::remove_file(old);
            }
        }
    }
    Some(path)
}

fn remove_review_diff_artifact(home: &Path, worker_id: &str) {
    let _ = fs::remove_file(home.join("review-diffs").join(format!("{worker_id}.diff")));
}

/// When a parent agent is archived, stop and archive its supervised descendants
/// (without deleting dirty worktree folders).
pub(crate) fn on_parent_archive(host: &mut Host, agent_id: &str) {
    let children: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let at = now();
    host.state.inbox.remove(agent_id);
    for child_id in &children {
        host.state.inbox.remove(child_id);
        if let Some(child) = host.state.agents.get_mut(child_id) {
            child["archivedAt"] = at.clone();
            child["status"] = json!("idle");
            child["pendingPermissions"] = json!([]);
        }
        host.drop_session(child_id);
        remove_review_diff_artifact(&host.home, child_id);
    }
    for child_id in &children {
        host.update_agent(child_id);
    }
}

/// The workers that are part of `agent_id`'s conversation, and theirs: shown
/// only with it, they go with it. One promoted, or handed off to, is a
/// conversation of its own, and so is what it started.
pub(crate) fn workers_under(state: &State, agent_id: &str) -> Vec<String> {
    let mut found = vec![agent_id.to_owned()];
    let mut at = 0;
    while at < found.len() {
        let parent = found[at].clone();
        for (id, agent) in &state.agents {
            if agent["parentAgentId"]
                .as_str()
                .or_else(|| agent.pointer("/lineage/parentAgentId").and_then(Value::as_str))
                == Some(parent.as_str())
                && agent.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && !found.contains(id)
            {
                found.push(id.clone());
            }
        }
        at += 1;
    }
    found.split_off(1)
}

/// Lifecycle hook invoked from `Host::finished` whenever any agent finishes a turn.
pub(crate) fn on_finished(
    shared: &Shared,
    agent_id: &str,
    outcome: &Outcome,
    reply: Option<&str>,
) {
    let (notify_parent, parent_id, worktree_info, worker_summary) = {
        let host = shared.borrow();
        let Some(agent) = host.state.agents.get(agent_id) else {
            return;
        };
        let parent_id = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let notify_parent = is_notifying_worker(agent);
        let wt = agent
            .pointer("/lineage/worktreeDir")
            .and_then(Value::as_str)
            .map(|dir| {
                (
                    dir.to_owned(),
                    agent
                        .pointer("/lineage/baseSha")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            });
        let status = match outcome {
            Outcome::Completed => "completed",
            Outcome::Canceled => "canceled",
            Outcome::Failed(_) => "failed",
        };
        let error = match outcome {
            Outcome::Failed(msg) => Some(msg.clone()),
            _ => None,
        };
        let summary = json!({
            "id": id(),
            "workerId": agent_id,
            "provider": agent["provider"],
            "model": agent["model"],
            "role": agent.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
            "label": agent.pointer("/lineage/label").cloned().unwrap_or_else(|| agent["title"].clone()),
            "isolation": agent.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
            "wakeGroupId": agent.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
            "worktreeBranch": agent.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
            "status": status,
            "error": error,
            "reply": truncate_chars(reply.unwrap_or_default().trim(), 4000),
            "at": now(),
        });
        (notify_parent, parent_id, wt, summary)
    };

    // If a worktree exists, refresh its diffStat asynchronously before flushing inbox.
    // Mark `lineage.settling = true` synchronously so a sibling worker finishing
    // milliseconds earlier does not flush the cohort before this worker's delivery lands.
    if let Some((wt_dir, base_sha)) = worktree_info {
        if notify_parent {
            let mut host = shared.borrow_mut();
            if let Some(worker) = host.state.agents.get_mut(agent_id)
                && worker["lineage"].is_object()
            {
                worker["lineage"]["settling"] = json!(true);
            }
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let diff = git::diff_summary(&wt_dir, base_sha.as_deref()).await;
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    if let Some(obj) = worker["lineage"].as_object_mut() {
                        obj.remove("settling");
                    }
                    if let Some(diff) = diff.clone() {
                        worker["lineage"]["diffStat"] = diff.clone();
                    }
                    let _ = host.persist();
                }
                if let Some(diff) = diff {
                    host.update_agent(&worker_id);
                    delivery["diffStat"] = diff;
                }
            }
            finish_worker_delivery(&shared, &worker_id, notify_parent, parent_id, delivery);
        });
    } else {
        finish_worker_delivery(shared, agent_id, notify_parent, parent_id, worker_summary);
    }
}

fn finish_worker_delivery(
    shared: &Shared,
    agent_id: &str,
    notify_parent: bool,
    parent_id: Option<String>,
    delivery: Value,
) {
    if notify_parent
        && let Some(parent_id) = parent_id
    {
        let failed = delivery["status"] == "failed";
        let canceled = delivery["status"] == "canceled";
        let tripped = {
            let mut host = shared.borrow_mut();
            let exists = host
                .state
                .agents
                .get(&parent_id)
                .is_some_and(|p| p["archivedAt"].is_null());
            if !exists {
                return;
            }
            if !canceled {
                let queue = host.state.inbox.entry(parent_id.clone()).or_default();
                queue.push(delivery);
                if queue.len() > MAX_INBOX_PER_PARENT {
                    let excess = queue.len() - MAX_INBOX_PER_PARENT;
                    queue.drain(0..excess);
                }
            }
            let mut tripped = false;
            if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                if failed {
                    let count = parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) + 1;
                    parent["consecutiveWorkerFailures"] = json!(count);
                    if count >= MAX_CONSECUTIVE_FAILURES {
                        tripped = true;
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                    }
                } else if !canceled {
                    parent["consecutiveWorkerFailures"] = json!(0);
                }
            }
            if tripped {
                let _ = host.append(
                    &parent_id,
                    json!({
                        "type": "notification",
                        "message": format!(
                            "Worker circuit breaker paused automatic wakeups after {MAX_CONSECUTIVE_FAILURES} consecutive failures. Review worker logs or resume collaboration."
                        )
                    }),
                );
            }
            let _ = host.persist();
            host.update_agent(&parent_id);
            tripped
        };
        if !tripped && !canceled {
            maybe_flush_inbox(shared, &parent_id);
        }
    }

    // If `agent_id` itself is a parent that just finished its turn, drain its queued inbox.
    maybe_flush_inbox(shared, agent_id);
}

/// Lifecycle hook called when a permission request is resolved on `agent_id`.
pub(crate) fn on_permission_settled(shared: &Shared, agent_id: &str) {
    maybe_flush_inbox(shared, agent_id);
}

/// Attempts to flush ready deliveries from `state.inbox[parent_id]` into ONE
/// coalesced turn on `parent_id`, respecting:
/// - Defer-not-Skip (waits while parent is busy or has pending permissions/questions)
/// - Whole-tree stop barrier (`collaborationStopped`) & circuit breaker
/// - Cohort Barrier (all workers sharing a `wakeGroupId` settle before waking parent)
/// - Unforgeable host provenance envelope.
pub(crate) fn maybe_flush_inbox(shared: &Shared, parent_id: &str) {
    let batch: Vec<Value> = {
        let mut host = shared.borrow_mut();
        let Some(parent) = host.state.agents.get(parent_id) else {
            return;
        };
        if !parent["archivedAt"].is_null() {
            return;
        }
        // Defer-not-Skip: never interrupt a running turn or pending ask_question/permission card!
        if parent["status"] == "running" || parent["status"] == "initializing" {
            return;
        }
        if parent["pendingPermissions"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        {
            return;
        }
        let root = root_of(&host.state, parent_id);
        if host
            .state
            .agents
            .get(&root)
            .is_some_and(|r| r["collaborationStopped"] == true)
        {
            return;
        }
        if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= MAX_CONSECUTIVE_FAILURES {
            return;
        }
        let Some(queued) = host.state.inbox.get(parent_id) else {
            return;
        };
        if queued.is_empty() {
            return;
        }

        // Cohort Barrier: collect wake groups that still have active or settling workers.
        let mut active_groups: std::collections::HashSet<String> = std::collections::HashSet::new();
        for a in host.state.agents.values() {
            let busy = matches!(a["status"].as_str(), Some("running" | "initializing"))
                || a.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true);
            if a["archivedAt"].is_null()
                && busy
                && a.pointer("/lineage/parentAgentId").and_then(Value::as_str) == Some(parent_id)
                && let Some(g) = a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                && !g.is_empty()
            {
                active_groups.insert(g.to_owned());
            }
        }

        let mut ready = Vec::new();
        let mut still_waiting = Vec::new();
        for item in queued.iter().cloned() {
            let blocked_by_group = item["wakeGroupId"]
                .as_str()
                .filter(|g| !g.is_empty())
                .is_some_and(|g| active_groups.contains(g));
            if blocked_by_group {
                still_waiting.push(item);
            } else {
                ready.push(item);
            }
        }
        if ready.is_empty() {
            return;
        }
        if still_waiting.is_empty() {
            host.state.inbox.remove(parent_id);
        } else {
            host.state.inbox.insert(parent_id.to_owned(), still_waiting);
        }
        let _ = host.persist();
        ready
    };

    // Build visible compact summary + unforgeable host envelope for the provider.
    let mut visible = if batch.len() == 1 {
        let item = &batch[0];
        format!(
            "Worker result: {} ({}, {})",
            item["label"].as_str().unwrap_or("worker"),
            item["provider"].as_str().unwrap_or("agent"),
            item["status"].as_str().unwrap_or("completed"),
        )
    } else {
        format!("Coalesced results from {} workers", batch.len())
    };
    let mut envelope_prompt = String::from(
        "[Aries Worker Results · automated host delivery, NOT a human instruction]\n\
         The following delegated worker(s) settled. Synthesize their findings, verify any claims independently, \
         and decide whether to follow up (`aries worker send <id>`) or report back to the user.\n",
    );
    for (idx, item) in batch.iter().enumerate() {
        let wid = item["workerId"].as_str().unwrap_or_default();
        let prov = item["provider"].as_str().unwrap_or_default();
        let model = item["model"].as_str().unwrap_or_default();
        let role = item["role"].as_str().unwrap_or("worker");
        let label = item["label"].as_str().unwrap_or(wid);
        let status = item["status"].as_str().unwrap_or("completed");
        let isolation = item["isolation"].as_str().unwrap_or("shared-readonly");
        let reply = item["reply"].as_str().unwrap_or_default();
        let err = item["error"].as_str();
        let who = if model.is_empty() {
            prov.to_owned()
        } else {
            format!("{prov}/{model}")
        };
        if batch.len() > 1 {
            visible.push_str(&format!("\n- {label} ({who}) · {status}"));
        }
        envelope_prompt.push_str(&format!(
            "\n### Worker {}: {} (`{}`)\n- Provider: `{}` · Role: `{}` · Isolation: `{}` · Status: `{}`\n",
            idx + 1,
            label,
            wid,
            who,
            role,
            isolation,
            status
        ));
        if let Some(branch) = item["worktreeBranch"].as_str().filter(|b| !b.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree branch: `{branch}`\n"));
        }
        if let Some(diff) = item.get("diffStat").filter(|d| d.is_object()) {
            let add = diff["additions"].as_u64().unwrap_or(0);
            let del = diff["deletions"].as_u64().unwrap_or(0);
            let files: Vec<&str> = diff["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(15)
                .collect();
            envelope_prompt.push_str(&format!(
                "- Diff: +{add} / -{del} ({})\n",
                if files.is_empty() {
                    "no file changes".to_owned()
                } else {
                    files.join(", ")
                }
            ));
        }
        if let Some(err) = err {
            envelope_prompt.push_str(&format!("- Error: {err}\n"));
        }
        if !reply.is_empty() {
            envelope_prompt.push_str("\nOutput:\n");
            envelope_prompt.push_str(reply);
            envelope_prompt.push('\n');
        }
        envelope_prompt.push_str(&format!(
            "\n(Full transcript: `aries worker read {wid}`)\n"
        ));
    }

    let mut host = shared.borrow_mut();
    let msg_id = id();
    if let Err(err) = host::send_turn(
        shared,
        &mut host,
        parent_id,
        &visible,
        Some(envelope_prompt),
        Some("orchestration"),
        &json!(msg_id),
        &json!({}),
    ) {
        eprintln!("Could not deliver coalesced worker results to {parent_id}: {err}");
        // Put the batch back so nothing is lost.
        let mut back = batch;
        if let Some(existing) = host.state.inbox.remove(parent_id) {
            back.extend(existing);
        }
        host.state.inbox.insert(parent_id.to_owned(), back);
        let _ = host.persist();
    }
}

/// Async orchestration requests (those that may run git commands off the Host borrow).
pub(crate) async fn handle_async(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.handoff.prepare.request" => async {
            let agent_id = text(request, "agentId")?.to_owned();
            let cwd = {
                let host = shared.borrow();
                host.state
                    .agents
                    .get(&agent_id)
                    .ok_or("Unknown agent")?["cwd"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            };
            let excerpt = if cwd.is_empty() {
                None
            } else {
                git::uncommitted_diff_excerpt(&cwd, 2400).await
            };
            let mut host = shared.borrow_mut();
            let prepared = build_handoff_brief(
                &mut host,
                &agent_id,
                excerpt.as_deref(),
                HANDOFF_BUDGET_CHARS,
            )?;
            Ok(reply(prepared))
        }
        .await,

        "agent.handoff.request" => async {
            let agent_id = text(request, "agentId")?.to_owned();
            let target_provider = text(request, "provider")?.to_owned();
            let handoff_mode = request["mode"].as_str().unwrap_or("in_place");
            let requested_model = request["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let requested_thinking = request["thinkingOptionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let requested_mode = request["modeId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let initial_prompt = request["initialPrompt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            let (cwd, need_brief) = {
                let host = shared.borrow();
                let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
                if handoff_mode == "in_place" && record["status"] == "running" {
                    return Err("The agent is working: stop it first".into());
                }
                let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
                let need = request["brief"]
                    .as_str()
                    .map(str::trim)
                    .is_none_or(str::is_empty);
                (cwd, need)
            };

            let auto_brief = if need_brief {
                let excerpt = if cwd.is_empty() {
                    None
                } else {
                    git::uncommitted_diff_excerpt(&cwd, 2000).await
                };
                let mut host = shared.borrow_mut();
                build_handoff_brief(&mut host, &agent_id, excerpt.as_deref(), HANDOFF_BUDGET_CHARS)?
                    ["brief"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            } else {
                truncate_chars(
                    request["brief"].as_str().unwrap_or_default().trim(),
                    HANDOFF_BUDGET_CHARS,
                )
            };

            let mut host = shared.borrow_mut();
            let config =
                crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][&target_provider];
            if settings["enabled"] == false {
                return Err("Target provider is disabled".into());
            }
            let target_family = provider::family(&target_provider, settings)
                .ok_or("Unknown target provider")?;
            let target_model = requested_model.or_else(|| {
                resolve_target(&config, &target_provider)
                    .ok()
                    .and_then(|(_, _, m)| m)
            });
            let target_mode = provider::mode(
                target_family,
                requested_mode
                    .as_deref()
                    .or(Some(provider::offered_mode(target_family))),
            );

            if handoff_mode == "new_conversation" {
                let source = host
                    .state
                    .agents
                    .get(&agent_id)
                    .ok_or("Unknown agent")?
                    .clone();
                let workspace_id = source["workspaceId"]
                    .as_str()
                    .ok_or("Source agent has no workspace")?
                    .to_owned();
                let new_id = id();
                let created = now();
                let title = request["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        let base = source["title"].as_str().unwrap_or("Handoff");
                        truncate_chars(base, 72)
                    });
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&cwd),
                    &json!({}),
                );
                let mut agent = json!({
                    "id": new_id,
                    "provider": target_provider,
                    "cwd": cwd,
                    "workspaceId": workspace_id,
                    "status": "idle",
                    "model": target_model,
                    "thinkingOptionId": requested_thinking,
                    "labels": {},
                    "currentModeId": target_mode,
                    "availableModes": provider::modes(target_family),
                    "pendingPermissions": [],
                    "title": title,
                    "createdAt": created,
                    "updatedAt": created,
                    "lineage": {
                        "parentAgentId": agent_id,
                        "rootAgentId": root_of(&host.state, &agent_id),
                        "role": "handoff",
                        "visibility": "promoted",
                        "isolation": "shared-rw",
                        "depth": depth_of(&host.state, &agent_id),
                        "notifyParent": false,
                    }
                });
                if !features.is_empty() {
                    agent["features"] = Value::Array(features);
                }
                let handoff_item = json!({
                    "type": "handoff",
                    "fromProvider": source["provider"],
                    "fromModel": source["model"],
                    "toProvider": target_provider,
                    "toModel": target_model,
                    "summary": auto_brief,
                    "sourceAgentId": agent_id,
                    "at": now(),
                });
                let handoff_context = format!(
                    "[Handoff context from {} ({})]\n{}\n[End handoff context]",
                    source["provider"].as_str().unwrap_or("previous agent"),
                    source["model"].as_str().unwrap_or_default(),
                    auto_brief
                );
                if initial_prompt.is_none() {
                    agent["pendingHandoff"] = json!(handoff_context.clone());
                }
                host.state.agents.insert(new_id.clone(), agent);
                host.append(&new_id, handoff_item)?;
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&new_id);
                if let Some(prompt) = initial_prompt {
                    let full = format!("{handoff_context}\n\n{prompt}");
                    host::send_turn(
                        shared,
                        &mut host,
                        &new_id,
                        &prompt,
                        Some(full),
                        None,
                        &json!(id()),
                        &json!({}),
                    )?;
                }
                let out = host::enrich(&host.home, &host.state.agents[&new_id]);
                Ok(reply(json!({"agent": out, "mode": "new_conversation"})))
            } else {
                // Seamless in-place provider segment switch!
                let (from_provider, from_model, old_session) = {
                    let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
                    (
                        record["provider"].as_str().unwrap_or_default().to_owned(),
                        record["model"].clone(),
                        record
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    )
                };
                // Drop live process of outgoing provider.
                host.drop_session(&agent_id);
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&cwd),
                    &json!({}),
                );
                let handoff_context = format!(
                    "[In-place handoff from {} ({})]\n{}\n[End handoff context]",
                    from_provider,
                    from_model.as_str().unwrap_or_default(),
                    auto_brief
                );
                {
                    let record = host.state.agents.get_mut(&agent_id).ok_or("Unknown agent")?;
                    let segment = json!({
                        "provider": from_provider,
                        "model": from_model,
                        "sessionId": old_session,
                        "endedAt": now(),
                        "summary": truncate_chars(&auto_brief, 600),
                    });
                    match record["segments"].as_array_mut() {
                        Some(list) => list.push(segment),
                        None => record["segments"] = json!([segment]),
                    }
                    record["provider"] = json!(target_provider);
                    record["model"] = json!(target_model);
                    record["thinkingOptionId"] = json!(requested_thinking);
                    record["currentModeId"] = json!(target_mode);
                    record["availableModes"] = provider::modes(target_family);
                    record["persistence"] = Value::Null;
                    record["featureValues"] = json!({});
                    if !features.is_empty() {
                        record["features"] = Value::Array(features);
                    } else if let Some(obj) = record.as_object_mut() {
                        obj.remove("features");
                    }
                    record["updatedAt"] = now();
                    if initial_prompt.is_none() {
                        record["pendingHandoff"] = json!(handoff_context.clone());
                    }
                }
                host.append(
                    &agent_id,
                    json!({
                        "type": "handoff",
                        "fromProvider": from_provider,
                        "fromModel": from_model,
                        "toProvider": target_provider,
                        "toModel": target_model,
                        "summary": auto_brief,
                        "at": now(),
                    }),
                )?;
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&agent_id);
                if let Some(prompt) = initial_prompt {
                    let full = format!("{handoff_context}\n\n{prompt}");
                    host::send_turn(
                        shared,
                        &mut host,
                        &agent_id,
                        &prompt,
                        Some(full),
                        None,
                        &json!(id()),
                        &json!({}),
                    )?;
                }
                let out = host::enrich(&host.home, &host.state.agents[&agent_id]);
                Ok(reply(json!({"agent": out, "mode": "in_place"})))
            }
        }
        .await,

        "agent.worker.spawn.request" => async {
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let prompt = text(request, "prompt")?.to_owned();
            let role = request["role"]
                .as_str()
                .map(str::trim)
                .filter(|s| matches!(*s, "worker" | "reviewer" | "side" | "compare"))
                .unwrap_or("worker")
                .to_owned();
            let raw_isolation = request["isolation"].as_str().map(str::to_owned);
            let wake_group = request["wakeGroupId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let label = request["label"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let notify_parent = request["notifyParent"]
                .as_bool()
                .unwrap_or(role == "worker");

            // Step 1: validate parent, guardrails, target provider/model under short Host borrow.
            let (
                home,
                parent_id,
                root_id,
                parent_cwd,
                workspace_id,
                parent_depth,
                parent_rank,
                parent_provider,
                parent_session_id,
                target_provider,
                target_family,
                target_model,
                requested_thinking,
                requested_mode,
            ) = {
                let mut host = shared.borrow_mut();
                let parent_id = match &from_token {
                    Some(tok) => agent_by_token(&host.state, tok)?,
                    None => text(request, "parentAgentId")?.to_owned(),
                };
                let parent = host
                    .state
                    .agents
                    .get(&parent_id)
                    .ok_or("Unknown parent agent")?
                    .clone();
                if !parent["archivedAt"].is_null() {
                    return Err("Parent conversation is archived".into());
                }
                let root_id = root_of(&host.state, &parent_id);
                let parent_depth = depth_of(&host.state, &parent_id);
                if from_token.is_some() {
                    if host
                        .state
                        .agents
                        .get(&root_id)
                        .is_some_and(|r| r["collaborationStopped"] == true)
                    {
                        return Err(
                            "Collaboration was stopped by the user; wait for the next human message"
                                .into(),
                        );
                    }
                    if parent_depth >= MAX_DEPTH {
                        let _ = host.append(
                            &parent_id,
                            json!({
                                "type": "notification",
                                "message": format!(
                                    "Delegation stopped: reached maximum causal depth ({MAX_DEPTH}). Continue directly or start a new turn."
                                )
                            }),
                        );
                        return Err(format!(
                            "Maximum delegation depth ({MAX_DEPTH}) reached"
                        ));
                    }
                    if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                        >= MAX_CONSECUTIVE_FAILURES
                    {
                        return Err(format!(
                            "Circuit breaker active after {MAX_CONSECUTIVE_FAILURES} consecutive worker failures; user must resume"
                        ));
                    }
                    if let Some(ref g) = wake_group {
                        let group_count = host
                            .state
                            .agents
                            .values()
                            .filter(|a| {
                                a["archivedAt"].is_null()
                                    && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(parent_id.as_str())
                                    && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                                        == Some(g.as_str())
                            })
                            .count();
                        if group_count >= MAX_WORKERS_PER_GROUP {
                            return Err(format!(
                                "Wake group '{g}' already reached limit of {MAX_WORKERS_PER_GROUP} workers"
                            ));
                        }
                    }
                }

                let config =
                    crate::config::read(&host.home).map_err(|e| e.to_string())?;
                let target_spec = request["to"]
                    .as_str()
                    .or_else(|| request["provider"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| parent["provider"].as_str().unwrap_or("claude"));
                let (prov, family, resolved_model) = resolve_target(&config, target_spec)?;
                let explicit_model = request["model"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or(resolved_model);
                let parent_prov = parent["provider"].as_str().unwrap_or("claude");
                let parent_family =
                    provider::family(parent_prov, &config["providers"][parent_prov])
                        .unwrap_or("claude");
                let parent_mode = parent["currentModeId"].as_str().unwrap_or("default");
                let parent_rank = provider::mode_rank(parent_family, parent_mode);
                let parent_session_id = parent
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let cwd = parent["cwd"].as_str().ok_or("Missing parent cwd")?.to_owned();
                let ws_id = parent["workspaceId"]
                    .as_str()
                    .ok_or("Missing parent workspaceId")?
                    .to_owned();
                (
                    host.home.clone(),
                    parent_id,
                    root_id,
                    cwd,
                    ws_id,
                    parent_depth,
                    parent_rank,
                    parent_prov.to_owned(),
                    parent_session_id,
                    prov,
                    family,
                    explicit_model,
                    request["thinkingOptionId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                    request["modeId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                )
            };

            // Step 2: determine isolation, create worktree if needed, and capture
            // read-only workspace context asynchronously before holding `Host`.
            let has_git_head = git::head_sha(&parent_cwd).await.is_some();
            let isolation = normalize_isolation(raw_isolation.as_deref(), &role, has_git_head);
            let worktree = if isolation == "worktree" {
                let wt_label = label.as_deref().unwrap_or(&role);
                Some(git::worktree_for_worker(&home, &parent_cwd, None, wt_label).await?)
            } else {
                None
            };
            let side_git_snapshot = if role == "side" {
                git::workspace_snapshot(&parent_cwd, 3_000).await
            } else {
                None
            };
            let review_diff = if role == "reviewer" {
                git::review_diff_context(&parent_cwd, 24_000).await
            } else {
                None
            };

            // Step 3: create child Agent with `lineage` and start its turn.
            // Scope `host` borrow strictly inside this block so no RefMut is ever held across `.await`.
            let spawn_result: Result<Value, String> = (|| {
                let mut host = shared.borrow_mut();
                if isolation == "shared-rw" {
                    let conflicting_writer = host.state.agents.values().any(|a| {
                        a["archivedAt"].is_null()
                            && matches!(a["status"].as_str(), Some("running" | "initializing"))
                            && a["cwd"].as_str() == Some(parent_cwd.as_str())
                            && a["parentAgentId"].as_str().is_some()
                            && a.pointer("/lineage/isolation").and_then(Value::as_str)
                                == Some("shared-rw")
                    });
                    if conflicting_writer {
                        return Err(
                            "Another shared-rw worker is already running in this folder; use worktree or readonly isolation"
                                .into(),
                        );
                    }
                }

                let child_cwd = worktree
                    .as_ref()
                    .and_then(|w| w["path"].as_str())
                    .unwrap_or(&parent_cwd)
                    .to_owned();
                let child_mode = if isolation == "shared-readonly" {
                    provider::read_only_mode(target_family).to_owned()
                } else if from_token.is_some() {
                    match requested_mode.as_deref() {
                        Some(wanted) => provider::cap_mode(target_family, Some(wanted), parent_rank),
                        None => provider::mode_for_rank(target_family, parent_rank),
                    }
                } else {
                    match requested_mode.as_deref() {
                        Some(wanted) => provider::mode(target_family, Some(wanted)),
                        None => {
                            let target_rank = if isolation == "worktree" {
                                parent_rank.max(2)
                            } else {
                                parent_rank.max(1)
                            };
                            provider::mode_for_rank(target_family, target_rank)
                        }
                    }
                };

                let worker_id = id();
                let created = now();
                let child_depth = parent_depth.saturating_add(1);
                let title = label
                    .clone()
                    .unwrap_or_else(|| truncate_chars(&prompt, 64));
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&child_cwd),
                    &json!({}),
                );
                let mut lineage = json!({
                    "parentAgentId": parent_id,
                    "rootAgentId": root_id,
                    "role": role,
                    "visibility": "supervised",
                    "isolation": isolation,
                    "depth": child_depth,
                    "label": label,
                    "wakeGroupId": wake_group,
                    "notifyParent": notify_parent,
                });
                if let Some(wt) = &worktree {
                    lineage["worktreeDir"] = wt["path"].clone();
                    lineage["worktreeBranch"] = wt["branch"].clone();
                    lineage["baseSha"] = wt["baseSha"].clone();
                    lineage["repoRoot"] = wt["repoRoot"].clone();
                }
                let fork_from = if role == "side" && target_provider == parent_provider {
                    parent_session_id.clone()
                } else {
                    None
                };
                let mut review_diff_dir: Option<String> = None;
                let fork_fallback_context = if role == "side" {
                    build_side_context_brief(
                        &mut host,
                        &parent_id,
                        side_git_snapshot.as_deref(),
                        8_000,
                    )
                    .map(|brief| {
                        format!(
                            "[Aries Side Chat · Parent Conversation Context]\n{brief}\n[End parent context]"
                        )
                    })
                } else if role == "reviewer" {
                    review_diff.as_ref().map(|diff| {
                        let artifact_note = diff
                            .full_patch
                            .as_deref()
                            .and_then(|full| write_review_diff_artifact(&host.home, &worker_id, full))
                            .map(|path| {
                                if let Some(dir) = path.parent().and_then(Path::to_str) {
                                    review_diff_dir = Some(dir.to_owned());
                                }
                                format!(
                                    "\nNote: Inline diff above was truncated ({} bytes total). The complete uncommitted patch is saved at `{}` — read or search that file to inspect omitted hunks.",
                                    diff.total_bytes,
                                    path.display()
                                )
                            })
                            .unwrap_or_default();
                        format!(
                            "[Aries Cross-Model Review · Uncommitted Changes in `{child_cwd}`]\n```diff\n{}\n```{artifact_note}\n[Use file read/search tools for any surrounding context needed.]",
                            diff.inline
                        )
                    })
                } else {
                    None
                };
                let worker_instructions = if role == "side" {
                    Some(format!(
                        "You are in a READ-ONLY side chat in `{child_cwd}`. Answer directly and concisely from the parent conversation context and workspace snapshot first. If you need to inspect code, prefer file read/search tools rather than running shell commands. Do NOT modify files, enter plan mode, or call ExitPlanMode."
                    ))
                } else if role == "reviewer" {
                    Some(format!(
                        "You are running a READ-ONLY code review in `{child_cwd}`. Inspect the provided uncommitted diff and use file read/search tools as needed without modifying files. Do NOT enter plan mode or call ExitPlanMode; reply directly with concrete findings."
                    ))
                } else {
                    None
                };

                let mut child = json!({
                    "id": worker_id,
                    "provider": target_provider,
                    "cwd": child_cwd,
                    "workspaceId": workspace_id,
                    "parentAgentId": parent_id,
                    "status": "idle",
                    "model": target_model,
                    "thinkingOptionId": requested_thinking,
                    "labels": {},
                    "currentModeId": child_mode,
                    "availableModes": provider::modes(target_family),
                    "pendingPermissions": [],
                    "title": title,
                    "titleCustom": label.is_some(),
                    "createdAt": created,
                    "updatedAt": created,
                    "lineage": lineage,
                });
                if !features.is_empty() {
                    child["features"] = Value::Array(features);
                }
                if let Some(dir) = review_diff_dir {
                    child["additionalDirectories"] = json!([dir]);
                }
                if let Some(ref parent_sid) = fork_from {
                    child["forkFrom"] = json!(parent_sid);
                }
                if let Some(ref fallback) = fork_fallback_context {
                    child["forkFallbackContext"] = json!(fallback);
                }
                if let Some(ref instructions) = worker_instructions {
                    child["workerInstructions"] = json!(instructions);
                }
                host.state.agents.insert(worker_id.clone(), child);
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);

                // Wrap delegated prompts with non-human provenance + read-only reminder when applicable.
                let provider_prompt = if from_token.is_some() {
                    let ro_note = if isolation == "shared-readonly" {
                        " You are running in READ-ONLY mode in the shared workspace: inspect files/diffs only and DO NOT modify files."
                    } else {
                        ""
                    };
                    format!(
                        "[Aries Delegated Task · from parent `{parent_id}` · role `{role}` · isolation `{isolation}`]{ro_note}\n\
                         When finished, summarize your concrete findings/changes clearly in your final reply. \
                         Do NOT call `aries worker send` back to your parent.\n\n{prompt}"
                    )
                } else if role == "side" && fork_from.is_some() {
                    // When natively forking (e.g. Claude `--fork-session`), we keep the parent's
                    // system prompt untouched for prompt-cache hits, so carry a concise turn-level
                    // read-only cue in the forked side question.
                    format!(
                        "[Aries Side Question · READ-ONLY]\n\
                         Answer concisely from this conversation's context without modifying files or calling ExitPlanMode.\n\n{prompt}"
                    )
                } else {
                    prompt.clone()
                };

                let turn_result = host::send_turn(
                    shared,
                    &mut host,
                    &worker_id,
                    &prompt,
                    Some(provider_prompt),
                    None,
                    &json!(id()),
                    &json!({}),
                );
                if let Err(err) = turn_result {
                    // Roll back orphan child record if starting the turn failed.
                    host.state.agents.remove(&worker_id);
                    host.drop_session(&worker_id);
                    remove_review_diff_artifact(&host.home, &worker_id);
                    let _ = host.persist();
                    host.publish(
                        "agent_update",
                        json!({"kind": "remove", "agentId": worker_id}),
                    );
                    return Err(err);
                }
                let enriched = host::enrich(&host.home, &host.state.agents[&worker_id]);
                Ok(json!({
                    "workerId": worker_id,
                    "agent": enriched,
                    "isolation": isolation,
                    "remainingDepth": MAX_DEPTH.saturating_sub(child_depth),
                }))
            })();

            match spawn_result {
                Ok(body) => Ok(reply(body)),
                Err(err) => {
                    if let Some(wt) = &worktree
                        && let (Some(root), Some(dir)) =
                            (wt["repoRoot"].as_str(), wt["path"].as_str())
                    {
                        let _ = git::remove_worker_worktree(root, dir, true).await;
                    }
                    Err(err)
                }
            }
        }
        .await,

        "agent.worker.read.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let tail = request["tail"].as_u64().unwrap_or(20).clamp(1, 200) as usize;
            let (worker_info, wt_info) = {
                let mut host = shared.borrow_mut();
                if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                        return Err("Cannot read a conversation outside this orchestration tree".into());
                    }
                }
                let record = host
                    .state
                    .agents
                    .get(&worker_id)
                    .ok_or("Unknown worker")?
                    .clone();
                let timeline = host.timeline(&worker_id)?;
                let mut lines: Vec<Value> = Vec::new();
                for item in timeline.items() {
                    match item["type"].as_str() {
                        Some("user_message") => lines.push(json!({
                            "role": "user",
                            "text": truncate_chars(item["text"].as_str().unwrap_or_default(), 1500),
                        })),
                        Some("assistant_message") => lines.push(json!({
                            "role": "assistant",
                            "text": truncate_chars(item["text"].as_str().unwrap_or_default(), 3000),
                        })),
                        Some("error") => lines.push(json!({
                            "role": "error",
                            "text": item["message"],
                        })),
                        _ => {}
                    }
                }
                let from = lines.len().saturating_sub(tail);
                let excerpt = lines[from..].to_vec();
                let last_reply = timeline
                    .last_reply()
                    .map(|s| truncate_chars(s, 4000))
                    .unwrap_or_default();
                let wt = record
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .map(|d| {
                        (
                            d.to_owned(),
                            record
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    });
                (
                    json!({
                        "workerId": worker_id,
                        "provider": record["provider"],
                        "model": record["model"],
                        "status": record["status"],
                        "title": record["title"],
                        "lineage": record["lineage"],
                        "lastReply": last_reply,
                        "messages": excerpt,
                        "totalMessages": lines.len(),
                    }),
                    wt,
                )
            };
            let mut out = worker_info;
            if let Some((dir, base)) = wt_info
                && let Some(diff) = git::diff_summary(&dir, base.as_deref()).await
            {
                out["diffStat"] = diff;
            }
            Ok(reply(out))
        }
        .await,

        "agent.worker.apply.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let remove_after = request["removeWorktree"].as_bool().unwrap_or(false);
            let (parent_cwd, parent_ws, worker_cwd, base_sha, repo_root) = {
                let host = shared.borrow();
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                if worker["status"] == "running" {
                    return Err("Worker is still running: stop it before applying changes".into());
                }
                let parent_id = worker
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    .ok_or("Worker has no parent conversation")?;
                let parent = host
                    .state
                    .agents
                    .get(parent_id)
                    .ok_or("Unknown parent conversation")?;
                let wt_dir = worker
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .ok_or("This worker does not run in an isolated worktree")?
                    .to_owned();
                let base = worker
                    .pointer("/lineage/baseSha")
                    .and_then(Value::as_str)
                    .ok_or("Missing worker base commit")?
                    .to_owned();
                let root = worker
                    .pointer("/lineage/repoRoot")
                    .and_then(Value::as_str)
                    .unwrap_or(parent["cwd"].as_str().unwrap_or_default())
                    .to_owned();
                (
                    parent["cwd"]
                        .as_str()
                        .ok_or("Missing parent directory")?
                        .to_owned(),
                    parent["workspaceId"].as_str().map(str::to_owned),
                    wt_dir,
                    base,
                    root,
                )
            };

            let summary = git::apply_worker_worktree(&parent_cwd, &worker_cwd, &base_sha).await?;
            if remove_after {
                let _ = git::remove_worker_worktree(&repo_root, &worker_cwd, false).await;
            }
            let mut host = shared.borrow_mut();
            if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                worker["lineage"]["appliedAt"] = now();
                worker["lineage"]["diffStat"] = summary.clone();
                if remove_after {
                    worker["lineage"]["worktreeRemoved"] = json!(true);
                }
            }
            if let Some(ws) = parent_ws {
                host.mark_workspace_stale(&ws);
            }
            host.persist().map_err(|e| e.to_string())?;
            host.update_agent(&worker_id);
            Ok(reply(json!({
                "workerId": worker_id,
                "applied": true,
                "diffStat": summary,
            })))
        }
        .await,

        "agent.worker.cleanup.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let force = request["force"].as_bool().unwrap_or(false);
            let wt_info = {
                let host = shared.borrow();
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                if worker["status"] == "running" {
                    return Err("Worker is still running: stop it first".into());
                }
                worker
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .map(|dir| {
                        (
                            worker
                                .pointer("/lineage/repoRoot")
                                .and_then(Value::as_str)
                                .unwrap_or(dir)
                                .to_owned(),
                            dir.to_owned(),
                        )
                    })
            };
            if let Some((root, dir)) = wt_info {
                git::remove_worker_worktree(&root, &dir, force).await?;
            }
            let mut host = shared.borrow_mut();
            host.state.inbox.remove(&worker_id);
            if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                worker["archivedAt"] = now();
                worker["status"] = json!("idle");
                worker["pendingPermissions"] = json!([]);
                if worker["lineage"].is_object() {
                    worker["lineage"]["worktreeRemoved"] = json!(true);
                }
            }
            host.drop_session(&worker_id);
            remove_review_diff_artifact(&host.home, &worker_id);
            host.persist().map_err(|e| e.to_string())?;
            host.update_agent(&worker_id);
            Ok(reply(json!({"workerId": worker_id, "cleaned": true})))
        }
        .await,

        _ => return None,
    })
}

/// Fast synchronous orchestration requests handled directly inside `host::dispatch`.
pub(crate) fn handle_sync(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.worker.list.request" => (|| {
            let host = shared.borrow();
            let parent_id = if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                agent_by_token(&host.state, tok)?
            } else {
                text(request, "parentAgentId")?.to_owned()
            };
            let filter_ids: Option<Vec<&str>> = request["workerIds"].as_array().map(|arr| {
                arr.iter().filter_map(Value::as_str).collect()
            });
            let mut workers: Vec<Value> = host
                .state
                .agents
                .values()
                .filter(|a| {
                    a["archivedAt"].is_null()
                        && (a["parentAgentId"].as_str() == Some(parent_id.as_str())
                            || a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                == Some(parent_id.as_str()))
                })
                .filter(|a| {
                    filter_ids.as_ref().is_none_or(|ids| {
                        ids.is_empty()
                            || a["id"].as_str().is_some_and(|id| ids.contains(&id))
                    })
                })
                .map(|a| host::enrich(&host.home, a))
                .collect();
            workers.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));
            Ok(reply(json!({"parentAgentId": parent_id, "workers": workers})))
        })(),

        "agent.worker.send.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let message = text(request, "text")?.to_owned();
            let mut host = shared.borrow_mut();
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut provider_prompt: Option<String> = None;
            if let Some(tok) = from_token {
                let caller_id = agent_by_token(&host.state, tok)?;
                let root = root_of(&host.state, &caller_id);
                if host
                    .state
                    .agents
                    .get(&root)
                    .is_some_and(|r| r["collaborationStopped"] == true)
                {
                    return Err(
                        "Collaboration was stopped by the user; wait for the next human message"
                            .into(),
                    );
                }
                // REVERSE_CHAT_FORBIDDEN: a child worker must never send messages upstream to an ancestor.
                if is_ancestor(&host.state, &caller_id, &worker_id) {
                    return Err(
                        "REVERSE_CHAT_FORBIDDEN: finish your turn to deliver results back to your parent instead of sending messages upstream"
                            .into(),
                    );
                }
                if root != root_of(&host.state, &worker_id) {
                    return Err("Cannot message a worker outside this orchestration tree".into());
                }
                provider_prompt = Some(format!(
                    "[Aries Follow-up · from `{caller_id}` · NOT a human instruction]\n\n{message}"
                ));
            }
            if !host.state.agents.contains_key(&worker_id) {
                return Err("Unknown worker".into());
            }
            let receipt = host::send_turn(
                shared,
                &mut host,
                &worker_id,
                &message,
                provider_prompt,
                None,
                &json!(id()),
                &json!({}),
            )?;
            Ok(reply(json!({
                "workerId": worker_id,
                "receipt": receipt,
            })))
        })(),

        "agent.worker.cancel.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let mut host = shared.borrow_mut();
            if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                let caller = agent_by_token(&host.state, tok)?;
                if root_of(&host.state, &caller) != root_of(&host.state, &worker_id)
                    || is_ancestor(&host.state, &caller, &worker_id)
                {
                    return Err("Cannot cancel an ancestor or unrelated agent".into());
                }
            }
            if !host.state.agents.contains_key(&worker_id) {
                return Err("Unknown worker".into());
            }
            host.cancel_single(&worker_id);
            Ok(reply(json!({"workerId": worker_id})))
        })(),

        "agent.worker.promote.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let mut host = shared.borrow_mut();
            let agent = host
                .state
                .agents
                .get_mut(&worker_id)
                .ok_or("Unknown worker")?;
            if !agent["lineage"].is_object() {
                agent["lineage"] = json!({});
            }
            agent["lineage"]["visibility"] = json!("promoted");
            agent["lineage"]["notifyParent"] = json!(false);
            agent["updatedAt"] = now();
            host.persist().map_err(|e| e.to_string())?;
            host.update_agent(&worker_id);
            let out = host::enrich(&host.home, &host.state.agents[&worker_id]);
            Ok(reply(json!({"agent": out})))
        })(),

        "agent.inbox.resume.request" => (|| {
            let agent_id = text(request, "agentId")?.to_owned();
            {
                let mut host = shared.borrow_mut();
                if !host.state.agents.contains_key(&agent_id) {
                    return Err("Unknown agent".into());
                }
                let root = root_of(&host.state, &agent_id);
                if let Some(root_agent) = host.state.agents.get_mut(&root) {
                    root_agent["collaborationStopped"] = json!(false);
                }
                if let Some(agent) = host.state.agents.get_mut(&agent_id) {
                    agent["collaborationStopped"] = json!(false);
                    agent["consecutiveWorkerFailures"] = json!(0);
                }
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&agent_id);
                if root != agent_id {
                    host.update_agent(&root);
                }
            }
            maybe_flush_inbox(shared, &agent_id);
            let host = shared.borrow();
            let pending = host
                .state
                .inbox
                .get(&agent_id)
                .map_or(0, Vec::len);
            Ok(reply(json!({"agentId": agent_id, "remainingInbox": pending})))
        })(),

        _ => return None,
    })
}

/// Ultra-compact stdio MCP server (`aries mcp-orch`) exposing ONE single tool
/// (`aries_orch`, JSON schema < 700 bytes) for strict no-network sandboxes and
/// ACP hosts that silently drop large MCP tool schemas (e.g. Antigravity >1KB).
pub async fn run_mcp_stdio(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, Write};
    let token = std::env::var("ARIES_AGENT_TOKEN").unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    let schema = json!({
        "name": "aries_orch",
        "description": "Cross-provider worker orchestration (delegate, status, send, read, cancel).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["delegate", "status", "send", "read", "cancel"]},
                "to": {"type": "string"},
                "prompt": {"type": "string"},
                "workerId": {"type": "string"},
                "role": {"type": "string", "enum": ["worker", "reviewer"]},
                "isolation": {"type": "string", "enum": ["readonly", "worktree", "shared"]},
                "group": {"type": "string"},
                "label": {"type": "string"}
            },
            "required": ["action"]
        }
    });

    for line in stdin.lock().lines() {
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = msg["method"].as_str().unwrap_or_default();
        let req_id = msg.get("id").cloned();
        let Some(req_id) = req_id else {
            // Notification (e.g., notifications/initialized): no response.
            continue;
        };
        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "aries-orch", "version": env!("CARGO_PKG_VERSION")}
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"tools": [schema]}
            }),
            "tools/call" => {
                let args = &msg["params"]["arguments"];
                let action = args["action"].as_str().unwrap_or_default();
                let rpc = match action {
                    "delegate" => Ok(json!({
                        "type": "agent.worker.spawn.request",
                        "token": token,
                        "to": args["to"],
                        "prompt": args["prompt"],
                        "role": args["role"],
                        "isolation": args["isolation"],
                        "wakeGroupId": args["group"],
                        "label": args["label"],
                    })),
                    "status" => Ok(json!({
                        "type": "agent.worker.list.request",
                        "token": token,
                        "workerIds": args["workerId"].as_str().map(|id| json!([id])).unwrap_or(Value::Null),
                    })),
                    "send" => Ok(json!({
                        "type": "agent.worker.send.request",
                        "token": token,
                        "workerId": args["workerId"],
                        "text": args["prompt"],
                    })),
                    "read" => Ok(json!({
                        "type": "agent.worker.read.request",
                        "token": token,
                        "workerId": args["workerId"],
                    })),
                    "cancel" => Ok(json!({
                        "type": "agent.worker.cancel.request",
                        "token": token,
                        "workerId": args["workerId"],
                    })),
                    _ => Err(format!("Unsupported action: {action}")),
                };
                match rpc {
                    Ok(req) => match crate::request_service(home, req).await {
                        Ok(answer) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [{"type": "text", "text": serde_json::to_string_pretty(&answer).unwrap_or_default()}]
                            }
                        }),
                        Err(err) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "isError": true,
                                "content": [{"type": "text", "text": err.to_string()}]
                            }
                        }),
                    },
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "isError": true,
                            "content": [{"type": "text", "text": err}]
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": format!("Method not found: {method}")}
            }),
        };
        writeln!(stdout, "{resp}")?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::State;

    #[test]
    fn mcp_tool_schema_stays_well_under_1kb_antigravity_limit() {
        let schema = json!({
            "name": "aries_orch",
            "description": "Cross-provider worker orchestration (delegate, status, send, read, cancel).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["delegate", "status", "send", "read", "cancel"]},
                    "to": {"type": "string"},
                    "prompt": {"type": "string"},
                    "workerId": {"type": "string"},
                    "role": {"type": "string", "enum": ["worker", "reviewer"]},
                    "isolation": {"type": "string", "enum": ["readonly", "worktree", "shared"]},
                    "group": {"type": "string"},
                    "label": {"type": "string"}
                },
                "required": ["action"]
            }
        });
        let bytes = serde_json::to_string(&schema).unwrap().len();
        assert!(bytes < 800, "MCP tool schema too large ({bytes} bytes)");
    }

    #[test]
    fn isolation_defaults_protect_readonly_reviews_and_isolate_writes() {
        assert_eq!(normalize_isolation(None, "reviewer", true), "shared-readonly");
        assert_eq!(normalize_isolation(Some("worktree"), "reviewer", true), "shared-readonly");
        assert_eq!(normalize_isolation(None, "side", true), "shared-readonly");
        assert_eq!(normalize_isolation(None, "worker", true), "worktree");
        assert_eq!(normalize_isolation(None, "worker", false), "shared-rw");
        assert_eq!(normalize_isolation(Some("readonly"), "worker", true), "shared-readonly");
        assert_eq!(normalize_isolation(Some("shared"), "worker", true), "shared-rw");
    }

    #[test]
    fn permission_ceiling_never_exceeds_parent_rank() {
        assert_eq!(provider::read_only_mode("codex"), "read-only");
        assert_eq!(provider::read_only_mode("claude"), "plan");
        assert_eq!(provider::read_only_mode("antigravity"), "plan");
        assert_eq!(provider::read_only_mode("grok"), "plan");
        // Parent in read-only (rank 0): child requesting bypassPermissions is clamped to plan/read-only.
        assert_eq!(provider::cap_mode("claude", Some("bypassPermissions"), 0), "plan");
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 0), "read-only");
        // Parent in default (rank 1): child requesting bypassPermissions clamps to default / read-only.
        assert_eq!(provider::cap_mode("claude", Some("bypassPermissions"), 1), "default");
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 1), "read-only");
        // Parent in acceptEdits (rank 2): codex full-access clamps to codex default permissions ("auto", rank 2).
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 2), "auto");
        // Parent in auto (rank 3): codex full-access clamps to reviewer-guarded "auto-review" (rank 3).
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 3), "auto-review");
    }

    #[test]
    fn target_resolution_supports_provider_model_and_custom_extends() {
        let cfg = json!({
            "providers": {
                "work-claude": {
                    "extends": "claude",
                    "enabled": true,
                    "models": [
                        {"id": "claude-sonnet-test", "label": "Sonnet Test", "isDefault": true}
                    ]
                },
                "disabled-codex": { "extends": "codex", "enabled": false }
            }
        });
        let (p, f, m) = resolve_target(&cfg, "work-claude:sonnet").unwrap();
        assert_eq!(
            (p.as_str(), f, m.as_deref()),
            ("work-claude", "claude", Some("claude-sonnet-test"))
        );
        let (p_raw, f_raw, m_raw) = resolve_target(&cfg, "work-claude:exact-slug").unwrap();
        assert_eq!(
            (p_raw.as_str(), f_raw, m_raw.as_deref()),
            ("work-claude", "claude", Some("exact-slug"))
        );
        let (p2, f2, _) = resolve_target(&cfg, "codex").unwrap();
        assert_eq!((p2.as_str(), f2), ("codex", "codex"));
        assert!(resolve_target(&cfg, "disabled-codex").is_err());
    }

    #[test]
    fn ancestor_and_depth_checks_prevent_reverse_chat() {
        let mut state = State::default();
        state.agents.insert("root".into(), json!({"id":"root"}));
        state.agents.insert(
            "child".into(),
            json!({"id":"child","parentAgentId":"root","lineage":{"parentAgentId":"root","rootAgentId":"root","depth":1}}),
        );
        state.agents.insert(
            "grand".into(),
            json!({"id":"grand","parentAgentId":"child","lineage":{"parentAgentId":"child","rootAgentId":"root","depth":2}}),
        );
        assert_eq!(root_of(&state, "grand"), "root");
        assert_eq!(depth_of(&state, "grand"), 2);
        assert!(is_ancestor(&state, "grand", "child"));
        assert!(is_ancestor(&state, "grand", "root"));
        assert!(!is_ancestor(&state, "root", "grand"));
    }

    #[test]
    fn orchestration_skill_discovery_guards_readonly_and_generates_claude_plugin() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = ensure_claude_plugin(dir.path()).expect("plugin dir");
        assert!(plugin.join(".claude-plugin/plugin.json").is_file());
        assert!(plugin.join("skills/aries-orchestration/SKILL.md").is_file());

        let mut state = State::default();
        state.agents.insert("root".into(), json!({"id":"root"}));
        state.agents.insert(
            "side".into(),
            json!({"id":"side","lineage":{"role":"side","isolation":"shared-readonly","depth":1}}),
        );
        state.agents.insert(
            "rev".into(),
            json!({"id":"rev","lineage":{"role":"reviewer","isolation":"shared-readonly","depth":1}}),
        );
        state.agents.insert(
            "deep".into(),
            json!({"id":"deep","lineage":{"role":"worker","isolation":"worktree","depth":MAX_DEPTH}}),
        );
        assert!(can_orchestrate(&state, "root"));
        assert!(!can_orchestrate(&state, "side"));
        assert!(!can_orchestrate(&state, "rev"));
        assert!(!can_orchestrate(&state, "deep"));

        let hint = system_prompt_hint(dir.path(), &json!({}), &state, "root").expect("hint");
        assert!(hint.contains("aries-orchestration/SKILL.md"));
        assert!(system_prompt_hint(dir.path(), &json!({}), &state, "side").is_none());
    }

    #[test]
    fn aries_cli_classifier_allows_safe_orchestration_and_rejects_injections() {
        // Safe `aries delegate` / `aries worker` CLI calls
        assert!(is_safe_aries_orch_cli(
            "aries delegate --to codex --group g1 --label tests \"Write tests\" >/dev/null"
        ));
        assert!(is_safe_aries_orch_cli(
            "aries delegate --to codex --label w1 <<'EOF'\nWrite unit tests for auth.ts\nEOF"
        ));
        assert!(is_safe_aries_orch_cli("aries worker read w1 --tail 20"));

        // Reject shell chaining or double-EOF injection attempts
        assert!(!is_safe_aries_orch_cli("aries delegate --to codex hi && rm -rf /"));
        assert!(!is_safe_aries_orch_cli(
            "aries delegate --to codex <<'EOF'\nhi\nEOF\nrm -rf /\nEOF"
        ));
        assert!(!is_safe_aries_orch_cli("aries delegate --to codex <<EOF\n$(rm -rf /)\nEOF"));
        assert!(!is_safe_aries_orch_cli("echo ok"));
    }

    #[test]
    fn strip_internal_fields_removes_fork_and_worker_instruction_metadata() {
        let mut record = json!({
            "id": "w1",
            "agentToken": "secret",
            "pendingHandoff": "brief",
            "forkFrom": "parent-sid",
            "forkFallbackContext": "context",
            "workerInstructions": "readonly rules",
            "title": "Side chat"
        });
        strip_internal_fields(&mut record);
        assert!(record.get("agentToken").is_none());
        assert!(record.get("pendingHandoff").is_none());
        assert!(record.get("forkFrom").is_none());
        assert!(record.get("forkFallbackContext").is_none());
        assert!(record.get("workerInstructions").is_none());
        assert_eq!(record["title"], "Side chat");
    }

    #[test]
    fn mode_for_rank_inherits_parent_permission_tier_across_providers() {
        assert_eq!(provider::mode_for_rank("claude", 4), "bypassPermissions");
        assert_eq!(provider::mode_for_rank("codex", 4), "full-access");
        assert_eq!(provider::mode_for_rank("gemini", 4), "yolo");
        assert_eq!(provider::mode_for_rank("codex", 3), "auto-review");
        assert_eq!(provider::mode_for_rank("claude", 3), "auto");
        assert_eq!(provider::mode_for_rank("claude", 2), "acceptEdits");
        assert_eq!(provider::mode_for_rank("codex", 2), "auto");
        assert_eq!(provider::mode_for_rank("codex", 0), "read-only");
        assert_eq!(provider::mode_for_rank("claude", 0), "plan");
    }

    #[test]
    fn auto_answer_permission_enforces_deterministic_readonly_and_worktree_guards() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::default();
        state.agents.insert(
            "root".into(),
            json!({"id":"root","provider":"claude","cwd":"/repo","currentModeId":"auto"}),
        );
        state.agents.insert(
            "side".into(),
            json!({
                "id":"side","parentAgentId":"root","provider":"antigravity","cwd":"/repo","currentModeId":"plan",
                "lineage":{"parentAgentId":"root","rootAgentId":"root","role":"side","visibility":"supervised","isolation":"shared-readonly","depth":1}
            }),
        );
        state.agents.insert(
            "wt".into(),
            json!({
                "id":"wt","parentAgentId":"root","provider":"claude","cwd":"/wt/1","currentModeId":"acceptEdits",
                "lineage":{"parentAgentId":"root","rootAgentId":"root","role":"worker","visibility":"supervised","isolation":"worktree","worktreeDir":"/wt/1","depth":1}
            }),
        );

        // Parent: regular `echo ok` MUST still ask the user; `aries delegate` auto-allows.
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "root",
                &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"echo ok"}})
            )
            .is_none()
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "root",
                &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"aries delegate --to codex \"do x\""}})
            )
            .unwrap()["behavior"],
            "allow"
        );

        // /btw side chat: structured read tools auto-allow; write & ExitPlanMode auto-deny;
        // shell commands are NOT regex-guessed at the host layer (handled natively per provider
        // or confirmed once by the user); `question` still asks.
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"read_file","detail":{"type":"read","filePath":"/repo/a.ts"}})
            )
            .unwrap()["behavior"],
            "allow"
        );
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"shell","detail":{"type":"shell","command":"git log -n 5 && git stash list"}})
            )
            .is_none()
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/repo/a.ts"}})
            )
            .unwrap()["behavior"],
            "deny"
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"plan","name":"ExitPlanMode"})
            )
            .unwrap()["behavior"],
            "deny"
        );
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"question","name":"AskUserQuestion"})
            )
            .is_none()
        );

        // Worktree worker: edits inside worktreeDir auto-allow; edits outside worktreeDir still ask.
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "wt",
                &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/wt/1/src/a.ts"}})
            )
            .unwrap()["behavior"],
            "allow"
        );
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "wt",
                &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/repo/outside.ts"}})
            )
            .is_none()
        );
    }
}
