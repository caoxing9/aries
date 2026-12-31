use super::{Limits, mcp::MESSAGES_ONLY, tree::depth_of, truncate_chars};
use crate::{
    host::Host,
    provider,
    state::{State, id},
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) const SKILL_CONTENT: &str = r#"---
name: aries-orchestration
description: Cross-provider AI delegation via Aries (`aries_orch` MCP `orch_*` tools or local `aries` CLI). Addresses only configured AI providers, models, saved `@roles`, and paired `agentHosts` in Aries; use provider-native subagent, swarm, or workflow tools for same-provider parallel work.
---

Target boundary and delegation modes:
- Closed target namespace: Aries only addresses configured AI providers, models, saved `@roles`, and paired `agentHosts` listed in `orch_targets`. Never treat an unrecognized name, role, account, or external entity as an Aries target.
- Addressed delegation (the user explicitly names a target, e.g. `@codex`, "ask Gemini to review", "use gpt-x at high", or another computer such as "use the agent on mini" / "用 studio 上的 Claude" via `agentHost`):
  - If it matches a ready, agent-routable Aries target: delegate only to that target with the requested model, effort, isolation, and `agentHost` (also when the paired computer's provider is your own).
  - If it matches a configured Aries target that cannot be agent-routed (`allowAutoRoute: false`, disabled, offline, or unavailable): fail closed and explain why (for `allowAutoRoute: false`, tell the user to start their message with `@<account>` to address it directly). Never substitute another target or run elsewhere instead.
  - If it does not match any Aries target: it is outside Aries—do not delegate through Aries and never substitute another provider or model.
- Unaddressed delegation (the user did not name a target, assignee, or computer):
  - Handle ordinary chat, mere mentions of a model, and small or simple changes yourself; respect any request not to delegate.
  - Delegate on your own only when the gain is clear (an independent cross-provider check or a well-separated parallel track). One focused delegation beats many.
  - Never fall back from an addressed request into unaddressed or automatic delegation, and never send work to another computer without being asked.
- Same-provider parallel work: use your provider's native tools, not Aries.

How to delegate well:
- The service already owns provider and model discovery. Never write Python, shell, or config-parsing code to discover them. Call `orch_targets` when you need the current list, or omit `to` on `orch_delegate` (for unaddressed delegation only) to let the service choose a ready provider from another family.
- Write a self-contained prompt. Use `orch_targets` to see saved @roles, then pass the exact `@name` as `to`. Roles choose their account, model, permissions, workspace, context and result delivery. Roles can be edited, renamed or deleted. Never infer permissions from a name.
- For a read-only request use `isolation: "readonly"`. To include uncommitted changes add `context: "diff"`. For an independent opinion choose a provider directly with `context: "clean"`. Other choices include `brief` (parent summary), `fork` (continue a conversation or use its summary), and `attach` (with `path`). Never widen permissions beyond what the user allowed.
- `agentHost` (a name or id from `agentHosts` in `orch_targets`) uses the agent of a paired computer on this computer's folder: that computer's account does the thinking, while files are read and changed and commands run here. Only Claude Code can do this. Isolation, `diff`, `apply`, `send` and the other worker tools work as usual, but outside Git an isolated worker sees only its empty folder: use `readonly` or `shared` there. If the computer is offline or lacks the model, the call fails: tell the user, and never run the task here or elsewhere instead unless they agree.
- You own the outcome: check worker results, summarize them, and close worktree deliverables cleanly.
  - For agent-managed workers with unapplied worktree or isolated-dir changes: inspect via `diff`/`artifacts`/`read` and call `apply` before telling the user changes are done.
  - For user-owned workers (`managedBy: "user"`): do not call `apply`; summarize their findings and changes so the user can review and apply.
- Never write shell `sleep`/polling loops (`while ... aries worker status`). Either end your turn so notifying worker results arrive automatically, or call blocking `orch_wait` (`aries worker wait`) when you need the result in the same turn. Follow each tool response's `next` field and watch for `[Aries Inbox]` mid-turn notifications of completed siblings.

`aries_orch` MCP tools (or the `aries` CLI; `ARIES_AGENT_TOKEN` is already set):

- Targets: `orch_targets` `{}` — providers, models (`efforts`), capabilities, quota, `allowAutoRoute`, user-configured roles, and `agentHosts` (paired computers with `status` and their providers). Pass `@roleName` as `to` to use a saved role.
  CLI: `aries delegate --list [--json]`
- Preview a target without starting anything: `orch_route` `{"to": "...", "route": {...}}` (same fields as `orch_delegate`; same answer `orch_delegate` would get).
- Delegate (async): `orch_delegate` `{"to": "<@roleName|provider|provider:model|route:different_family+prefer_quota>", "agentHost": "<paired computer's name or id>", "route": {"strategy": "any|different_provider|different_family", "preferQuota": true, "requireCapabilities": [], "excludeProviders": [], "fallback": []}, "prompt": "...", "isolation": "readonly|isolated|worktree|shared", "context": "clean|brief|diff|fork|attach", "path": "<file or board:itemId to attach>", "notifyParent": true, "group": "<id>", "label": "<name>", "effort": "<level>"}`
  A saved role can set `notifyParent`. For direct delegation it defaults to `true` (results come back to you automatically after your turn ends). With `false` nothing is delivered back: use it only for work whose result you will not report, and don't promise the user its result. Fallbacks are opt-in and never reach manual-only accounts.
  CLI: `aries delegate [--agent-host <name|id>] [--to <target> | --route different_provider|different_family|any] [--prefer-quota] [--require CAP] [--fallback SPEC1,SPEC2] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|diff|fork] [--attach FILE|board:ID]... [--notify|--no-notify] [--group <id>] [--label <name>] [--effort <level>] <<'EOF'`
  `<focused instructions>`
  `EOF`
  `effort` / `--effort` sets the worker's reasoning strength: one of the ids the target model's `efforts` lists in `orch_targets`, passed as listed; left out, the worker runs at the model's default. Each id is its own level, lowest to highest typically `low`, `medium`, `high`, `xhigh` (extra high), `max`, `ultra`: never swap one for another (`high` is not `xhigh`, `xhigh` is not `max`), and when the user names a level ("high", "高"), pass that one.
- Workers: `orch_status`, `orch_wait`, `orch_send`, `orch_read`, `orch_diff`, `orch_artifacts`, `orch_apply`, `orch_cleanup`, `orch_cancel` with `workerId`.
  - `orch_wait` blocks without polling until targeted worker(s) (optional `workerId`, `workerIds`, `group`, `all: false`) settle or pause for human approval, returns full turn results + `diffStat`/`artifacts`/`toolSummary`, and consumes their inbox deliveries so you are not double-woken. If `waitingOnHuman` is non-empty, tell the user what needs approval and end your turn.
  - `orch_send` accepts `mode`: `"queue" | "steer" | "interrupt"` (`queue` default safely runs behind an active turn; `steer` redirects supported live turns; `interrupt` cancels the active turn first). Sending to a finished or cleaned worker reopens it and reports back automatically.
  - `orch_read` accepts `offset` (character offset for truncated replies) and `full: true`, and returns execution evidence (`toolSummary`, `diffStat`, `artifacts`, `lastFailure`).
  - `orch_status` returns compact operational state (`phase`, live `activity`, `waitingOnHuman`, `lastFailure`, `queuedFollowups`, `unreadCompleted`, `next`).
  CLI: `aries worker status [id...]`, `aries worker wait [id...] [--group <g>] [--any] [--json]`, `aries worker send <id> [--mode queue|steer|interrupt] <<'EOF' ... EOF`, `aries worker read <id> [--tail 20] [--offset N] [--full]`, `aries worker diff <id> [--json]`, `aries worker artifacts <id> [--path <rel>] [--json]`, `aries worker apply <id> [--keep-worktree] [--path <rel>...] [--overwrite] [--json]`, `aries worker cleanup <id> [--force] [--json]`, `aries worker cancel <id>`
  Use `orch_apply` / `aries worker apply` rather than `git diff | git apply` so Aries tracks applied state and removes worktrees.
- Shared Notes board: `orch_board` `{"op": "list|read|publish|update|delete", "itemId": "...", "title": "...", "kind": "note|file|diff|verdict", "prompt": "<content>", "path": "<sourcePath>"}`
  CLI: `aries board list|read <itemId>|publish --title "<t>" [--kind K] [--summary S] [--file P] [content...]|update <itemId> [...]|delete <itemId>|--all`
- Native sub-agents: `orch_subagents` `{"op": "list|delete|cleanup", "subagentId": "...", "subagentIds": [...], "all": true, "force": false}`

Direct delegation defaults to an isolated Git worktree or an isolated output directory outside Git. Check saved role settings before choosing a role.
"#;

const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-orchestration",
  "description": "Cross-provider multi-model collaboration via Aries (aries_orch MCP tools and local aries CLI).",
  "version": "1.0.0"
}
"#;

