use super::{
    Host, OrchestrationRuntime,
    artifacts::ArtifactCache,
    checkouts::CheckoutWatch,
    now,
    projection::ProjectionCache,
    sessions::SessionPool,
    storage::{StorageEngine, save_timeline_with},
};
use crate::{
    provider,
    state::{State, id},
};
use serde_json::{Value, json};
use std::{collections::HashSet, io, path::PathBuf};
use tokio::sync::broadcast;

impl Host {
    pub fn new(home: PathBuf, mut state: State) -> io::Result<Self> {
        state.reconcile();
        let config = crate::roles::initialize(&home)?;
        let limits = crate::orchestration::Limits::from_config(&config);
        let mut interrupted_deliveries: Vec<(String, Value)> = Vec::new();
        let mut legacy_peer_deliveries: Vec<(String, Value)> = Vec::new();
        for (agent_id, agent) in state.agents.iter_mut() {
            limits.sync_failure_limit(agent);
            let legacy_inbox = agent
                .as_object_mut()
                .and_then(|record| record.remove("peerInbox"));
            if let Some(items) = legacy_inbox.as_ref().and_then(Value::as_array).cloned() {
                for item in items {
                    if let (Some(from), Some(text)) = (item["from"].as_str(), item["text"].as_str())
                    {
                        legacy_peer_deliveries.push((
                            agent_id.clone(),
                            json!({
                                "kind": "peer",
                                "from": from,
                                "text": text,
                                "at": now(),
                            }),
                        ));
                    }
                }
            }
            crate::orchestration::execution::ensure(agent);
            if let Some(route) = crate::orchestration::execution::return_route(agent) {
                crate::orchestration::execution::set_return_route(
                    agent,
                    &route.to,
                    &route.message_id,
                );
            }
            if let Some(record) = agent.as_object_mut() {
                record.remove("peerReturn");
            }
            let cut_short = agent["status"] == "running" || agent["status"] == "initializing";
            let is_active_notifying = cut_short
                && agent["archivedAt"].is_null()
                && crate::orchestration::is_notifying_worker(agent);
            if cut_short {
                let restart_failure = crate::provider::Outcome::failed(
                    "The Aries service restarted while this agent was running",
                );
                if is_active_notifying {
                    agent["status"] = json!("error");
                    agent["requiresAttention"] = json!(true);
                    agent["attentionReason"] = json!("error");
                    crate::orchestration::execution::finish_turn(agent, &restart_failure, None);
                    if let Some(parent_id) = agent
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        interrupted_deliveries.push((
                            parent_id,
                            json!({
                                "id": id(),
                                "workerId": agent_id,
                                "provider": agent["provider"],
                                "model": agent["model"],
                                "role": agent.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
                                "label": agent.pointer("/lineage/label").cloned().unwrap_or_else(|| agent["title"].clone()),
                                "isolation": agent.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
                                "wakeGroupId": agent.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
                                "worktreeBranch": agent.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
                                "status": "failed",
                                "error": "The Aries service restarted while this worker was running",
                                "reply": "",
                                "at": now(),
                            }),
                        ));
                    }
                } else {
                    agent["status"] = json!("idle");
                    crate::orchestration::execution::finish_turn(agent, &restart_failure, None);
                }
            }
            if let Some(lineage) = agent["lineage"].as_object_mut() {
                lineage.remove("cleaning");
            }
            if let Some(obj) = agent.as_object_mut() {
                obj.remove("turnStartedAt");
                obj.remove("timeoutBaseAt");
            }
            agent["pendingPermissions"] = json!([]);
            let provider = agent["provider"].as_str().unwrap_or_default();
            if let Some(family) = provider::family(provider, &config["providers"][provider]) {
                let wanted = agent["currentModeId"]
                    .as_str()
                    .or(agent.pointer("/config/modeId").and_then(Value::as_str));
                agent["currentModeId"] = json!(provider::mode(family, wanted));
                agent["availableModes"] = provider::modes(family);
                if cut_short && family == "codex" {
                    agent["updatedAt"] = now();
                }
            }
        }
        crate::orchestration::fail_active_operations_on_restart(&mut state);
        state.inbox.retain(|parent_id, items| {
            !items.is_empty()
                && state
                    .agents
                    .get(parent_id)
                    .is_some_and(|parent| parent["archivedAt"].is_null())
        });
        for (parent_id, delivery) in interrupted_deliveries {
            if state
                .agents
                .get(&parent_id)
                .is_some_and(|parent| parent["archivedAt"].is_null())
            {
                let queue = state.inbox.entry(parent_id).or_default();
                queue.push(delivery);
                if queue.len() > crate::orchestration::MAX_INBOX_PER_PARENT {
                    let excess = queue.len() - crate::orchestration::MAX_INBOX_PER_PARENT;
                    queue.drain(0..excess);
                }
            }
        }
        for (parent_id, delivery) in legacy_peer_deliveries {
            if state
                .agents
                .get(&parent_id)
                .is_some_and(|parent| parent["archivedAt"].is_null())
            {
                state.inbox.entry(parent_id).or_default().push(delivery);
            }
        }
        let home_for_push = home.clone();
        let mut host = Self {
            models: crate::models::watch::Watch::new(&home),
            approvals: Default::default(),
            home,
            state,
            events: broadcast::channel(4096).0,
            restart: false,
            terminals: Default::default(),
            probing: HashSet::new(),
            push: crate::push::Pusher::new(home_for_push),
            outbox: Default::default(),
            worktree_sweep_running: false,
            orch: OrchestrationRuntime::new(),
            storage: StorageEngine::new(),
            sessions: SessionPool::new(),
            checkouts: CheckoutWatch::new(),
            artifacts: ArtifactCache::new(),
            projection: ProjectionCache::new(),
        };
        let mut again = Vec::new();
        for (schedule, runs) in &mut host.state.runs {
            for run in runs {
                if run["status"] == "running" {
                    run["status"] = json!("failed");
                    run["error"] = json!("The service stopped while it ran");
                    run["endedAt"] = now();
                    if let Some(event) = run["event"]["id"].as_str() {
                        again.push((schedule.clone(), event.to_owned()));
                    }
                }
            }
        }
        for (schedule, event) in again {
            if let Some(seen) = host.state.seen.get_mut(&schedule) {
                seen.retain(|known| *known != event);
            }
        }
        for started in host.state.subagents.values_mut().flatten() {
            if started["status"] == "running" {
                started["status"] = json!("canceled");
            }
        }
        let bare: Vec<Value> = host
            .state
            .projects
            .values()
            .filter(|project| {
                project["archivedAt"].is_null()
                    && !host
                        .state
                        .workspaces
                        .values()
                        .any(|workspace| workspace["projectId"] == project["projectId"])
            })
            .cloned()
            .collect();
        for project in bare {
            host.state.workspace(&project);
        }
        for (agent, rows) in std::mem::take(&mut host.state.history) {
            if rows.is_empty() || !host.state.agents.contains_key(&agent) {
                continue;
            }
            let populated = {
                let timeline = host.timeline(&agent).map_err(io::Error::other)?;
                if timeline.page(&agent, &json!({"limit":1}))["entries"] == json!([]) {
                    for row in &rows {
                        timeline.push(row);
                    }
                    true
                } else {
                    false
                }
            };
            if populated {
                let timeline = host.storage.timelines.get_mut(&agent).unwrap();
                save_timeline_with(
                    &host.storage.io_lock,
                    &host.storage.timeline_io_gen,
                    timeline,
                )?;
            }
        }
        host.persist()?;
        Ok(host)
    }
}
