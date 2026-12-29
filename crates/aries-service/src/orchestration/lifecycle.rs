use super::board::scan_run_dir_artifacts;
use super::*;

pub(crate) const MAX_INBOX_WAKE_RETRIES: u32 = 5;

pub(crate) fn active_workers_compaction_summary(state: &State, parent_id: &str) -> Option<String> {
    let unread_ids: std::collections::HashSet<&str> = state
        .inbox
        .get(parent_id)
        .into_iter()
        .flatten()
        .filter(|item| item["kind"] != "peer")
        .filter_map(|item| item["workerId"].as_str())
        .collect();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    for (wid, child) in &state.agents {
        if !child["archivedAt"].is_null()
            || child.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted")
        {
            continue;
        }
        let is_direct = child["parentAgentId"].as_str() == Some(parent_id)
            || child
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(parent_id);
        if !is_direct {
            continue;
        }
        let waiting_tools: Vec<&str> = child["pendingPermissions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| {
                p["name"]
                    .as_str()
                    .or_else(|| p["tool"].as_str())
                    .unwrap_or("approval")
            })
            .collect();
        let waiting_on_human = !waiting_tools.is_empty();
        let status = child["status"].as_str().unwrap_or("idle");
        let settling = child.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true);
        let queued = state.worker_queues.get(wid).is_some_and(|q| !q.is_empty());
        let is_running = matches!(status, "running" | "initializing") || settling || queued;
        let is_unread = unread_ids.contains(wid.as_str());
        if !waiting_on_human && !is_running && !is_unread {
            continue;
        }
        let phase = if waiting_on_human {
            "waiting_human"
        } else if settling {
            "settling"
        } else if is_running {
            child
                .pointer("/execution/phase")
                .and_then(Value::as_str)
                .unwrap_or(status)
        } else {
            "unread_completed"
        };
        let label = child
            .pointer("/lineage/label")
            .and_then(Value::as_str)
            .or_else(|| child["title"].as_str())
            .unwrap_or(wid.as_str());
        let provider = child["provider"].as_str().unwrap_or("agent");
        let tools_part = if waiting_on_human {
            format!(" tools={}", waiting_tools.join(","))
        } else {
            String::new()
        };
        let line = format!(
            "- workerId={wid} label={} provider={provider} phase={phase} waitingOnHuman={waiting_on_human}{tools_part}",
            truncate_chars(label, 64)
        );
        let stamp = child["createdAt"].as_str().unwrap_or_default().to_owned();
        rows.push((stamp, wid.clone(), line));
    }
    if rows.is_empty() {
        return None;
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut out = String::from("<active_subagents>\n");
    for (_, _, line) in rows {
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str("</active_subagents>");
    Some(out)
}

pub(crate) fn refresh_unapplied_direct_workers(host: &mut Host, parent_id: &str) {
    let children: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(_, child)| {
            if !child["archivedAt"].is_null()
                || child.pointer("/lineage/visibility").and_then(Value::as_str)
                    != Some("supervised")
                || child
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    != Some(parent_id)
                || matches!(child["status"].as_str(), Some("running" | "initializing"))
                || child.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
            {
                return false;
            }
            let settled = child["lineage"]["appliedAt"].is_string()
                || child["lineage"]["settledAt"].is_string()
                || child["lineage"]["worktreeRemoved"] == true;
            if settled {
                return false;
            }
            let has_diff = child["lineage"]["diffStat"]["files"]
                .as_array()
                .is_some_and(|f| !f.is_empty())
                || child["lineage"]["diffStat"]["additions"]
                    .as_u64()
                    .unwrap_or(0)
                    > 0
                || child["lineage"]["diffStat"]["deletions"]
                    .as_u64()
                    .unwrap_or(0)
                    > 0;
            let has_artifacts = child["lineage"]["artifacts"]
                .as_array()
                .is_some_and(|a| !a.is_empty());
            has_diff || has_artifacts
        })
        .map(|(id, _)| id.clone())
        .collect();
    for child_id in children {
        host.update_agent(&child_id);
    }
}

pub(super) fn can_manage_mention(host: &Host, parent_id: &str) -> bool {
    let Some(parent) = host.state.agents.get(parent_id) else {
        return false;
    };
    let Ok(config) = crate::config::read(&host.home) else {
        return false;
    };
    let provider_id = parent["provider"].as_str().unwrap_or_default();
    let settings = &config["providers"][provider_id];
    let Some(family) = provider::family(provider_id, settings) else {
        return false;
    };
    let mode = parent["currentModeId"].as_str().unwrap_or("default");
    settings["enabled"] != false
        && provider::mode_rank(family, mode) >= 2
        && parent["agentToken"]
            .as_str()
            .is_some_and(|token| !token.is_empty())
        && can_orchestrate_in(Some(&host.home), &host.state, parent_id)
        && can_auto_wake_from_workers(&host.state, parent_id)
}

fn return_mentions_to_user(host: &mut Host, batch: &mut [Value]) {
    for delivery in batch {
        if !delivery["mentionTask"].is_string() || delivery["managedBy"] != "agent" {
            continue;
        }
        delivery["managedBy"] = json!("user");
        if let Some(worker_id) = delivery["workerId"].as_str()
            && let Some(worker) = host.state.agents.get_mut(worker_id)
        {
            execution::promote_to_user(worker, "mention_delivery_failed");
            host.update_agent(worker_id);
        }
    }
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

fn has_pending_worker_delivery(queue: &[Value]) -> bool {
    queue.iter().any(|item| item["kind"] != "peer")
}

/// Returns `true` if `agent_id` can still be automatically woken by deliveries
/// from notifying child workers (not archived, not errored, not collaboration-stopped,
/// and circuit breaker not tripped).
pub(super) fn can_auto_wake_from_workers(state: &State, agent_id: &str) -> bool {
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    agent["archivedAt"].is_null()
        && agent["status"] != "error"
        && !is_collaboration_stopped(state, agent_id)
        && agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) < MAX_CONSECUTIVE_FAILURES
}

/// Returns `true` if `worker_id` (a direct notifying child of some parent) is
/// still in progress from its parent's perspective:
/// - running, initializing, or settling (computing worktree diff / artifacts), OR
/// - waiting on its own active notifying subtree to settle and synthesize.
pub(super) fn is_notifying_worker_busy(
    state: &State,
    worker_id: &str,
    visited: &mut std::collections::HashSet<String>,
) -> bool {
    let Some(agent) = state.agents.get(worker_id) else {
        return false;
    };
    if !agent["archivedAt"].is_null()
        || agent.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted")
        || !is_notifying_worker(agent)
    {
        return false;
    }
    if matches!(agent["status"].as_str(), Some("running" | "initializing"))
        || agent.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
        || (agent
            .pointer("/lineage/deferredParentNotification")
            .and_then(Value::as_bool)
            == Some(true)
            && agent["status"] != "error"
            && !is_collaboration_stopped(state, worker_id))
    {
        return true;
    }
    has_active_notifying_subtree_inner(state, worker_id, visited)
}

pub(super) fn has_active_notifying_subtree_inner(
    state: &State,
    agent_id: &str,
    visited: &mut std::collections::HashSet<String>,
) -> bool {
    if !visited.insert(agent_id.to_owned()) {
        return false;
    }
    if !can_auto_wake_from_workers(state, agent_id) {
        return false;
    }
    if state
        .inbox
        .get(agent_id)
        .is_some_and(|q| has_pending_worker_delivery(q))
    {
        return true;
    }
    for (child_id, child) in &state.agents {
        if child["archivedAt"].is_null()
            && child
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(agent_id)
            && child.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
            && is_notifying_worker(child)
            && is_notifying_worker_busy(state, child_id, visited)
        {
            return true;
        }
    }
    false
}

pub(crate) fn has_active_notifying_subtree(state: &State, agent_id: &str) -> bool {
    AgentIndex::build(state).has_active_notifying_subtree(state, agent_id)
}

pub(crate) struct AgentIndex<'a> {
    by_parent: std::collections::HashMap<&'a str, Vec<&'a str>>,
    by_lineage_parent: std::collections::HashMap<&'a str, Vec<&'a str>>,
    running_lineage_parents: std::collections::HashSet<&'a str>,
}

impl<'a> AgentIndex<'a> {
    pub(crate) fn build(state: &'a State) -> Self {
        let mut by_parent: std::collections::HashMap<&'a str, Vec<&'a str>> =
            std::collections::HashMap::new();
        let mut by_lineage_parent: std::collections::HashMap<&'a str, Vec<&'a str>> =
            std::collections::HashMap::new();
        let mut running_lineage_parents: std::collections::HashSet<&'a str> =
            std::collections::HashSet::new();
        for (id, agent) in &state.agents {
            if agent["archivedAt"].is_null()
                && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                && let Some(lpid) = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            {
                running_lineage_parents.insert(lpid);
            }
            if agent.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted") {
                continue;
            }
            if let Some(pid) = agent["parentAgentId"].as_str().or_else(|| {
                agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            }) {
                by_parent.entry(pid).or_default().push(id.as_str());
            }
            if agent["archivedAt"].is_null()
                && let Some(lpid) = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
            {
                by_lineage_parent.entry(lpid).or_default().push(id.as_str());
            }
        }
        Self {
            by_parent,
            by_lineage_parent,
            running_lineage_parents,
        }
    }

    pub(crate) fn has_running_lineage_child(&self, parent_id: &str) -> bool {
        self.running_lineage_parents.contains(parent_id)
    }

    pub(crate) fn has_active_notifying_subtree(&self, state: &State, agent_id: &str) -> bool {
        let mut visited = std::collections::HashSet::new();
        self.has_active_notifying_subtree_indexed(state, agent_id, &mut visited)
    }

    fn is_notifying_worker_busy_indexed(
        &self,
        state: &State,
        worker_id: &str,
        visited: &mut std::collections::HashSet<String>,
    ) -> bool {
        let Some(worker) = state.agents.get(worker_id) else {
            return false;
        };
        if matches!(worker["status"].as_str(), Some("running" | "initializing"))
            || worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
            || (worker
                .pointer("/lineage/deferredParentNotification")
                .and_then(Value::as_bool)
                == Some(true)
                && worker["status"] != "error"
                && !is_collaboration_stopped(state, worker_id))
        {
            return true;
        }
        self.has_active_notifying_subtree_indexed(state, worker_id, visited)
    }

    fn has_active_notifying_subtree_indexed(
        &self,
        state: &State,
        agent_id: &str,
        visited: &mut std::collections::HashSet<String>,
    ) -> bool {
        if !visited.insert(agent_id.to_owned()) {
            return false;
        }
        let Some(agent) = state.agents.get(agent_id) else {
            return false;
        };
        if !agent["archivedAt"].is_null()
            || is_collaboration_stopped(state, agent_id)
            || agent["status"] == "error"
            || agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= MAX_CONSECUTIVE_FAILURES
        {
            return false;
        }
        if state
            .inbox
            .get(agent_id)
            .is_some_and(|q| has_pending_worker_delivery(q))
        {
            return true;
        }
        if let Some(children) = self.by_lineage_parent.get(agent_id) {
            for &child_id in children {
                if let Some(child) = state.agents.get(child_id)
                    && is_notifying_worker(child)
                    && self.is_notifying_worker_busy_indexed(state, child_id, visited)
                {
                    return true;
                }
            }
        }
        false
    }

    pub(crate) fn active_notifying_workers(&self, state: &State, parent_id: &str) -> usize {
        let Some(children) = self.by_lineage_parent.get(parent_id) else {
            return 0;
        };
        children
            .iter()
            .filter(|&&child_id| {
                state.agents.get(child_id).is_some_and(|a| {
                    is_notifying_worker(a) && {
                        let mut visited = std::collections::HashSet::new();
                        visited.insert(parent_id.to_owned());
                        self.is_notifying_worker_busy_indexed(state, child_id, &mut visited)
                    }
                })
            })
            .count()
    }

    pub(crate) fn workers_under(&self, agent_id: &str) -> Vec<&'a str> {
        let Some(direct) = self.by_parent.get(agent_id) else {
            return Vec::new();
        };
        let mut found: Vec<&'a str> = Vec::with_capacity(direct.len());
        let mut seen: std::collections::HashSet<&'a str> = std::collections::HashSet::new();
        for &cid in direct {
            if cid != agent_id && seen.insert(cid) {
                found.push(cid);
            }
        }
        let mut at = 0;
        while at < found.len() {
            let parent = found[at];
            if let Some(kids) = self.by_parent.get(parent) {
                for &cid in kids {
                    if cid != agent_id && seen.insert(cid) {
                        found.push(cid);
                    }
                }
            }
            at += 1;
        }
        found
    }

    pub(crate) fn tree_stats(&self, state: &State, agent_id: &str) -> Option<Value> {
        let descendant_ids = self.workers_under(agent_id);
        if descendant_ids.is_empty() {
            return None;
        }
        let descendants: Vec<&Value> = descendant_ids
            .into_iter()
            .filter_map(|id| state.agents.get(id))
            .filter(|a| {
                a["archivedAt"].is_null()
                    && a.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
            })
            .collect();
        compute_tree_stats(state.agents.get(agent_id), descendants)
    }
}

