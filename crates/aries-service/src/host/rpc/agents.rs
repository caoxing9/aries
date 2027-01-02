use super::super::{
    Host, Shared, envelope,
    history_sync::{Told, tell_codex},
    now,
    projection::{enrich_agent, feature_values_of, provider_features},
    sessions::normalize_dirs,
    text,
    turns::{check_input, turn},
};
use super::{PostEffects, Reply, workspaces::activate_workspace_ancestors};
use crate::provider::{Command, Event};
use serde_json::{Value, json};

pub(super) fn handle(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Option<Result<Reply, String>> {
    Some(match kind {
        "update_agent_request"
        | "set_agent_model_request"
        | "set_agent_mode_request"
        | "set_agent_thinking_request"
        | "set_agent_feature_request"
        | "set_agent_additional_directories_request"
        | "archive_agent_request"
        | "clear_agent_attention"
        | "refresh_agent_request" => mutate_agent(host, kind, request, effects).map(Reply::Payload),
        "agent_permission_snooze" => permission_snooze(host, request),
        "agent_permission_response" => permission_response(shared, host, request),
        "send_agent_message_request" => {
            send_agent_message(shared, host, request).map(Reply::Payload)
        }
        "cancel_agent_request" => cancel_agent(host, request, effects).map(Reply::Payload),
        "agent.continue.cancel.request" => cancel_continue(host, request).map(Reply::Payload),
        "retry_agent_request" => retry_agent(host, request).map(Reply::Payload),
        _ => return None,
    })
}

fn mutate_agent(
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?;
    let home = host.home.clone();
    let agent = host.state.agents.get_mut(agent_id).ok_or("Unknown agent")?;
    let tell = |command: Command| {
        if host.sessions.behind.contains(agent_id)
            && matches!(command, Command::Model(_) | Command::Thinking(_))
        {
            return;
        }
        if let Some(session) = host.sessions.live.get(agent_id) {
            let _ = session.commands.send(command);
        }
    };
    let chosen = |key: &str| {
        request[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let mut restored = false;
    let mut archived = false;
    let mut archived_parent: Option<String> = None;
    let mut renamed = None;
    let mut restart_if_idle = false;
    let mut dismiss_paused: Option<bool> = None;
    match kind {
        "archive_agent_request" => {
            archived_parent = agent
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())
                .map(str::to_owned);
            host.orch.settling_workers.remove(agent_id);
            host.sessions.compacted_agents.remove(agent_id);
            crate::orchestration::execution::clear_settling(agent);
            agent["archivedAt"] = now();
            agent["status"] = json!("idle");
            agent["pendingPermissions"] = json!([]);
            crate::orchestration::execution::mark_archived(agent);
            crate::limits::forget(agent);
            archived = true;
        }
        "set_agent_model_request" => {
            agent["model"] = request["modelId"].clone();
            tell(Command::Model(chosen("modelId")));
        }
        "set_agent_thinking_request" => {
            agent["thinkingOptionId"] = request["thinkingOptionId"].clone();
            tell(Command::Thinking(chosen("thinkingOptionId")));
        }
        "set_agent_mode_request" => {
            let mode = text(request, "modeId")?;
            if agent.pointer("/lineage/isolation").and_then(Value::as_str)
                == Some("shared-readonly")
                && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                    == Some("supervised")
            {
                return Err("Read-only workers cannot change permission mode".into());
            }
            if let Some(peer) = crate::peers::of(agent)
                && !crate::peers::is_trusted(&peer.id)
                && crate::provider::mode_rank(crate::peers::FAMILY, mode) > 3
            {
                return Err(
                    "Bypass mode requires trusting this computer in Settings → Connections".into(),
                );
            }
            if !agent["availableModes"]
                .as_array()
                .is_some_and(|modes| modes.iter().any(|known| known["id"] == mode))
            {
                return Err("This agent has no such mode".into());
            }
            agent["currentModeId"] = json!(mode);
            tell(Command::Mode(mode.to_owned()));
        }
        "set_agent_feature_request" => {
            let feature_id = text(request, "featureId")?;
            if !agent["featureValues"].is_object() {
                agent["featureValues"] = feature_values_of(agent);
            }
            agent["featureValues"][feature_id] = request["value"].clone();
            if let Some(provider) = agent["provider"].as_str().map(str::to_owned) {
                let cwd = agent["cwd"].as_str().map(str::to_owned);
                let features =
                    provider_features(&home, &provider, cwd.as_deref(), &agent["featureValues"]);
                agent["features"] = Value::Array(features);
            }
            restart_if_idle = true;
        }
        "set_agent_additional_directories_request" => {
            let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
            let dirs = normalize_dirs(&request["additionalDirectories"], &cwd);
            agent["additionalDirectories"] = json!(dirs);
            restart_if_idle = true;
        }
        "clear_agent_attention" => {
            agent["requiresAttention"] = json!(false);
            if request["dismissCollaboration"] == true {
                let was_collaboration_stopped = agent["collaborationStopped"] == true;
                let was_breaker = crate::orchestration::paused_after_failures(agent);
                if was_collaboration_stopped {
                    agent["collaborationStopped"] = json!(false);
                }
                if was_breaker {
                    agent["consecutiveWorkerFailures"] = json!(0);
                }
                if was_collaboration_stopped || was_breaker {
                    dismiss_paused = Some(was_collaboration_stopped);
                }
            }
        }
        "refresh_agent_request" => {
            if request["restore"] == true {
                agent["archivedAt"] = Value::Null;
                restored = true;
            }
        }
        _ => {
            if let Some(name) = request["name"].as_str() {
                agent["title"] = json!(name);
                agent["titleCustom"] = json!(true);
                renamed = Some(name.to_owned());
            }
            if let Some(labels) = request["labels"].as_object() {
                if !agent["labels"].is_object() {
                    agent["labels"] = json!({});
                }
                for (key, value) in labels {
                    agent["labels"][key] = value.clone();
                }
            }
            if request["additionalDirectories"].is_array() {
                let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
                let dirs = normalize_dirs(&request["additionalDirectories"], &cwd);
                agent["additionalDirectories"] = json!(dirs);
                restart_if_idle = true;
            }
        }
    }
    let dismissed_descendants = if let Some(was_collaboration_stopped) = dismiss_paused {
        crate::orchestration::on_dismiss_collaboration(host, agent_id, was_collaboration_stopped)
    } else {
        Vec::new()
    };
    if archived {
        host.drop_session(agent_id);
        let children = crate::orchestration::on_parent_archive(host, agent_id);
        effects.archived_workers_cleanup.extend(children);
        if host.state.agents[agent_id]["lineage"].is_object() {
            effects.archived_workers_cleanup.push(agent_id.to_owned());
        }
        host.notify_worker_waiters();
        if let Some(parent_id) = archived_parent {
            effects.flush_parents.push(parent_id);
        }
    }
    let mut emptied = None;
    if archived
        && let Some(workspace_id) = host.state.agents[agent_id]["workspaceId"]
            .as_str()
            .map(str::to_owned)
        && let Some(workspace) = host.state.workspaces.get(&workspace_id)
        && workspace["workspaceKind"] == "worktree"
        && workspace["archivedAt"].is_null()
        && workspace["pinnedAt"].is_null()
        && !host.state.agents.values().any(|agent| {
            agent["workspaceId"] == workspace_id.as_str() && agent["archivedAt"].is_null()
        })
    {
        let at = host.state.agents[agent_id]["archivedAt"].clone();
        host.state.workspaces.get_mut(&workspace_id).unwrap()["archivedAt"] = at;
        effects
            .archived_workspaces_cleanup
            .push(workspace_id.clone());
        emptied = Some(workspace_id);
    }
    if restart_if_idle && host.state.agents[agent_id]["status"] != "running" {
        host.sessions.live.remove(agent_id);
    }
    let mut back = Vec::new();
    if restored
        && let Some(workspace_id) = host.state.agents[agent_id]["workspaceId"]
            .as_str()
            .map(str::to_owned)
    {
        let (project, workspace) = activate_workspace_ancestors(host, &workspace_id);
        if let Some(project) = project {
            back.push((
                "project.update",
                json!({"kind": "upsert", "project": project}),
            ));
        }
        if let Some(workspace) = workspace {
            back.push((
                "workspace_update",
                json!({"kind": "upsert", "workspace": workspace}),
            ));
        }
    }
    host.persist().map_err(|error| error.to_string())?;
    if kind == "archive_agent_request" || restored {
        tell_codex(host, &[agent_id.to_owned()], &Told::Archived(!restored));
    }
    if let Some(name) = renamed {
        tell_codex(host, &[agent_id.to_owned()], &Told::Named(name));
    }
    for (kind, payload) in back {
        host.publish(kind, payload);
    }
    let mut updated_ids = Vec::with_capacity(1 + dismissed_descendants.len());
    updated_ids.push(agent_id.to_owned());
    updated_ids.extend(dismissed_descendants.iter().cloned());
    host.update_agents(&updated_ids);
    if let Some(id) = emptied {
        host.publish("workspace_update", json!({"kind": "remove", "id": id}));
    }
    Ok(json!({"agent": enrich_agent(&host.home, &host.state, &host.state.agents[agent_id])}))
}

fn permission_snooze(host: &mut Host, request: &Value) -> Result<Reply, String> {
    let agent_id = text(request, "agentId")?.to_owned();
    let permission = text(request, "requestId")?.to_owned();
    let snoozed = host
        .state
        .agents
        .get_mut(&agent_id)
        .and_then(|record| record["pendingPermissions"].as_array_mut())
        .and_then(|asked| {
            asked
                .iter_mut()
                .find(|asked| asked["id"] == permission.as_str())
        })
        .and_then(|asked| asked.as_object_mut()?.remove("autoResolveAt"))
        .is_some();
    if snoozed {
        host.update_agent(&agent_id);
    }
    Ok(Reply::Envelope(envelope(
        "agent_permission_snoozed",
        json!({"agentId": agent_id, "requestId": permission}),
    )))
}

fn permission_response(shared: &Shared, host: &mut Host, request: &Value) -> Result<Reply, String> {
    let agent_id = text(request, "agentId")?.to_owned();
    let permission = text(request, "requestId")?.to_owned();
    let told = host.sessions.live.get(&agent_id).is_some_and(|session| {
        session
            .commands
            .send(Command::Answer {
                id: permission.clone(),
                response: request["response"].clone(),
            })
            .is_ok()
    });
    if !told {
        host.heard(&agent_id, Event::Settled(permission.clone()));
        let shared_cb = shared.clone();
        let agent_cb = agent_id.clone();
        tokio::task::spawn_local(async move {
            crate::orchestration::on_permission_settled(&shared_cb, &agent_cb);
        });
    }
    Ok(Reply::Envelope(envelope(
        "agent_permission_resolved",
        json!({"agentId": agent_id, "requestId": permission}),
    )))
}

fn send_agent_message(shared: &Shared, host: &mut Host, request: &Value) -> Result<Value, String> {
    check_input(request)?;
    turn(
        shared,
        host,
        text(request, "agentId")?,
        text(request, "text")?,
        &request["messageId"],
        request,
    )
}

fn cancel_agent(
    host: &mut Host,
    request: &Value,
    effects: &mut PostEffects,
) -> Result<Value, String> {
    let agent = text(request, "agentId")?.to_owned();
    let is_scheduled_root = host
        .state
        .agents
        .get(&agent)
        .and_then(|a| a.pointer("/labels/aries.schedule-id"))
        .and_then(Value::as_str)
        .is_some();
    if is_scheduled_root {
        effects
            .force_canceled
            .extend(crate::orchestration::teardown_automation_children(
                host, &agent, true,
            ));
        crate::schedule::cancel_run(host, &agent);
    }
    if host.cancel_single(&agent) {
        effects.force_canceled.push(agent.clone());
    }
    if let Some(record) = host.state.agents.get_mut(&agent) {
        crate::limits::forget(record);
    }
    if !is_scheduled_root {
        effects
            .force_canceled
            .extend(crate::orchestration::on_parent_cancel(host, &agent));
    }
    let _ = host.persist();
    host.update_agent(&agent);
    host.notify_worker_waiters();
    Ok(json!({"agentId": agent}))
}

fn cancel_continue(host: &mut Host, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?.to_owned();
    let canceled = crate::limits::forget(host.state.agents.get_mut(&agent).ok_or("Unknown agent")?);
    if canceled {
        host.persist().map_err(|error| error.to_string())?;
        host.update_agent(&agent);
    }
    Ok(json!({"agentId": agent, "canceled": canceled}))
}

fn retry_agent(host: &Host, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?.to_owned();
    let woken = host
        .sessions
        .active_turns
        .get(&agent)
        .filter(|active| active.recovering)
        .and_then(|active| active.wake.as_ref())
        .is_some_and(|wake| {
            wake.notify_one();
            true
        });
    Ok(json!({"agentId": agent, "woken": woken}))
}