const CLAUDE_MESSAGES_MANIFEST: &str = r#"{
  "name": "aries-messages",
  "description": "Messages to the other Aries conversations the user mentions.",
  "version": "1.0.0"
}
"#;

fn write_if_changed(file: &Path, content: &str) -> Option<()> {
    if fs::read_to_string(file).ok().as_deref() != Some(content) {
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir).ok()?;
        }
        fs::write(file, content).ok()?;
    }
    Some(())
}

pub(crate) fn ensure_skill(home: &Path) {
    let file = home
        .join("skills")
        .join("aries-orchestration")
        .join("SKILL.md");
    let _ = write_if_changed(&file, SKILL_CONTENT);
}

pub(crate) fn ensure_claude_plugin(home: &Path) -> Option<PathBuf> {
    let root = home.join("orchestration-plugin");
    write_if_changed(
        &root.join(".claude-plugin").join("plugin.json"),
        CLAUDE_PLUGIN_MANIFEST,
    )?;
    write_if_changed(
        &root
            .join("skills")
            .join("aries-orchestration")
            .join("SKILL.md"),
        SKILL_CONTENT,
    )?;
    write_plugin_mcp(home, &root, &[])?;
    Some(root)
}

pub(crate) fn ensure_claude_messages_plugin(home: &Path) -> Option<PathBuf> {
    let root = home.join("messages-plugin");
    write_if_changed(
        &root.join(".claude-plugin").join("plugin.json"),
        CLAUDE_MESSAGES_MANIFEST,
    )?;
    write_plugin_mcp(home, &root, &[MESSAGES_ONLY])?;
    Some(root)
}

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
    write_if_changed(&root.join(".mcp.json"), &content)
}