#[cfg(test)]
pub(crate) fn tree_stats(state: &State, agent_id: &str) -> Option<Value> {
    AgentIndex::build(state).tree_stats(state, agent_id)
}

/// Counts non-archived, non-handoff workers under `root_id`, scoped to
/// `automation_run_id` when present so threaded follow-up automation runs get a
/// fresh `maxWorkers` budget.
pub(super) fn count_automation_run_workers(
    state: &State,
    root_id: &str,
    automation_run_id: Option<&str>,
) -> usize {
    workers_under(state, root_id)
        .into_iter()
        .filter_map(|wid| state.agents.get(&wid))
        .filter(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
                && match automation_run_id {
                    Some(rid) => {
                        a.pointer("/lineage/automationRunId")
                            .and_then(Value::as_str)
                            == Some(rid)
                    }
                    None => true,
                }
        })
        .count()
}

pub(super) fn has_pending_worker_spawns_for_root(host: &Host, root_id: &str) -> bool {
    host.orch
        .pending_worker_spawns
        .iter()
        .any(|((root, _), count)| root == root_id && *count > 0)
}

pub(super) fn decrement_pending_spawn(host: &mut Host, key: &(String, Option<String>)) {
    if let Some(count) = host.orch.pending_worker_spawns.get_mut(key) {
        if *count <= 1 {
            host.orch.pending_worker_spawns.remove(key);
        } else {
            *count -= 1;
        }
    }
}

/// RAII reservation tracking an in-flight async worker spawn across Step 2 `.await`
/// boundaries so concurrent spawns cannot bypass `maxWorkers` and cancellation sees
/// pending spawns even before the child record is inserted.
pub(super) struct SpawnReservation {
    shared: Shared,
    key: (String, Option<String>),
    active: bool,
}

impl SpawnReservation {
    pub(super) fn acquire(shared: &Shared, host: &mut Host, key: (String, Option<String>)) -> Self {
        *host
            .orch
            .pending_worker_spawns
            .entry(key.clone())
            .or_insert(0) += 1;
        Self {
            shared: shared.clone(),
            key,
            active: true,
        }
    }

    pub(super) fn release_with(&mut self, host: &mut Host) {
        if !self.active {
            return;
        }
        self.active = false;
        decrement_pending_spawn(host, &self.key);
    }
}

impl Drop for SpawnReservation {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        if let Ok(mut host) = self.shared.try_borrow_mut() {
            decrement_pending_spawn(&mut host, &self.key);
        }
    }
}

/// Resolves the effective per-worker turn timeout (in seconds) for `agent`.
/// Precedence: per-worker `lineage.timeoutSecs` -> `config.orchestration.workerTimeoutSecs` -> `DEFAULT_WORKER_TIMEOUT_SECS`.
/// `0` explicitly disables timeout enforcement.
pub(crate) fn worker_timeout_secs(config: &Value, agent: &Value) -> u64 {
    if let Some(secs) = agent
        .pointer("/lineage/timeoutSecs")
        .and_then(Value::as_u64)
    {
        return secs;
    }
    if let Some(secs) = config
        .pointer("/orchestration/workerTimeoutSecs")
        .and_then(Value::as_u64)
    {
        return secs;
    }
    DEFAULT_WORKER_TIMEOUT_SECS
}

/// Resolves per-worker timeout with any owning automation's `workerTimeoutSecs` cap applied.
/// Workers delegated by an agent (`lineage.managedBy == "agent"`) always resolve from the
/// user's `config.orchestration.workerTimeoutSecs` and any owning automation policy rather
/// than an LLM-supplied `lineage.timeoutSecs` (including records persisted by older builds).
pub(crate) fn effective_worker_timeout_secs(
    home: &Path,
    config: &Value,
    state: &State,
    agent: &Value,
) -> u64 {
    let agent_id = agent["id"].as_str().unwrap_or_default();
    let policy = (!agent_id.is_empty())
        .then(|| crate::schedule::orchestration_policy_in(Some(home), state, agent_id))
        .flatten();
    let is_agent_managed =
        agent.pointer("/lineage/managedBy").and_then(Value::as_str) == Some("agent");
    let config_timeout = || {
        config
            .pointer("/orchestration/workerTimeoutSecs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_WORKER_TIMEOUT_SECS)
    };
    let Some(policy) = policy else {
        return if is_agent_managed {
            config_timeout()
        } else {
            worker_timeout_secs(config, agent)
        };
    };
    match policy.worker_timeout_secs {
        Some(0) => {
            if is_agent_managed {
                config_timeout()
            } else {
                worker_timeout_secs(config, agent)
            }
        }
        Some(explicit) => {
            if is_agent_managed {
                explicit
            } else {
                let base = worker_timeout_secs(config, agent);
                if base == 0 {
                    explicit
                } else {
                    base.min(explicit)
                }
            }
        }
        None => {
            let cap = crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS;
            let base = if is_agent_managed {
                config_timeout()
            } else {
                worker_timeout_secs(config, agent)
            };
            if base == 0 { cap } else { base.min(cap) }
        }
    }
}

/// Immediately cancels and drops all running/initializing supervised descendants
/// of `root_agent_id` when an automation run ends, fails, times out, or is
/// canceled — leaving ZERO orphaned workers behind.
pub(crate) fn teardown_automation_children(
    host: &mut Host,
    root_agent_id: &str,
    stop_parent: bool,
) -> Vec<String> {
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != root_agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, root_agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();

    let has_pending_spawns = has_pending_worker_spawns_for_root(host, root_agent_id);
    host.state.inbox.remove(root_agent_id);
    host.orch.inbox_retry.remove(root_agent_id);
    if stop_parent
        && (!descendants.is_empty() || has_pending_spawns)
        && let Some(root) = host.state.agents.get_mut(root_agent_id)
    {
        root["subtreeStopped"] = json!(true);
    }

    let mut canceled = Vec::new();
    for child_id in descendants {
        host.state.inbox.remove(&child_id);
        host.orch.inbox_retry.remove(&child_id);
        operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
        let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
            let active = matches!(child["status"].as_str(), Some("running" | "initializing"));
            if active {
                execution::mark_canceled_by_parent(child);
            }
            active
        } else {
            false
        };
        if is_active {
            host.drop_session(&child_id);
            if host.finished(&child_id, &Outcome::Canceled).is_some() {
                canceled.push(child_id);
            }
        }
    }
    canceled
}

/// Cycle-safe chain starting at `agent_id` and walking parent links up to root.
pub(super) fn ancestors_to_root(state: &State, agent_id: &str) -> Vec<String> {
    let mut chain = Vec::new();
    let mut cur = agent_id;
    let mut visited = std::collections::HashSet::new();
    while visited.insert(cur) {
        let Some(agent) = state.agents.get(cur) else {
            break;
        };
        chain.push(cur.to_owned());
        let Some(parent) = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .or_else(|| agent["parentAgentId"].as_str())
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        cur = parent;
    }
    chain
}

/// True if `agent_id` or any ancestor up to root has `collaborationStopped == true`
/// (user-paused root collaboration) or `subtreeStopped == true` (internal teardown barrier
/// for timed-out workers and terminated automations). Cycle-safe and unbounded.
pub(crate) fn is_collaboration_stopped(state: &State, agent_id: &str) -> bool {
    let mut cur = agent_id;
    let mut visited = std::collections::HashSet::new();
    while visited.insert(cur) {
        let Some(agent) = state.agents.get(cur) else {
            break;
        };
        if agent["collaborationStopped"] == true || agent["subtreeStopped"] == true {
            return true;
        }
        let Some(parent) = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .or_else(|| agent["parentAgentId"].as_str())
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        cur = parent;
    }
    false
}

fn promote_subtree_ownership(host: &mut Host, root_id: &str, reason: &str) {
    let ids: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, agent)| {
            agent["archivedAt"].is_null()
                && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                    == Some("supervised")
                && (id.as_str() == root_id || is_ancestor(&host.state, id, root_id))
                && (agent.pointer("/lineage/managedBy").and_then(Value::as_str) == Some("agent")
                    || execution::ExecutionState::from_agent(agent).owner
                        == execution::Ownership::Agent)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut changed = Vec::new();
    for id in ids {
        if let Some(agent) = host.state.agents.get_mut(&id) {
            execution::promote_to_user(agent, reason);
            changed.push(id);
        }
    }
    for id in changed {
        host.update_agent(&id);
    }
}

/// Cleans up queued deliveries and deferred parent-notification markers when the user
/// explicitly dismisses a paused collaboration or tripped circuit breaker on `agent_id`,
/// preventing `reconcile_inboxes` from unexpectedly waking `agent_id` or its descendants
/// on the next tick. Returns any descendant IDs whose state changed so the caller can
/// broadcast `agent_update` after persisting.
pub(crate) fn on_dismiss_collaboration(
    host: &mut Host,
    agent_id: &str,
    was_collaboration_stopped: bool,
) -> Vec<String> {
    host.state.inbox.remove(agent_id);
    host.orch.inbox_retry.remove(agent_id);
    if let Some(lineage) = host
        .state
        .agents
        .get_mut(agent_id)
        .and_then(|a| a["lineage"].as_object_mut())
    {
        lineage.remove("deferredParentNotification");
        lineage.remove("deferredReply");
    }
    if !was_collaboration_stopped {
        return Vec::new();
    }
    let descendants: Vec<String> = host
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
    let mut changed = Vec::new();
    for desc_id in descendants {
        let had_inbox = host
            .state
            .inbox
            .remove(&desc_id)
            .is_some_and(|q| !q.is_empty());
        host.orch.inbox_retry.remove(&desc_id);
        let cleared_deferred = host
            .state
            .agents
            .get_mut(&desc_id)
            .and_then(|a| a["lineage"].as_object_mut())
            .is_some_and(|lineage| {
                let a = lineage.remove("deferredParentNotification").is_some();
                let b = lineage.remove("deferredReply").is_some();
                a || b
            });
        if had_inbox || cleared_deferred {
            changed.push(desc_id);
        }
    }
    changed
}

/// Scoped subtree teardown when a single supervised worker `worker_id` times out.
///
/// Unlike `on_parent_cancel` (which engages user-facing `root.collaborationStopped` on root cancel),
/// this NEVER stops `root` or healthy sibling branches and never pollutes user-facing
/// `collaborationStopped`:
/// - clears `state.inbox` and `inbox_retry` for `worker_id` and its non-promoted descendants
///   so already-queued deliveries cannot immediately restart the timed-out worker
/// - marks `worker_id` (and its descendants) `subtreeStopped = true` (internal stop barrier)
/// - marks `lineage.canceledByParent = true` on active descendants, drops their sessions
///   immediately, and finishes them with `Outcome::Canceled`.
pub(super) fn cancel_timed_out_subtree(host: &mut Host, worker_id: &str) -> Vec<String> {
    promote_subtree_ownership(host, worker_id, "worker_timeout");
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != worker_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, worker_id)
        })
        .map(|(id, _)| id.clone())
        .collect();

    host.state.inbox.remove(worker_id);
    host.orch.inbox_retry.remove(worker_id);
    operation::cancel_queued_operations_for_target(&mut host.state, worker_id);
    if let Some(worker) = host.state.agents.get_mut(worker_id) {
        worker["subtreeStopped"] = json!(true);
    }

    let mut canceled = Vec::new();
    for child_id in descendants {
        host.state.inbox.remove(&child_id);
        host.orch.inbox_retry.remove(&child_id);
        operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
        let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
            child["subtreeStopped"] = json!(true);
            let active = matches!(child["status"].as_str(), Some("running" | "initializing"));
            if active {
                execution::mark_canceled_by_parent(child);
            }
            active
        } else {
            false
        };
        if is_active {
            host.drop_session(&child_id);
            if host.finished(&child_id, &Outcome::Canceled).is_some() {
                canceled.push(child_id);
            }
        }
    }
    canceled
}