pub(crate) fn orchestration_enabled(config: &Value) -> bool {
    config
        .pointer("/orchestration/enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

pub(crate) fn can_orchestrate_in(home: Option<&Path>, state: &State, agent_id: &str) -> bool {
    let config = home
        .and_then(|path| crate::config::read(path).ok())
        .unwrap_or_default();
    orchestration_enabled(&config)
        && can_message_with(home, state, agent_id, Limits::from_config(&config).depth)
}

pub(crate) fn can_message_in(home: Option<&Path>, state: &State, agent_id: &str) -> bool {
    can_message_with(home, state, agent_id, Limits::at(home).depth)
}

fn can_message_with(home: Option<&Path>, state: &State, agent_id: &str, depth: u8) -> bool {
    let max_depth = match crate::schedule::orchestration_policy_in(home, state, agent_id) {
        Some(policy) => {
            if !policy.allow_orchestration || policy.max_workers == 0 {
                return false;
            }
            policy.max_depth.min(depth)
        }
        None => depth,
    };
    if depth_of(state, agent_id) >= max_depth {
        return false;
    }
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    let isolation = agent.pointer("/lineage/isolation").and_then(Value::as_str);
    isolation != Some("shared-readonly")
}

#[cfg(test)]
pub(crate) fn can_orchestrate(state: &State, agent_id: &str) -> bool {
    can_orchestrate_in(None, state, agent_id)
}

fn is_auto_routable_ready(entry: &Value) -> bool {
    entry["enabled"] == true
        && entry["status"] == "ready"
        && entry["signedIn"] == true
        && entry["allowAutoRoute"] != false
}

pub(crate) fn ready_provider_ids(config: &Value) -> Vec<String> {
    provider::snapshot(config)["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| is_auto_routable_ready(e))
        .filter_map(|e| e["provider"].as_str().map(str::to_owned))
        .collect()
}

fn ready_provider_hints(config: &Value) -> Vec<String> {
    provider::snapshot(config)["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| is_auto_routable_ready(e))
        .filter_map(|e| {
            let id = e["provider"].as_str()?;
            let note = e["orchestrationNote"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut hint = match note {
                Some(n) => format!("{id} ({})", truncate_chars(n, 60)),
                None => id.to_owned(),
            };
            for name in e["roles"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|role| role["name"].as_str())
            {
                hint.push_str(" @");
                hint.push_str(name);
            }
            Some(hint)
        })
        .collect()
}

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
        "Aries cross-provider AI delegation (`{}`): Aries only addresses configured AI providers, models, saved `@roles`, and paired `agentHosts`. Use `aries_orch` MCP tools (`orch_targets`, `orch_delegate`, `orch_wait`, `orch_send`, `orch_read`, `orch_apply`, etc.) or `aries delegate` / `aries worker` when the user explicitly requests a configured AI target (e.g. `@codex`), or for unaddressed work where an independent cross-provider check or clearly separable parallel track is worth it. Treat any named target not matching a configured AI target as outside Aries; if a user-named target is absent, disabled, manual-only, offline, or unavailable, fail closed and never substitute another target or fall back to automatic routing. `orch_delegate` and `orch_send` are async: finish your turn so results arrive automatically or use blocking `orch_wait` when you need results in-turn; follow each tool response's `next` field, apply verified agent-managed worktree changes before reporting done, and never poll or sleep. The service already knows the providers and models, so never write a discovery script. Use `orch_targets` for the configured list, or omit `to` on `orch_delegate` (for unaddressed work only) for an automatic different-family route. Handle ordinary chat, mere mentions of a model, and simple changes yourself; respect a request not to delegate; use native subagent/swarm/workflow tools for same-provider work.{}",
        skill_path.display(),
        targets
    ))
}

pub(crate) fn ensure_agent_token(agent: &mut Value) -> String {
    if let Some(existing) = agent["agentToken"].as_str().filter(|s| !s.is_empty()) {
        return existing.to_owned();
    }
    let token = id();
    agent["agentToken"] = json!(token);
    token
}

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