/// Checks active supervised workers against their inactivity timeout. Workers
/// waiting on `pendingPermissions` are never timed out, and live progress
/// events (tool calls, assistant/reasoning output, native subagent items)
/// refresh `timeoutBaseAt` so active long-running workers are not killed
/// mid-flight. A stalled worker is dropped, marked `error` with
/// `"Worker timed out after Xs of inactivity"`, and delivered to its parent so
/// any siblings sharing a `wakeGroupId` are immediately unblocked.
pub(crate) fn enforce_worker_timeouts(shared: &Shared) {
    let (looping, timed_out): (Vec<(String, stuck::LoopVerdict)>, Vec<(String, u64)>) = {
        let mut host = shared.borrow_mut();
        let mut config: Option<Value> = None;
        let mut now_utc: Option<chrono::DateTime<chrono::Utc>> = None;
        let candidates: Vec<String> = host
            .state
            .agents
            .iter()
            .filter(|(agent_id, agent)| {
                agent["archivedAt"].is_null()
                    && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                        == Some("supervised")
                    && agent["parentAgentId"].as_str().is_some()
                    && agent.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && !host.is_recovering(agent_id)
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            })
            .map(|(agent_id, _)| agent_id.clone())
            .collect();
        let mut looping_out = Vec::new();
        let mut timed_out_list = Vec::new();
        for agent_id in candidates {
            if let Ok(timeline) = host.timeline(&agent_id)
                && let Some(verdict) = stuck::detect_turn_loop(timeline)
            {
                looping_out.push((agent_id, verdict));
                continue;
            }
            let Some(agent) = host.state.agents.get(&agent_id) else {
                continue;
            };
            let config = config
                .get_or_insert_with(|| crate::config::read(&host.home).unwrap_or(Value::Null));
            let timeout_secs =
                effective_worker_timeout_secs(&host.home, config, &host.state, agent);
            if timeout_secs == 0 {
                continue;
            }
            if let Some(last_activity) = host.last_activity(&agent_id) {
                if last_activity.elapsed() >= Duration::from_secs(timeout_secs) {
                    timed_out_list.push((agent_id, timeout_secs));
                }
                continue;
            }
            let Some(anchor_str) = agent["timeoutBaseAt"]
                .as_str()
                .or_else(|| agent["turnStartedAt"].as_str())
                .or_else(|| agent["lastUserMessageAt"].as_str())
                .or_else(|| agent["createdAt"].as_str())
            else {
                continue;
            };
            let Ok(anchor) = chrono::DateTime::parse_from_rfc3339(anchor_str) else {
                continue;
            };
            let now_utc = *now_utc.get_or_insert_with(chrono::Utc::now);
            let elapsed = (now_utc - anchor.to_utc()).num_seconds();
            if elapsed >= timeout_secs as i64 {
                timed_out_list.push((agent_id, timeout_secs));
            }
        }
        (looping_out, timed_out_list)
    };

    for (worker_id, verdict) in looping {
        let (force_canceled_descendants, reply) = {
            let mut host = shared.borrow_mut();
            let still_due = host.state.agents.get(&worker_id).is_some_and(|agent| {
                agent["archivedAt"].is_null()
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            });
            if !still_due {
                continue;
            }
            operation::cancel_queued_operations_for_target(&mut host.state, &worker_id);
            let descendants: Vec<String> = host
                .state
                .agents
                .iter()
                .filter(|(id, a)| {
                    id.as_str() != worker_id
                        && a["archivedAt"].is_null()
                        && a.pointer("/lineage/visibility").and_then(Value::as_str)
                            != Some("promoted")
                        && is_ancestor(&host.state, id, &worker_id)
                })
                .map(|(id, _)| id.clone())
                .collect();
            let mut canceled_children = Vec::new();
            for child_id in descendants {
                host.state.inbox.remove(&child_id);
                host.orch.inbox_retry.remove(&child_id);
                operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
                let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
                    let active =
                        matches!(child["status"].as_str(), Some("running" | "initializing"));
                    if active {
                        execution::mark_canceled_by_parent(child);
                    }
                    active
                } else {
                    false
                };
                if is_active {
                    host.drop_session(&child_id);
                    if host.finished(&child_id, &Outcome::Canceled).is_some() {
                        canceled_children.push(child_id);
                    }
                }
            }
            host.drop_session(&worker_id);
            let reply = host.finished(&worker_id, &Outcome::Canceled);
            (canceled_children, reply)
        };
        for child_id in force_canceled_descendants {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some(reply) = reply {
            let interruption = crate::timeline::TurnInterruption {
                message: verdict.detail,
                kind: crate::timeline::InterruptionKind::ToolFailed,
            };
            on_finished_with_interruption(
                shared,
                &worker_id,
                &Outcome::Completed,
                reply.as_deref(),
                Some(interruption),
            );
        }
    }

    for (worker_id, timeout_secs) in timed_out {
        let outcome = Outcome::failed_with(
            FailureKind::Fatal,
            format!("Worker timed out after {timeout_secs}s of inactivity"),
        );
        let (force_canceled_descendants, reply) = {
            let mut host = shared.borrow_mut();
            // Re-verify still running and without pending permissions after re-acquiring borrow.
            let still_due = host.state.agents.get(&worker_id).is_some_and(|agent| {
                agent["archivedAt"].is_null()
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            });
            if !still_due {
                continue;
            }
            let descendants = cancel_timed_out_subtree(&mut host, &worker_id);
            host.drop_session(&worker_id);
            let reply = host.finished(&worker_id, &outcome);
            (descendants, reply)
        };
        for child_id in force_canceled_descendants {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some(reply) = reply {
            on_finished(shared, &worker_id, &outcome, reply.as_deref());
        }
    }
}

/// Periodic reconciler (called at daemon startup and every 2s):
/// - enforces per-worker turn timeouts (unblocking `wakeGroupId` barriers)
/// - goes on with the conversations whose usage limit has lifted
/// - keeps warm parent sessions alive while notifying workers are running
/// - retries/flushes any ready deliveries persisted in `state.inbox` (respecting
///   exponential backoff for transient failures).
pub(crate) fn reconcile_inboxes(shared: &Shared) {
    crate::schedule::enforce_run_timeouts(shared);
    enforce_worker_timeouts(shared);
    crate::limits::tick(shared);
    let (deferred_workers, settling_workers, due_parents, queued_workers): (
        Vec<String>,
        Vec<String>,
        Vec<String>,
        Vec<String>,
    ) = {
        let mut host = shared.borrow_mut();
        host.keepalive_waiting_parents();
        let mut settling = Vec::new();
        let mut already_delivered = Vec::new();
        for (id, agent) in &host.state.agents {
            if agent["archivedAt"].is_null()
                && matches!(agent["status"].as_str(), Some("idle" | "error"))
                && agent.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                && !host.orch.settling_workers.contains(id)
            {
                let delivered = host
                    .state
                    .inbox
                    .values()
                    .flatten()
                    .any(|delivery| delivery["workerId"].as_str() == Some(id.as_str()));
                if delivered {
                    already_delivered.push(id.clone());
                } else {
                    settling.push(id.clone());
                }
            }
        }
        let had_already_delivered = !already_delivered.is_empty();
        for id in already_delivered {
            host.orch.settling_workers.remove(&id);
            if let Some(lineage) = host
                .state
                .agents
                .get_mut(&id)
                .and_then(|agent| agent["lineage"].as_object_mut())
            {
                lineage.remove("settling");
            }
        }
        if had_already_delivered {
            let _ = host.persist();
        }
        let index = AgentIndex::build(&host.state);
        let deferred: Vec<String> = host
            .state
            .agents
            .iter()
            .filter(|(id, a)| {
                a["archivedAt"].is_null()
                    && a["status"] == "idle"
                    && is_notifying_worker(a)
                    && a.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                    && a.pointer("/lineage/deferredParentNotification")
                        .and_then(Value::as_bool)
                        == Some(true)
                    && !is_collaboration_stopped(&host.state, id)
                    && !index.has_active_notifying_subtree(&host.state, id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let now = Instant::now();
        let parents: Vec<String> = if host.state.inbox.is_empty() {
            Vec::new()
        } else {
            host.state
                .inbox
                .iter()
                .filter(|(parent_id, items)| {
                    !items.is_empty()
                        && host
                            .orch
                            .inbox_retry
                            .get(*parent_id)
                            .is_none_or(|(_, next_at)| now >= *next_at)
                })
                .map(|(parent_id, _)| parent_id.clone())
                .collect()
        };
        let queued: Vec<String> = host
            .state
            .worker_queues
            .iter()
            .filter(|(wid, items)| {
                !items.is_empty()
                    && host.state.agents.get(*wid).is_some_and(|w| {
                        w["archivedAt"].is_null()
                            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                            && !is_collaboration_stopped(&host.state, wid)
                    })
            })
            .map(|(wid, _)| wid.clone())
            .collect();
        (deferred, settling, parents, queued)
    };
    for worker_id in settling_workers {
        let (outcome, reply) = {
            let mut host = shared.borrow_mut();
            let Some(worker) = host.state.agents.get(&worker_id).cloned() else {
                continue;
            };
            let outcome = match worker.pointer("/lineage/outcome").and_then(Value::as_str) {
                Some("failed") => Outcome::failed(
                    worker
                        .pointer("/lineage/interruptedReason")
                        .and_then(Value::as_str)
                        .unwrap_or("Worker failed while settling")
                        .to_owned(),
                ),
                Some("canceled") => Outcome::Canceled,
                _ => Outcome::Completed,
            };
            let reply = host
                .timeline(&worker_id)
                .ok()
                .and_then(|timeline| timeline.last_turn_reply());
            (outcome, reply)
        };
        on_finished(shared, &worker_id, &outcome, reply.as_deref());
    }
    for worker_id in deferred_workers {
        maybe_release_deferred_parent_notification(shared, &worker_id);
    }
    for worker_id in queued_workers {
        drain_worker_queue(shared, &worker_id);
    }
    for parent_id in due_parents {
        maybe_flush_inbox(shared, &parent_id);
    }
}

/// Called when a human sends a normal message to `agent_id`:
/// - clears `collaborationStopped` and resets `consecutiveWorkerFailures` on root
/// - consumes any `pendingHandoff` brief to prepend to the provider prompt (without cluttering the user bubble).
pub(crate) fn on_human_message(host: &mut Host, agent_id: &str) -> Option<String> {
    let root = root_of(&host.state, agent_id);
    let chain = ancestors_to_root(&host.state, agent_id);
    host.orch.inbox_retry.remove(agent_id);
    host.orch.inbox_retry.remove(&root);
    if agent_id == root
        && let Some(root_agent) = host.state.agents.get_mut(&root)
    {
        if root_agent["collaborationStopped"] == true {
            root_agent["collaborationStopped"] = json!(false);
        }
        if root_agent["subtreeStopped"] == true {
            root_agent["subtreeStopped"] = json!(false);
        }
        if root_agent["consecutiveWorkerFailures"]
            .as_u64()
            .unwrap_or(0)
            > 0
        {
            root_agent["consecutiveWorkerFailures"] = json!(0);
        }
    } else {
        // An explicit human follow-up to a nested worker unblocks internal timeout
        // barriers along its ancestor chain without overriding a user-paused root.
        for anc_id in chain.iter().skip(1) {
            if let Some(anc) = host.state.agents.get_mut(anc_id)
                && anc["subtreeStopped"] == true
            {
                anc["subtreeStopped"] = json!(false);
            }
        }
    }
    let agent = host.state.agents.get_mut(agent_id)?;
    // The user wrote: this one may write to other conversations again.
    if let Some(fields) = agent.as_object_mut() {
        fields.remove("peerRounds");
    }
    if agent["collaborationStopped"] == true {
        agent["collaborationStopped"] = json!(false);
    }
    if agent["subtreeStopped"] == true {
        agent["subtreeStopped"] = json!(false);
    }
    if agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) > 0 {
        agent["consecutiveWorkerFailures"] = json!(0);
    }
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

/// Whole-tree stop barrier: when the user cancels a root conversation that has
/// supervised workers, mark `collaborationStopped = true` on root and stop all
/// running supervised descendants. Canceling a single child worker stops only
/// that worker (and its own descendants) without freezing the parent tree.
/// Returns any descendants that were synchronously force-canceled so the caller
/// can fire `on_finished` outside the `Host` borrow.
pub(crate) fn on_parent_cancel(host: &mut Host, agent_id: &str) -> Vec<String> {
    let root = root_of(&host.state, agent_id);
    promote_subtree_ownership(host, agent_id, "parent_canceled");
    operation::cancel_queued_operations_for_target(&mut host.state, agent_id);
    if agent_id == root {
        let has_children = host.state.agents.values().any(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/rootAgentId").and_then(Value::as_str) == Some(root.as_str())
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && a["id"].as_str() != Some(root.as_str())
        }) || has_pending_worker_spawns_for_root(host, &root);
        if has_children && let Some(root_agent) = host.state.agents.get_mut(&root) {
            root_agent["collaborationStopped"] = json!(true);
        }
    }
    let all_descendants: Vec<String> = host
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
    let mut force_canceled = Vec::new();
    for child_id in all_descendants {
        operation::cancel_queued_operations_for_target(&mut host.state, &child_id);
        let (is_active, waiting_human) =
            host.state
                .agents
                .get(&child_id)
                .map_or((false, false), |a| {
                    let active = matches!(a["status"].as_str(), Some("running" | "initializing"));
                    let waiting = a["pendingPermissions"]
                        .as_array()
                        .is_some_and(|p| !p.is_empty());
                    (active, waiting)
                });
        if is_active {
            if let Some(child) = host.state.agents.get_mut(&child_id) {
                execution::mark_canceled_by_parent(child);
            }
            if waiting_human {
                host.drop_session(&child_id);
                if host.finished(&child_id, &Outcome::Canceled).is_some() {
                    force_canceled.push(child_id.clone());
                }
            } else if host.cancel_single(&child_id) {
                force_canceled.push(child_id.clone());
            }
            host.update_agent(&child_id);
        }
    }
    host.notify_worker_waiters();
    force_canceled
}

/// Persists a full uncommitted diff under `<home>/review-diffs/<worker_id>.diff`
/// when a reviewer's inline preview had to be truncated, pruning older files
/// beyond 16 so disk usage stays bounded.
pub(super) fn write_review_diff_artifact(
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

pub(super) fn remove_review_diff_artifact(home: &Path, worker_id: &str) {
    let _ = fs::remove_file(home.join("review-diffs").join(format!("{worker_id}.diff")));
}

/// When a parent agent is archived, stop and archive its supervised descendants
/// (without deleting dirty worktree folders). Returns the ids of archived children.
pub(crate) fn on_parent_archive(host: &mut Host, agent_id: &str) -> Vec<String> {
    promote_subtree_ownership(host, agent_id, "parent_archived");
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
    operation::cancel_queued_operations_for_target(&mut host.state, agent_id);
    for child_id in &children {
        host.state.inbox.remove(child_id);
        operation::cancel_queued_operations_for_target(&mut host.state, child_id);
        if let Some(child) = host.state.agents.get_mut(child_id) {
            host.orch.settling_workers.remove(child_id);
            child["archivedAt"] = at.clone();
            child["status"] = json!("idle");
            child["pendingPermissions"] = json!([]);
            execution::mark_archived(child);
            if let Some(obj) = child.as_object_mut() {
                obj.remove("turnStartedAt");
                obj.remove("timeoutBaseAt");
            }
        }
        host.drop_session(child_id);
        remove_review_diff_artifact(&host.home, child_id);
    }
    for child_id in &children {
        host.update_agent(child_id);
    }
    children
}

/// The workers that are part of `agent_id`'s conversation, and theirs: shown
/// only with it, they go with it. One promoted, or handed off to, is a
/// conversation of its own, and so is what it started.
pub(crate) fn workers_under(state: &State, agent_id: &str) -> Vec<String> {
    AgentIndex::build(state)
        .workers_under(agent_id)
        .into_iter()
        .map(str::to_owned)
        .collect()
}

fn compute_tree_stats(root: Option<&Value>, descendants: Vec<&Value>) -> Option<Value> {
    if descendants.is_empty() {
        return None;
    }
    let total_workers = descendants.len();
    let active_workers = descendants
        .iter()
        .filter(|a| {
            matches!(a["status"].as_str(), Some("running" | "initializing"))
                || a.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
        })
        .count();

    let now_utc = chrono::Utc::now();
    let mut total_cost_usd = 0.0f64;
    let mut has_cost = false;
    let mut total_duration_ms = 0u64;

    let all_nodes = root.into_iter().chain(descendants);
    for node in all_nodes {
        if let Some(cost) = node
            .pointer("/lastUsage/totalCostUsd")
            .and_then(Value::as_f64)
            .filter(|c| c.is_finite() && *c > 0.0)
        {
            total_cost_usd += cost;
            has_cost = true;
        }
        let persisted_ms = node["totalDurationMs"].as_u64().unwrap_or(0);
        total_duration_ms = total_duration_ms.saturating_add(persisted_ms);
        if matches!(node["status"].as_str(), Some("running" | "initializing"))
            && let Some(started) = node["turnStartedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            let live_ms = (now_utc - started.to_utc()).num_milliseconds().max(0) as u64;
            total_duration_ms = total_duration_ms.saturating_add(live_ms);
        }
    }

    let mut stats = json!({
        "totalWorkers": total_workers,
        "activeWorkers": active_workers,
        "totalDurationMs": total_duration_ms,
    });
    if has_cost {
        let rounded = (total_cost_usd * 1_000_000.0).round() / 1_000_000.0;
        stats["totalCostUsd"] = json!(rounded);
    }
    Some(stats)
}

/// Gives a read-only review or side task one bounded continuation after a
/// provider rejected a tool request.  The continuation is an execution-state
/// transition, rather than a generic retry, so ordinary tool failures and
/// provider failures remain terminal until a caller chooses the next action.
enum RecoveryResult {
    NotApplicable,
    Continued,
    Failed,
}

fn try_recover_policy_interruption(shared: &Shared, agent_id: &str) -> RecoveryResult {
    // Recovery is only a continuation of a completed turn. Canceled and failed
    // outcomes are terminal and must never be resurrected by an old denial row.
    let interruption = {
        let mut host = shared.borrow_mut();
        let Some(agent) = host.state.agents.get(agent_id) else {
            return RecoveryResult::NotApplicable;
        };
        if agent.pointer("/lineage/visibility").and_then(Value::as_str) != Some("supervised")
            || !matches!(
                agent.pointer("/lineage/role").and_then(Value::as_str),
                Some("reviewer" | "side")
            )
            || agent
                .pointer("/lineage/canceledByParent")
                .and_then(Value::as_bool)
                == Some(true)
            || is_collaboration_stopped(&host.state, agent_id)
            || has_active_notifying_subtree(&host.state, agent_id)
        {
            return RecoveryResult::NotApplicable;
        }
        host.timeline(agent_id)
            .ok()
            .and_then(|timeline| timeline.last_turn_interruption_detail())
    };
    let Some(interruption) = interruption else {
        return RecoveryResult::NotApplicable;
    };

    let mut host = shared.borrow_mut();
    let attempt = {
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return RecoveryResult::NotApplicable;
        };
        if !execution::begin_recovery(agent, &interruption) {
            return RecoveryResult::NotApplicable;
        }
        agent["execution"]["recoveryAttempts"].clone()
    };
    let _ = host.persist();
    let message_id = id();
    let prompt = execution::recovery_prompt(&interruption);
    let input = json!({
        "orchestration": {
            "kind": "execution_recovery",
            "reason": "policy_denied",
            "attempt": attempt,
        }
    });
    match crate::host::send_turn(
        shared,
        &mut host,
        agent_id,
        &prompt,
        None,
        Some("orchestration"),
        &json!(message_id),
        &input,
    ) {
        Ok(_) => {
            operation::advance_target_message(&mut host.state, agent_id, &message_id);
            let _ = host.persist();
            RecoveryResult::Continued
        }
        Err(error) => {
            if let Some(agent) = host.state.agents.get_mut(agent_id) {
                execution::finish_turn(agent, &Outcome::failed(error), None);
            }
            let _ = host.persist();
            RecoveryResult::Failed
        }
    }
}

/// Lifecycle hook invoked from `Host::finished` whenever any agent finishes a turn.
pub(crate) fn on_finished(shared: &Shared, agent_id: &str, outcome: &Outcome, reply: Option<&str>) {
    on_finished_with_interruption(shared, agent_id, outcome, reply, None);
}

fn on_finished_with_interruption(
    shared: &Shared,
    agent_id: &str,
    outcome: &Outcome,
    reply: Option<&str>,
    forced_interruption: Option<crate::timeline::TurnInterruption>,
) {
    if forced_interruption.is_none() && matches!(outcome, Outcome::Completed) {
        match try_recover_policy_interruption(shared, agent_id) {
            RecoveryResult::Continued | RecoveryResult::Failed => return,
            RecoveryResult::NotApplicable => {}
        }
    }
    if matches!(outcome, Outcome::Failed { .. }) {
        let mut host = shared.borrow_mut();
        let stranded = host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|agent| agent["continueAt"].is_null());
        if stranded {
            promote_subtree_ownership(&mut host, agent_id, "parent_failed");
        }
        let _ = host.persist();
    }
    let defer_to_own_subtree = {
        let host = shared.borrow();
        let index = AgentIndex::build(&host.state);
        forced_interruption.is_none()
            && matches!(outcome, Outcome::Completed)
            && index.has_active_notifying_subtree(&host.state, agent_id)
    };
    super::followup::on_peer_finished(shared, agent_id, outcome, reply, defer_to_own_subtree);
    let (
        notify_parent,
        parent_id,
        canceled_by_parent,
        active_op_id,
        failure_info,
        worktree_info,
        run_dir_info,
        worker_summary,
    ) = {
        let mut host = shared.borrow_mut();
        let (parent_stranded, user_mention_escalated) = {
            let index = AgentIndex::build(&host.state);
            let stranded = host
                .state
                .agents
                .get(agent_id)
                .and_then(|worker| {
                    worker
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                })
                .and_then(|parent_id| host.state.agents.get(parent_id))
                .map(|parent| {
                    parent["collaborationStopped"] == true
                        || (parent["status"] == "error" && parent["continueAt"].is_null())
                })
                .unwrap_or(false);
            let escalated = host.state.agents.get(agent_id).is_some_and(|agent| {
                execution::user_mention_escalated_with_index(agent, &host.state, &index)
            });
            (stranded, escalated)
        };
        let active_op_id = (!defer_to_own_subtree)
            .then(|| operation::active_operation_for_target(&host.state, agent_id))
            .flatten();
        let op_notify_override = active_op_id
            .as_deref()
            .and_then(|oid| host.state.operations.get(oid))
            .and_then(|op| op["notifyParent"].as_bool());
        let (interruption, scoped_reply, tool_summary) = if !defer_to_own_subtree {
            match host.timeline(agent_id) {
                Ok(tl) => {
                    let intr = forced_interruption.or_else(|| {
                        matches!(outcome, Outcome::Completed)
                            .then(|| tl.last_turn_interruption_detail())
                            .flatten()
                    });
                    let summary = tl.turn_tool_summary(None);
                    (intr, reply.map(str::to_owned), Some(summary))
                }
                Err(_) => (forced_interruption, reply.map(str::to_owned), None),
            }
        } else {
            (None, reply.map(str::to_owned), None)
        };
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return;
        };
        let parent_id = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let effective_notify = op_notify_override.unwrap_or_else(|| is_notifying_worker(agent));
        let notify_parent = effective_notify && parent_id.is_some() && !defer_to_own_subtree;
        let mut persisted_defer = false;
        if defer_to_own_subtree && is_notifying_worker(agent) {
            execution::mark_deferred_parent(
                agent,
                &truncate_chars(scoped_reply.as_deref().unwrap_or_default().trim(), 6000),
            );
            persisted_defer = true;
        }
        let canceled_by_parent = agent
            .pointer("/lineage/canceledByParent")
            .and_then(Value::as_bool)
            == Some(true);
        if canceled_by_parent && let Some(lineage) = agent["lineage"].as_object_mut() {
            lineage.remove("canceledByParent");
        }
        let wt = (!defer_to_own_subtree)
            .then(|| {
                agent
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|d| !d.is_empty())
                    .map(|dir| {
                        (
                            dir.to_owned(),
                            agent
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    })
            })
            .flatten();
        let run_dir = (!defer_to_own_subtree
            && agent.pointer("/lineage/isolation").and_then(Value::as_str) == Some("isolated-dir"))
        .then(|| {
            agent
                .pointer("/lineage/runDir")
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
                .map(str::to_owned)
        })
        .flatten();
        let status = match outcome {
            Outcome::Completed if interruption.is_some() => "interrupted",
            Outcome::Completed => "completed",
            Outcome::Canceled => "canceled",
            Outcome::Failed { .. } => "failed",
        };
        let failure_info = operation::classify_failure(
            outcome,
            interruption.as_ref(),
            agent["continueAt"].as_str(),
        );
        let error = interruption
            .as_ref()
            .map(|detail| detail.message.clone())
            .or_else(|| outcome.failure_message().map(str::to_owned));
        if defer_to_own_subtree {
            execution::mark_waiting(agent);
        } else {
            execution::finish_turn(agent, outcome, interruption.as_ref());
        }
        let full_reply_text = scoped_reply.as_deref().unwrap_or_default().trim();
        let (reply_preview, reply_total_chars, reply_truncated, _) =
            operation::slice_chars(full_reply_text, 0, 6000);
        let ts = now();
        let mut summary = json!({
            "id": id(),
            "kind": "worker",
            "workerId": agent_id,
            "provider": agent["provider"],
            "model": agent["model"],
            "role": agent.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
            "label": agent.pointer("/lineage/label").cloned().unwrap_or_else(|| agent["title"].clone()),
            "isolation": agent.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
            "managedBy": agent.pointer("/lineage/managedBy").cloned().unwrap_or_else(|| json!("user")),
            "mentionTask": agent["lineage"]["mentionTask"],
            "wakeGroupId": agent.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
            "worktreeDir": agent.pointer("/lineage/worktreeDir").cloned().unwrap_or(Value::Null),
            "worktreeBranch": agent.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
            "runDir": agent.pointer("/lineage/runDir").cloned().unwrap_or(Value::Null),
            "status": status,
            "error": error,
            "execution": agent["execution"],
            "workerState": execution::worker_projection_with_context(
                agent,
                parent_stranded,
                user_mention_escalated,
                false,
            ),
            "reply": reply_preview,
            "replyTotalChars": reply_total_chars,
            "replyTruncated": reply_truncated,
            "at": ts,
        });
        if let Some(ref oid) = active_op_id {
            summary["operationId"] = json!(oid);
        }
        if let Some(ref fail) = failure_info {
            summary["failure"] = fail.to_value(ts);
        }
        if let Some(ref ts_val) = tool_summary
            && ts_val["totalCalls"].as_u64().unwrap_or(0) > 0
        {
            summary["toolSummary"] = ts_val.clone();
        }
        let reviewing = agent["reviewScope"].is_array();
        if reviewing {
            remove_review_diff_artifact(&host.home, agent_id);
            if status != "completed" {
                host.orch
                    .review_patches
                    .retain(|(worker, ..)| worker != agent_id);
            }
        }
        if reviewing || interruption.is_some() || persisted_defer {
            let _ = host.persist();
            host.update_agent(agent_id);
        }
        (
            notify_parent,
            parent_id,
            canceled_by_parent,
            active_op_id,
            failure_info,
            wt,
            run_dir,
            summary,
        )
    };

    if let Some((wt_dir, base_sha)) = worktree_info {
        if notify_parent || active_op_id.is_some() {
            let mut host = shared.borrow_mut();
            if notify_parent {
                if let Some(worker) = host.state.agents.get_mut(agent_id) {
                    execution::mark_settling(worker);
                }
                host.orch.settling_workers.insert(agent_id.to_owned());
            }
            if let Some(ref oid) = active_op_id {
                operation::mark_settling(&mut host.state, oid);
            }
            let _ = host.persist();
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let diff = git::diff_summary(&wt_dir, base_sha.as_deref()).await;
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    if let Some(diff) = diff.clone() {
                        delivery::set_diff_stat(worker, diff.clone());
                        let empty = diff["files"].as_array().is_none_or(Vec::is_empty)
                            && diff["additions"].as_u64().unwrap_or(0) == 0
                            && diff["deletions"].as_u64().unwrap_or(0) == 0;
                        if empty && worker["lineage"]["appliedAt"].is_null() {
                            delivery::mark_settled(worker, "empty", false);
                        } else if !empty && worker["lineage"]["settledReason"] == "empty" {
                            delivery::undo_settlement(worker);
                        }
                    }
                }
                if let Some(diff) = diff {
                    host.update_agent(&worker_id);
                    delivery["diffStat"] = diff;
                }
            }
            finish_worker_delivery(
                &shared,
                &worker_id,
                notify_parent,
                parent_id,
                canceled_by_parent,
                active_op_id,
                failure_info,
                delivery,
            );
        });
    } else if let Some(run_dir) = run_dir_info {
        if notify_parent || active_op_id.is_some() {
            let mut host = shared.borrow_mut();
            if notify_parent {
                if let Some(worker) = host.state.agents.get_mut(agent_id) {
                    execution::mark_settling(worker);
                }
                host.orch.settling_workers.insert(agent_id.to_owned());
            }
            if let Some(ref oid) = active_op_id {
                operation::mark_settling(&mut host.state, oid);
            }
            let _ = host.persist();
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let scan_path = std::path::PathBuf::from(&run_dir);
            let artifacts = tokio::task::spawn_blocking(move || scan_run_dir_artifacts(&scan_path))
                .await
                .unwrap_or_default();
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    delivery::set_artifacts(worker, json!(artifacts));
                }
                host.update_agent(&worker_id);
                if !artifacts.is_empty() {
                    delivery["artifacts"] = json!(artifacts);
                }
            }
            finish_worker_delivery(
                &shared,
                &worker_id,
                notify_parent,
                parent_id,
                canceled_by_parent,
                active_op_id,
                failure_info,
                delivery,
            );
        });
    } else {
        finish_worker_delivery(
            shared,
            agent_id,
            notify_parent,
            parent_id,
            canceled_by_parent,
            active_op_id,
            failure_info,
            worker_summary,
        );
    }
}

pub(super) fn finish_worker_delivery(
    shared: &Shared,
    agent_id: &str,
    notify_parent: bool,
    parent_id: Option<String>,
    canceled_by_parent: bool,
    active_op_id: Option<String>,
    failure_info: Option<operation::FailureInfo>,
    delivery: Value,
) {
    if let Some(ref oid) = active_op_id {
        let mut host = shared.borrow_mut();
        let op_phase = match delivery["status"].as_str() {
            Some("interrupted") => operation::OperationPhase::Interrupted,
            Some("failed") => operation::OperationPhase::Failed,
            Some("canceled") => operation::OperationPhase::Canceled,
            _ => operation::OperationPhase::Completed,
        };
        operation::finish_operation(
            &mut host.state,
            oid,
            op_phase,
            failure_info.as_ref(),
            delivery["reply"].as_str().unwrap_or_default(),
            delivery["replyTotalChars"].as_u64().unwrap_or(0) as usize,
            delivery["replyTruncated"] == true,
            delivery.get("toolSummary").cloned(),
            delivery.get("diffStat").cloned(),
            delivery.get("artifacts").cloned(),
        );
        let _ = host.persist();
    }

    if notify_parent && let Some(parent_id) = parent_id {
        let failed = delivery["status"] == "failed";
        let interrupted = delivery["status"] == "interrupted";
        let canceled = delivery["status"] == "canceled";
        let (breaker_active, parent_stopped, canceled_children, nested_escalation) = {
            let mut host = shared.borrow_mut();
            let mut settling_cleared = host.orch.settling_workers.remove(agent_id);
            if let Some(worker) = host.state.agents.get_mut(agent_id) {
                settling_cleared = settling_cleared
                    || worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true);
                execution::clear_settling(worker);
            }
            let cleared_deferred = host
                .state
                .agents
                .get_mut(agent_id)
                .and_then(|a| a["lineage"].as_object_mut())
                .is_some_and(|lineage| {
                    let a = lineage.remove("deferredParentNotification").is_some();
                    let b = lineage.remove("deferredReply").is_some();
                    a || b
                });
            let exists = host
                .state
                .agents
                .get(&parent_id)
                .is_some_and(|p| p["archivedAt"].is_null());
            if !exists {
                if cleared_deferred || settling_cleared {
                    let _ = host.persist();
                }
                host.notify_worker_waiters();
                return;
            }
            let root = root_of(&host.state, &parent_id);
            let parent_stopped = is_collaboration_stopped(&host.state, &parent_id)
                || host
                    .state
                    .agents
                    .get(&parent_id)
                    .is_some_and(|p| p["status"] == "error");
            if !canceled || (!parent_stopped && !canceled_by_parent) {
                let queue = host.state.inbox.entry(parent_id.clone()).or_default();
                let _ = inbox::enqueue_delivery(queue, delivery, MAX_INBOX_PER_PARENT);
            }
            let mut breaker_active = false;
            let mut just_tripped = false;
            if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                if failed {
                    let prev = parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0);
                    let count = prev + 1;
                    parent["consecutiveWorkerFailures"] = json!(count);
                    if count >= MAX_CONSECUTIVE_FAILURES {
                        breaker_active = true;
                        just_tripped = prev < MAX_CONSECUTIVE_FAILURES;
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                    }
                } else if !canceled && !interrupted {
                    parent["consecutiveWorkerFailures"] = json!(0);
                }
            }
            let mut canceled_children: Vec<String> = Vec::new();
            let mut nested_escalation: Option<(String, Value)> = None;
            if just_tripped {
                promote_subtree_ownership(&mut host, &parent_id, "circuit_breaker");
                let msg = format!(
                    "Worker circuit breaker paused automatic wakeups after {MAX_CONSECUTIVE_FAILURES} consecutive failures. Review worker logs or resume collaboration."
                );
                let _ = host.append(
                    &parent_id,
                    json!({
                        "type": "notification",
                        "message": msg,
                    }),
                );
                let is_scheduled_root = host
                    .state
                    .agents
                    .get(&parent_id)
                    .and_then(|p| p.pointer("/labels/aries.schedule-id"))
                    .is_some_and(|v| !v.is_null());
                if is_scheduled_root {
                    crate::schedule::fail_run(&mut host, &parent_id, &msg);
                    canceled_children = teardown_automation_children(&mut host, &parent_id, true);
                    let root_active = host.state.agents.get(&parent_id).is_some_and(|p| {
                        matches!(p["status"].as_str(), Some("running" | "initializing"))
                    });
                    if root_active {
                        host.drop_session(&parent_id);
                        let outcome =
                            Outcome::failed_with(crate::provider::FailureKind::Fatal, msg.clone());
                        let _ = host.finished(&parent_id, &outcome);
                    } else if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                        parent["status"] = json!("error");
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                        parent["updatedAt"] = now();
                        let outcome = Outcome::failed(msg.clone());
                        execution::finish_turn(parent, &outcome, None);
                    }
                } else if let Some(parent_snapshot) = host.state.agents.get(&parent_id).cloned()
                    && is_notifying_worker(&parent_snapshot)
                    && let Some(grandparent_id) = parent_snapshot
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                {
                    // If a nested notifying worker's own circuit breaker trips, tear down
                    // its remaining children, stop it if active, and report its failure up
                    // to its parent so an automation or waiting root never stalls.
                    canceled_children = teardown_automation_children(&mut host, &parent_id, true);
                    let parent_active = matches!(
                        parent_snapshot["status"].as_str(),
                        Some("running" | "initializing")
                    );
                    if parent_active {
                        host.drop_session(&parent_id);
                        let outcome =
                            Outcome::failed_with(crate::provider::FailureKind::Fatal, msg.clone());
                        let _ = host.finished(&parent_id, &outcome);
                    } else if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                        parent["status"] = json!("error");
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                        parent["updatedAt"] = now();
                        let outcome = Outcome::failed(msg.clone());
                        execution::finish_turn(parent, &outcome, None);
                    }
                    let escalated = json!({
                        "id": id(),
                        "workerId": parent_id,
                        "provider": parent_snapshot["provider"],
                        "model": parent_snapshot["model"],
                        "role": parent_snapshot.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
                        "label": parent_snapshot.pointer("/lineage/label").cloned().unwrap_or_else(|| parent_snapshot["title"].clone()),
                        "isolation": parent_snapshot.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
                        "wakeGroupId": parent_snapshot.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
                        "worktreeDir": parent_snapshot.pointer("/lineage/worktreeDir").cloned().unwrap_or(Value::Null),
                        "worktreeBranch": parent_snapshot.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
                        "runDir": parent_snapshot.pointer("/lineage/runDir").cloned().unwrap_or(Value::Null),
                        "status": "failed",
                        "error": msg,
                        "reply": "",
                        "at": now(),
                    });
                    nested_escalation = Some((grandparent_id, escalated));
                }
                // Notify immediately AFTER any `host.finished(...)` call so `note_now`
                // clears any delayed failure push and sends exactly one immediate alert.
                if let Some(note) = crate::push::note_of(
                    &host.state,
                    &parent_id,
                    aries_push::Kind::Failed,
                    msg,
                    None,
                ) {
                    host.push.note_now(note);
                }
            }
            let _ = host.persist();
            host.update_agent(&parent_id);
            if root != parent_id {
                host.update_agent(&root);
            }
            host.notify_worker_waiters();
            (
                breaker_active,
                parent_stopped,
                canceled_children,
                nested_escalation,
            )
        };
        for child_id in canceled_children {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some((grandparent_id, escalated)) = nested_escalation {
            finish_worker_delivery(
                shared,
                &parent_id,
                true,
                Some(grandparent_id),
                false,
                None,
                None,
                escalated,
            );
        }
        if !breaker_active && !parent_stopped {
            maybe_flush_inbox(shared, &parent_id);
        }
        {
            let mut host = shared.borrow_mut();
            let parent_idle =
                host.state.agents.get(&parent_id).is_some_and(|p| {
                    !matches!(p["status"].as_str(), Some("running" | "initializing"))
                });
            let inbox_empty = host.state.inbox.get(&parent_id).is_none_or(Vec::is_empty);
            let waiting_none = AgentIndex::build(&host.state)
                .active_notifying_workers(&host.state, &parent_id)
                == 0;
            if parent_idle && inbox_empty && waiting_none {
                refresh_unapplied_direct_workers(&mut host, &parent_id);
            }
        }
    } else if let Some(parent_id) = parent_id {
        {
            let mut host = shared.borrow_mut();
            let root = root_of(&host.state, &parent_id);
            host.update_agent(&parent_id);
            if root != parent_id {
                host.update_agent(&root);
            }
            host.notify_worker_waiters();
        }
        maybe_release_deferred_parent_notification(shared, &parent_id);
    } else {
        let mut host = shared.borrow_mut();
        host.orch.settling_workers.remove(agent_id);
        if let Some(worker) = host.state.agents.get_mut(agent_id) {
            execution::clear_settling(worker);
        }
        let _ = host.persist();
        host.notify_worker_waiters();
    }

    drain_worker_queue_inner(shared, agent_id, canceled_by_parent);
    maybe_flush_inbox(shared, agent_id);
    {
        let mut host = shared.borrow_mut();
        let agent_idle = host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|a| !matches!(a["status"].as_str(), Some("running" | "initializing")));
        let inbox_empty = host.state.inbox.get(agent_id).is_none_or(Vec::is_empty);
        let waiting_none =
            AgentIndex::build(&host.state).active_notifying_workers(&host.state, agent_id) == 0;
        if agent_idle && inbox_empty && waiting_none {
            refresh_unapplied_direct_workers(&mut host, agent_id);
        }
        host.notify_worker_waiters();
    }
}

pub(crate) fn drain_worker_queue(shared: &Shared, worker_id: &str) {
    drain_worker_queue_inner(shared, worker_id, false);
}

fn drain_worker_queue_inner(shared: &Shared, worker_id: &str, canceled_by_parent: bool) {
    let mut host = shared.borrow_mut();
    let eligible = host.state.agents.get(worker_id).is_some_and(|w| {
        w["archivedAt"].is_null()
            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
            && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
            && !is_collaboration_stopped(&host.state, worker_id)
    });
    if !eligible {
        return;
    }
    let has_queued = host
        .state
        .worker_queues
        .get(worker_id)
        .is_some_and(|q| !q.is_empty());
    if !has_queued {
        host.state.worker_queues.remove(worker_id);
        return;
    }
    let head_is_interrupt = host
        .state
        .worker_queues
        .get(worker_id)
        .and_then(|q| q.first())
        .and_then(|item| item["operationId"].as_str())
        .and_then(|oid| host.state.operations.get(oid))
        .and_then(|op| op["deliveryMode"].as_str())
        == Some("interrupt");
    let last_phase = host
        .state
        .agents
        .get(worker_id)
        .map(execution::ExecutionState::from_agent)
        .map(|exec| exec.phase);
    let should_brake = match last_phase {
        Some(execution::ExecutionPhase::Failed | execution::ExecutionPhase::Interrupted) => true,
        Some(execution::ExecutionPhase::Canceled) => !canceled_by_parent && !head_is_interrupt,
        _ => false,
    };
    if should_brake {
        operation::cancel_queued_operations_for_target(&mut host.state, worker_id);
        let _ = host.persist();
        host.update_agent(worker_id);
        host.notify_worker_waiters();
        return;
    }
    let next_item = {
        let Some(queue) = host.state.worker_queues.get_mut(worker_id) else {
            return;
        };
        if queue.is_empty() {
            host.state.worker_queues.remove(worker_id);
            return;
        }
        let item = queue.remove(0);
        if queue.is_empty() {
            host.state.worker_queues.remove(worker_id);
        }
        item
    };
    let text = next_item["text"].as_str().unwrap_or_default().to_owned();
    let provider_prompt = next_item["providerPrompt"].as_str().map(str::to_owned);
    let op_id = next_item["operationId"].as_str().map(str::to_owned);
    let message_id = id();
    match host::send_turn(
        shared,
        &mut host,
        worker_id,
        &text,
        provider_prompt,
        None,
        &json!(message_id),
        &json!({}),
    ) {
        Ok(_) => {
            if let Some(oid) = op_id {
                operation::mark_dispatched(
                    &mut host.state,
                    &oid,
                    &message_id,
                    operation::DeliveryKind::Dispatched,
                );
            }
            let _ = host.persist();
            host.update_agent(worker_id);
        }
        Err(err) => {
            if let Some(oid) = op_id {
                let fail = operation::FailureInfo {
                    reason: operation::FailureReason::ProviderError,
                    retryable: true,
                    detail: truncate_chars(&err, 240),
                    reset_at: None,
                };
                operation::finish_operation(
                    &mut host.state,
                    &oid,
                    operation::OperationPhase::Failed,
                    Some(&fail),
                    "",
                    0,
                    false,
                    None,
                    None,
                    None,
                );
            }
            let _ = host.persist();
            eprintln!("Could not dispatch queued follow-up to {worker_id}: {err}");
        }
    }
}

/// If `agent_id` is an idle notifying worker that previously deferred notifying its own parent
/// while waiting on its subtree, and its entire notifying subtree + inbox are now empty (e.g.,
/// its last child was canceled by parent, promoted, or archived), release the deferred completion
/// upward so its parent never stalls indefinitely.
pub(crate) fn maybe_release_deferred_parent_notification(shared: &Shared, agent_id: &str) {
    let deferred_reply: Option<String> = {
        let host = shared.borrow();
        let should_release = host.state.agents.get(agent_id).is_some_and(|a| {
            a["archivedAt"].is_null()
                && a["status"] == "idle"
                && is_notifying_worker(a)
                && a.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                && a.pointer("/lineage/deferredParentNotification")
                    .and_then(Value::as_bool)
                    == Some(true)
        }) && !is_collaboration_stopped(&host.state, agent_id)
            && !has_active_notifying_subtree(&host.state, agent_id);
        if !should_release {
            return;
        }
        // Keep `deferredParentNotification` / `deferredReply` persisted on disk until
        // `finish_worker_delivery` durably enqueues the delivery into `state.inbox[parent_id]`.
        host.state
            .agents
            .get(agent_id)
            .and_then(|a| a.pointer("/lineage/deferredReply"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    on_finished(
        shared,
        agent_id,
        &Outcome::Completed,
        deferred_reply.as_deref(),
    );
}

pub(crate) fn on_permission_asked(shared: &Shared, agent_id: &str) {
    let parent_to_unblock = {
        let mut host = shared.borrow_mut();
        operation::mark_waiting_human(&mut host.state, agent_id);
        let _ = host.persist();
        host.notify_worker_waiters();
        host.state.agents.get(agent_id).and_then(|agent| {
            let group = agent
                .pointer("/lineage/wakeGroupId")
                .and_then(Value::as_str)
                .filter(|g| !g.is_empty())?;
            let parent_id = agent
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())?;
            let has_waiting = host.state.inbox.get(parent_id).is_some_and(|q| {
                q.iter()
                    .any(|item| item["wakeGroupId"].as_str() == Some(group))
            });
            has_waiting.then(|| parent_id.to_owned())
        })
    };
    if let Some(parent_id) = parent_to_unblock {
        maybe_flush_inbox(shared, &parent_id);
    }
}

pub(crate) fn on_permission_settled(shared: &Shared, agent_id: &str) {
    {
        let mut host = shared.borrow_mut();
        let no_pending = host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|a| a["pendingPermissions"].as_array().is_none_or(Vec::is_empty));
        if no_pending {
            operation::mark_resumed_running(&mut host.state, agent_id);
        }
        host.notify_worker_waiters();
    }
    maybe_flush_inbox(shared, agent_id);
}

/// Attempts to flush ready deliveries from `state.inbox[parent_id]` into ONE
/// coalesced turn on `parent_id`, respecting:
/// - Defer-not-Skip (waits while parent is busy or has pending permissions/questions)
/// - Whole-tree stop barrier (`collaborationStopped`) & circuit breaker
/// - Cohort Barrier (all workers sharing a `wakeGroupId` settle before waking parent)
/// - Unforgeable host provenance envelope.
pub(crate) fn maybe_flush_inbox(shared: &Shared, parent_id: &str) {
    struct BoardIndexItem {
        id: String,
        kind: String,
        title: String,
        summary: String,
        abs_path: String,
    }
    let (mut batch, waiting_siblings, board_index): (
        Vec<Value>,
        Vec<Value>,
        Option<(String, Vec<BoardIndexItem>)>,
    ) = {
        let mut host = shared.borrow_mut();
        let Some(parent) = host.state.agents.get(parent_id) else {
            return;
        };
        if !parent["archivedAt"].is_null() {
            return;
        }
        if parent["status"] == "running"
            || parent["status"] == "initializing"
            || parent["status"] == "error"
        {
            return;
        }
        if parent["pendingPermissions"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        {
            return;
        }
        if host
            .orch
            .active_waiters
            .get(parent_id)
            .copied()
            .unwrap_or(0)
            > 0
        {
            return;
        }
        if is_collaboration_stopped(&host.state, parent_id) {
            return;
        }
        if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= MAX_CONSECUTIVE_FAILURES {
            return;
        }
        let Some(queued) = host.state.inbox.get(parent_id) else {
            drop(host);
            maybe_release_deferred_parent_notification(shared, parent_id);
            return;
        };
        let (active_groups, all_waiting_siblings) =
            inbox::active_blocking_groups(&host.state, parent_id);
        let claim = inbox::claim_ready_batch(queued, &active_groups);
        let (ready, still_waiting) = match claim {
            inbox::BatchClaim::Empty => {
                drop(host);
                maybe_release_deferred_parent_notification(shared, parent_id);
                return;
            }
            inbox::BatchClaim::Blocked => {
                return;
            }
            inbox::BatchClaim::PeerSingle { peer, remaining } => {
                if remaining.is_empty() {
                    host.state.inbox.remove(parent_id);
                } else {
                    host.state.inbox.insert(parent_id.to_owned(), remaining);
                }
                let _ = host.persist();
                drop(host);
                if let Err(error) = followup::deliver_queued_peer(shared, parent_id, &peer) {
                    let mut host = shared.borrow_mut();
                    let attempts = host
                        .orch
                        .inbox_retry
                        .get(parent_id)
                        .map_or(0, |(count, _)| *count)
                        .saturating_add(1);
                    if attempts >= MAX_INBOX_WAKE_RETRIES {
                        host.orch.inbox_retry.remove(parent_id);
                        promote_subtree_ownership(&mut host, parent_id, "inbox_wake_failed");
                        if let Some(parent) = host.state.agents.get_mut(parent_id) {
                            parent["requiresAttention"] = json!(true);
                            parent["attentionReason"] = json!("error");
                        }
                        let _ = host.append(
                            parent_id,
                            json!({
                                "type": "notification",
                                "message": format!(
                                    "Stopped retrying automatic inbox delivery after {MAX_INBOX_WAKE_RETRIES} failed attempts ({error})."
                                ),
                            }),
                        );
                        let _ = host.persist();
                        host.update_agent(parent_id);
                        refresh_unapplied_direct_workers(&mut host, parent_id);
                    } else {
                        let queue = host.state.inbox.entry(parent_id.to_owned()).or_default();
                        queue.push(peer);
                        let delay_secs = (2u64 << attempts.saturating_sub(1).min(4)).min(30);
                        host.orch.inbox_retry.insert(
                            parent_id.to_owned(),
                            (attempts, Instant::now() + Duration::from_secs(delay_secs)),
                        );
                        let _ = host.persist();
                    }
                    eprintln!("Could not deliver queued peer message to {parent_id}: {error}");
                }
                return;
            }
            inbox::BatchClaim::WorkerBatch { ready, remaining } => (ready, remaining),
        };
        if still_waiting.is_empty() {
            host.state.inbox.remove(parent_id);
        } else {
            host.state.inbox.insert(parent_id.to_owned(), still_waiting);
        }
        let batch_groups: std::collections::HashSet<&str> = ready
            .iter()
            .filter_map(|item| item["wakeGroupId"].as_str().filter(|g| !g.is_empty()))
            .collect();
        let relevant_waiting: Vec<Value> = all_waiting_siblings
            .into_iter()
            .filter(|w| {
                w["group"]
                    .as_str()
                    .is_some_and(|g| batch_groups.contains(g))
            })
            .collect();
        let root = root_of(&host.state, parent_id);
        let board_index = host.state.boards.get(&root).and_then(|board| {
            let items = board["items"].as_array()?;
            if items.is_empty() {
                return None;
            }
            let bdir = board_dir(&host.home, &root);
            let sdir = board_shared_dir(&host.home, &root);
            let sdir_str = fs::canonicalize(&sdir)
                .unwrap_or(sdir)
                .display()
                .to_string();
            let recent: Vec<BoardIndexItem> = items
                .iter()
                .rev()
                .take(15)
                .rev()
                .map(|it| {
                    let id = it["id"].as_str().unwrap_or_default().to_owned();
                    let kind = it["kind"].as_str().unwrap_or("note").to_owned();
                    let title = it["title"].as_str().unwrap_or_default().to_owned();
                    let summary = truncate_chars(it["summary"].as_str().unwrap_or_default(), 140);
                    let rel = it["path"].as_str().unwrap_or_default();
                    let abs = bdir.join(rel);
                    let abs_path = fs::canonicalize(&abs).unwrap_or(abs).display().to_string();
                    BoardIndexItem {
                        id,
                        kind,
                        title,
                        summary,
                        abs_path,
                    }
                })
                .collect();
            Some((sdir_str, recent))
        });
        let _ = host.persist();
        (ready, relevant_waiting, board_index)
    };

    if batch
        .iter()
        .any(|item| item["mentionTask"].is_string() && item["managedBy"] == "agent")
    {
        let mut host = shared.borrow_mut();
        if !can_manage_mention(&host, parent_id) {
            return_mentions_to_user(&mut host, &mut batch);
        }
    }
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
         and decide whether to follow up (`aries_orch` `send` or `aries worker send <id>`) or report back to the user.\n",
    );
    let item_has_changes = |item: &Value| {
        item.pointer("/diffStat/files")
            .and_then(Value::as_array)
            .is_some_and(|f| !f.is_empty())
            || item
                .pointer("/diffStat/additions")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            || item
                .pointer("/diffStat/deletions")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            || item["artifacts"].as_array().is_some_and(|a| !a.is_empty())
    };
    let has_agent_unapplied = batch
        .iter()
        .any(|item| item_has_changes(item) && item["managedBy"] == "agent");
    let has_user_unapplied = batch
        .iter()
        .any(|item| item_has_changes(item) && item["managedBy"] == "user");
    if has_agent_unapplied {
        envelope_prompt.push_str(
            "Unapplied changes exist in isolated worker worktree(s). Inspect with diff/read and call apply before telling the user changes are done.\n",
        );
    }
    if has_user_unapplied {
        envelope_prompt.push_str(
            "User-owned unapplied changes exist in isolated worker worktree(s). Do not call apply; summarize so the user can review and apply.\n",
        );
    }
    let mut structured_workers: Vec<Value> = Vec::with_capacity(batch.len());
    for (idx, item) in batch.iter().enumerate() {
        let wid = item["workerId"].as_str().unwrap_or_default();
        let prov = item["provider"].as_str().unwrap_or_default();
        let model = item["model"].as_str().unwrap_or_default();
        let role = item["role"].as_str().unwrap_or("worker");
        let label = item["label"].as_str().unwrap_or(wid);
        let status = item["status"].as_str().unwrap_or("completed");
        let isolation = item["isolation"].as_str().unwrap_or("shared-readonly");
        let group = item["wakeGroupId"].as_str();
        let reply = item["reply"].as_str().unwrap_or_default();
        let err = item["error"].as_str();
        let mut entry = json!({
            "workerId": wid,
            "label": label,
            "provider": prov,
            "role": role,
            "status": status,
            "isolation": isolation,
        });
        if !model.is_empty() {
            entry["model"] = json!(model);
        }
        if let Some(g) = group.filter(|s| !s.is_empty()) {
            entry["group"] = json!(g);
        }
        if let Some(diff) = item.get("diffStat").filter(|d| d.is_object()) {
            entry["diffStat"] = diff.clone();
        }
        if let Some(execution) = item.get("execution").filter(|value| value.is_object()) {
            entry["execution"] = execution.clone();
        }
        if let Some(worker_state) = item.get("workerState").filter(|value| value.is_object()) {
            entry["workerState"] = worker_state.clone();
        }
        if let Some(e) = err.filter(|s| !s.is_empty()) {
            entry["error"] = json!(e);
        }
        structured_workers.push(entry);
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
        if let Some(task) = item["mentionTask"].as_str() {
            envelope_prompt.push_str(&format!(
                "- The user named this worker directly. Original task (quoted): {}\n",
                json!(task)
            ));
            envelope_prompt.push_str(if item["managedBy"] == "agent" {
                "- Check the result against that task and own the final response. Integrate only verified, requested changes within existing permissions and approvals. Report any remaining work.\n"
            } else {
                "- Verify and summarize the answer. Leave any changes for the user to handle.\n"
            });
        }
        if let Some(wt_dir) = item["worktreeDir"].as_str().filter(|d| !d.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree dir: `{wt_dir}`\n"));
        }
        if let Some(branch) = item["worktreeBranch"].as_str().filter(|b| !b.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree branch: `{branch}`\n"));
        }
        if let Some(run_dir) = item["runDir"].as_str().filter(|d| !d.is_empty()) {
            envelope_prompt.push_str(&format!("- Run dir: `{run_dir}`\n"));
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
        if let Some(arts) = item["artifacts"].as_array().filter(|a| !a.is_empty()) {
            let names: Vec<&str> = arts
                .iter()
                .filter_map(|a| a["relativePath"].as_str())
                .take(15)
                .collect();
            envelope_prompt.push_str(&format!(
                "- Produced artifacts ({}): {}\n",
                arts.len(),
                names.join(", ")
            ));
        }
        if let Some(op_id) = item["operationId"].as_str().filter(|s| !s.is_empty()) {
            envelope_prompt.push_str(&format!("- Operation: `{op_id}`\n"));
        }
        if let Some(fail) = item.get("failure").filter(|f| f.is_object()) {
            let reason = fail["reason"].as_str().unwrap_or("unknown");
            let retryable = fail["retryable"] == true;
            let reset_part = fail["resetAt"]
                .as_str()
                .map(|r| format!(", resetAt={r}"))
                .unwrap_or_default();
            envelope_prompt.push_str(&format!(
                "- Failure cause: `{reason}` (retryable={retryable}{reset_part})\n"
            ));
        }
        if let Some(err) = err {
            envelope_prompt.push_str(&format!("- Error: {err}\n"));
        }
        if let Some(ts_val) = item.get("toolSummary").filter(|t| t.is_object()) {
            let total = ts_val["totalCalls"].as_u64().unwrap_or(0);
            let failed_calls = ts_val["failedCalls"].as_u64().unwrap_or(0);
            let mut bits = vec![format!("{total} tool call(s), {failed_calls} failed")];
            if let Some(files) = ts_val["editedFiles"].as_array().filter(|f| !f.is_empty()) {
                let list: Vec<&str> = files.iter().filter_map(Value::as_str).take(8).collect();
                bits.push(format!("edited: {}", list.join(", ")));
            }
            if let Some(cmds) = ts_val["commands"].as_array().filter(|c| !c.is_empty()) {
                let list: Vec<String> = cmds
                    .iter()
                    .filter_map(|c| {
                        let cmd = c["command"].as_str()?;
                        let st = c["status"].as_str().unwrap_or("completed");
                        let code = c["exitCode"]
                            .as_i64()
                            .map(|n| format!(" exit={n}"))
                            .unwrap_or_default();
                        Some(format!("`{cmd}` ({st}{code})"))
                    })
                    .take(4)
                    .collect();
                if !list.is_empty() {
                    bits.push(format!("commands: {}", list.join("; ")));
                }
            }
            if let Some(last_err) = ts_val["lastError"].as_str().filter(|s| !s.is_empty()) {
                bits.push(format!("lastError: {last_err}"));
            }
            envelope_prompt.push_str(&format!("- Execution evidence: {}\n", bits.join(" · ")));
        }
        if !reply.is_empty() {
            envelope_prompt.push_str("\nOutput:\n");
            envelope_prompt.push_str(reply);
            envelope_prompt.push('\n');
        }
        if item["replyTruncated"] == true {
            let shown = reply.chars().count();
            let total = item["replyTotalChars"].as_u64().unwrap_or(shown as u64);
            envelope_prompt.push_str(&format!(
                "\n(Output truncated: showing 0..{shown} of {total} chars. Read remaining with `aries_orch` `{{\"action\":\"read\",\"workerId\":\"{wid}\",\"offset\":{shown}}}` or `aries worker read {wid} --offset {shown}`)\n"
            ));
        } else {
            envelope_prompt.push_str(&format!(
                "\n(Full transcript: `aries_orch` `read` or `aries worker read {wid} --full`)\n"
            ));
        }
        let has_changes = item_has_changes(item);
        if status == "completed" && has_changes && item["managedBy"] == "agent" {
            envelope_prompt.push_str(&format!(
                "Next: inspect changes (`aries_orch` `diff`/`artifacts` on `{wid}`) and integrate verified changes with `apply`, or follow up with `send`.\n"
            ));
        } else if status == "completed" && has_changes && item["managedBy"] == "user" {
            envelope_prompt.push_str(
                "Next: user-owned changes — do not call apply; summarize so the user can review and apply.\n",
            );
        } else if matches!(status, "failed" | "interrupted") {
            envelope_prompt.push_str(&format!(
                "Next: inspect failure/transcript (`read` on `{wid}`), then either follow up with `send`, delegate to another provider, or report blockers to the user.\n"
            ));
        }
    }
    if !waiting_siblings.is_empty() {
        envelope_prompt.push_str("\n### Siblings Still Waiting on User Approval\n");
        for sib in &waiting_siblings {
            let wid = sib["workerId"].as_str().unwrap_or_default();
            let label = sib["label"].as_str().unwrap_or(wid);
            let prov = sib["provider"].as_str().unwrap_or_default();
            let tools: Vec<&str> = sib["tools"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            envelope_prompt.push_str(&format!(
                "- `{wid}` {label} ({prov}) is paused waiting on user approval for: {}. Its result will arrive automatically once approved.\n",
                tools.join(", ")
            ));
        }
    }
    if let Some((shared_dir, recent_items)) = board_index {
        envelope_prompt.push_str(&format!("\n### Shared Board (`{shared_dir}`)\n"));
        for BoardIndexItem {
            id: item_id,
            kind,
            title,
            summary,
            abs_path,
        } in recent_items
        {
            if summary.is_empty() {
                envelope_prompt.push_str(&format!(
                    "- [`{item_id}`] ({kind}) {title} — `{abs_path}`\n"
                ));
            } else {
                envelope_prompt.push_str(&format!(
                    "- [`{item_id}`] ({kind}) {title}: {summary} — `{abs_path}`\n"
                ));
            }
        }
        envelope_prompt.push_str(
            "(Read full board items directly from those paths or via `aries_orch` `board` `op: \"read\"` / `aries board read <itemId>`.)\n",
        );
    }

    let mut host = shared.borrow_mut();
    let msg_id = id();
    let meta = json!({
        "orchestration": {
            "workers": structured_workers,
        }
    });
    match host::send_turn(
        shared,
        &mut host,
        parent_id,
        &visible,
        Some(envelope_prompt),
        Some("orchestration"),
        &json!(msg_id),
        &meta,
    ) {
        Ok(_) => {
            operation::advance_target_message(&mut host.state, parent_id, &msg_id);
            host.orch.inbox_retry.remove(parent_id);
            let _ = host.persist();
            host.update_agent(parent_id);
        }
        Err(err) => {
            eprintln!("Could not deliver coalesced worker results to {parent_id}: {err}");
            let attempts = host
                .orch
                .inbox_retry
                .get(parent_id)
                .map_or(0, |(count, _)| *count)
                .saturating_add(1);
            if attempts >= MAX_INBOX_WAKE_RETRIES {
                host.orch.inbox_retry.remove(parent_id);
                promote_subtree_ownership(&mut host, parent_id, "inbox_wake_failed");
                for item in &batch {
                    if let Some(wid) = item["workerId"].as_str() {
                        let promoted = if let Some(worker) = host.state.agents.get_mut(wid)
                            && (worker.pointer("/lineage/managedBy").and_then(Value::as_str)
                                == Some("agent")
                                || execution::ExecutionState::from_agent(worker).owner
                                    == execution::Ownership::Agent)
                        {
                            execution::promote_to_user(worker, "inbox_wake_failed");
                            true
                        } else {
                            false
                        };
                        if promoted {
                            host.update_agent(wid);
                        }
                    }
                }
                if let Some(parent) = host.state.agents.get_mut(parent_id) {
                    parent["requiresAttention"] = json!(true);
                    parent["attentionReason"] = json!("error");
                }
                let _ = host.append(
                    parent_id,
                    json!({
                        "type": "notification",
                        "message": format!(
                            "Stopped retrying automatic worker result delivery after {MAX_INBOX_WAKE_RETRIES} failed attempts ({err}). Any unapplied worker changes have been handed off to you to review and apply."
                        ),
                    }),
                );
                let _ = host.persist();
                host.update_agent(parent_id);
                refresh_unapplied_direct_workers(&mut host, parent_id);
            } else {
                let mut back = batch;
                return_mentions_to_user(&mut host, &mut back);
                if let Some(existing) = host.state.inbox.remove(parent_id) {
                    back.extend(existing);
                }
                host.state.inbox.insert(parent_id.to_owned(), back);
                let delay_secs = (2u64 << attempts.saturating_sub(1).min(4)).min(30);
                host.orch.inbox_retry.insert(
                    parent_id.to_owned(),
                    (attempts, Instant::now() + Duration::from_secs(delay_secs)),
                );
                let _ = host.persist();
                host.update_agent(parent_id);
            }
        }
    }
}
