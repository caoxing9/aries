use super::super::{
    Host, Shared, envelope,
    history_sync::{Told, tell_codex},
    now,
    projection::{enrich_agent, provider_features},
    sessions::normalize_dirs,
    text,
    turns::{family_of, turn},
};
use super::{PostEffects, Reply};
use crate::{provider, state::id};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

impl Host {
    pub(crate) fn archive_workspace_now(&mut self, id: &str) -> Option<(Value, Vec<String>)> {
        let workspace = self.state.workspaces.get_mut(id)?;
        if !workspace["archivedAt"].is_null() {
            return None;
        }
        let at = now();
        workspace["archivedAt"] = at.clone();
        let workspace = workspace.clone();
        let ids = HashSet::from([id.to_owned()]);
        let (changed, children) = archive_workspace_agents(self, &ids, &at);
        if self.persist().is_err() {
            return None;
        }
        tell_codex(self, &changed, &Told::Archived(true));
        self.update_agents(&changed);
        self.publish("workspace_update", json!({"kind":"remove","id":id}));
        Some((workspace, children))
    }

    pub(crate) fn set_sidebar_groups(&mut self, groups: &Value) -> Result<Vec<Value>, String> {
        let groups: Vec<Value> = groups
            .as_array()
            .ok_or("groups must be a list")?
            .iter()
            .filter_map(|group| {
                let id = group["id"].as_str()?.trim();
                let name = group["name"].as_str()?.trim();
                (!id.is_empty() && !name.is_empty()).then(|| json!({"id": id, "name": name}))
            })
            .collect();
        let kept: HashSet<&str> = groups.iter().filter_map(|g| g["id"].as_str()).collect();
        let mut orphaned = Vec::new();
        for (id, agent) in self.state.agents.iter_mut() {
            let group = agent.pointer("/labels/aries.group").and_then(Value::as_str);
            if group.is_some_and(|group| !group.is_empty() && !kept.contains(group)) {
                agent["labels"]["aries.group"] = json!("");
                orphaned.push(id.clone());
            }
        }
        self.state.sidebar_groups = groups.clone();
        self.persist().map_err(|error| error.to_string())?;
        self.publish("sidebar_groups_update", json!({"groups": groups}));
        self.update_agents(&orphaned);
        Ok(groups)
    }
}

pub(super) fn activate_workspace_ancestors(
    host: &mut Host,
    workspace_id: &str,
) -> (Option<Value>, Option<Value>) {
    let Some(workspace) = host.state.workspaces.get_mut(workspace_id) else {
        return (None, None);
    };
    let restored_workspace = if !workspace["archivedAt"].is_null() {
        workspace["archivedAt"] = Value::Null;
        Some(workspace.clone())
    } else {
        None
    };
    let project_id = workspace["projectId"].as_str().map(str::to_owned);
    let restored_project = project_id
        .as_deref()
        .and_then(|id| host.state.projects.get_mut(id))
        .filter(|project| !project["archivedAt"].is_null())
        .map(|project| {
            project["archivedAt"] = Value::Null;
            project.clone()
        });
    (restored_project, restored_workspace)
}

pub(super) fn archive_workspace_agents(
    host: &mut Host,
    workspace_ids: &HashSet<String>,
    at: &Value,
) -> (Vec<String>, Vec<String>) {
    let mut changed = Vec::new();
    for (agent_id, agent) in host.state.agents.iter_mut().filter(|(_, agent)| {
        agent["workspaceId"]
            .as_str()
            .is_some_and(|id| workspace_ids.contains(id))
            && agent["archivedAt"].is_null()
    }) {
        host.orch.settling_workers.remove(agent_id);
        host.sessions.compacted_agents.remove(agent_id);
        agent["archivedAt"] = at.clone();
        agent["status"] = json!("idle");
        agent["pendingPermissions"] = json!([]);
        crate::orchestration::execution::mark_archived(agent);
        changed.push(agent_id.clone());
    }
    let mut archived_children = Vec::new();
    for agent_id in &changed {
        host.drop_session(agent_id);
        archived_children.extend(crate::orchestration::on_parent_archive(host, agent_id));
    }
    host.notify_worker_waiters();
    (changed, archived_children)
}

pub(super) async fn restore_recovery(
    shared: &Shared,
    request: &Value,
    reply: impl Fn(Value) -> Value,
) -> Result<Value, String> {
    let id = text(request, "workspaceId")?;
    let workspace = shared
        .borrow()
        .state
        .workspaces
        .get(id)
        .cloned()
        .ok_or("Unknown workspace")?;
    let folder = text(&workspace, "workspaceDirectory")?;
    if Path::new(folder).exists() {
        return Err("Its folder is there".into());
    }
    if workspace["workspaceKind"] == "worktree" {
        let branch = workspace["gitRuntime"]["currentBranch"]
            .as_str()
            .unwrap_or_default();
        crate::git::restore(text(&workspace, "projectRootPath")?, folder, branch).await?;
    } else {
        std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    }
    {
        let mut host = shared.borrow_mut();
        if let Some(ws) = host.state.workspaces.get_mut(id)
            && let Some(obj) = ws.as_object_mut()
            && obj.remove("worktreeCleanedAt").is_some()
        {
            let _ = host.persist();
        }
    }
    Ok(reply(json!({"workspaceId": id})))
}

pub(super) fn handle(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
    made: &mut Option<Value>,
    effects: &mut PostEffects,
) -> Option<Result<Reply, String>> {
    handle_inner(shared, host, kind, request, made, effects).transpose()
}

fn handle_inner(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
    made: &mut Option<Value>,
    effects: &mut PostEffects,
) -> Result<Option<Reply>, String> {
    let payload = match kind {
        "fetch_workspaces_request" => {
            let entries: Vec<_> = host
                .state
                .workspaces
                .values()
                .filter(|workspace| workspace["archivedAt"].is_null())
                .collect();
            json!({"entries": entries})
        }
        "workspace.clear_attention.request" => {
            let workspace = text(request, "workspaceId")?;
            let seen: Vec<String> = host
                .state
                .agents
                .iter()
                .filter(|(_, agent)| {
                    agent["workspaceId"] == workspace && agent["requiresAttention"] == true
                })
                .map(|(id, _)| id.clone())
                .collect();
            for agent in &seen {
                host.state.agents.get_mut(agent).unwrap()["requiresAttention"] = json!(false);
            }
            host.persist().map_err(|error| error.to_string())?;
            host.update_agents(&seen);
            json!({"workspaceId":workspace})
        }
        "archive_workspace_request" | "workspace.archive.undo.request" => {
            archive_workspace(host, kind, request, effects)?
        }
        "workspace.title.set.request"
        | "workspace.pin.set.request"
        | "workspace.mark_unread.request" => {
            let workspace = host
                .state
                .workspaces
                .get_mut(text(request, "workspaceId")?)
                .ok_or("Unknown workspace")?;
            match kind {
                "workspace.title.set.request" => workspace["name"] = json!(text(request, "title")?),
                "workspace.mark_unread.request" => workspace["status"] = json!("attention"),
                _ => {
                    workspace["pinnedAt"] = if request["pinned"] == true {
                        now()
                    } else {
                        Value::Null
                    }
                }
            }
            let workspace = workspace.clone();
            host.persist().map_err(|error| error.to_string())?;
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({"workspace":workspace})
        }
        "sidebar.group.list.request" => json!({"groups": host.state.sidebar_groups}),
        "sidebar.group.set.request" => {
            json!({"groups": host.set_sidebar_groups(&request["groups"])?})
        }
        "workspace.label.list.request" => {
            json!({"labels":host.state.labels.values().collect::<Vec<_>>()})
        }
        "workspace.label.assignment.set.request" => {
            let workspace_id = text(request, "workspaceId")?;
            let name = text(&request["label"], "name")?;
            let workspace = host
                .state
                .workspaces
                .get_mut(workspace_id)
                .ok_or("Unknown workspace")?;
            let mut labels = workspace["labels"].as_array().cloned().unwrap_or_default();
            labels.retain(|label| label != name);
            if request["assigned"] == true {
                labels.push(json!(name));
            }
            workspace["labels"] = json!(labels);
            let workspace = workspace.clone();
            host.state
                .labels
                .insert(name.into(), request["label"].clone());
            host.persist().map_err(|error| error.to_string())?;
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({})
        }
        "workspace.create.request" | "create_agent_request" => {
            return Ok(Some(create_workspace_or_agent(
                shared, host, kind, request, made,
            )?));
        }
        _ => return Ok(None),
    };
    Ok(Some(Reply::Payload(payload)))
}

fn archive_workspace(
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Result<Value, String> {
    let id = text(request, "workspaceId")?;
    let workspace = host
        .state
        .workspaces
        .get_mut(id)
        .ok_or("Unknown workspace")?;
    let was = workspace["archivedAt"].clone();
    let at = if kind == "archive_workspace_request" {
        now()
    } else {
        Value::Null
    };
    workspace["archivedAt"] = at.clone();
    let workspace = workspace.clone();
    let (changed, restored_project) = if at.is_null() {
        let mut changed = Vec::new();
        for (agent_id, agent) in host
            .state
            .agents
            .iter_mut()
            .filter(|(_, agent)| agent["workspaceId"] == id)
        {
            if !was.is_null() && agent["archivedAt"] == was {
                agent["archivedAt"] = Value::Null;
                changed.push(agent_id.clone());
            }
        }
        let (project, _) = activate_workspace_ancestors(host, id);
        (changed, project)
    } else {
        let ids = HashSet::from([id.to_owned()]);
        let (changed, children) = archive_workspace_agents(host, &ids, &at);
        effects.archived_workspaces_cleanup.push(id.to_owned());
        effects.archived_workers_cleanup.extend(children);
        (changed, None)
    };
    host.persist().map_err(|error| error.to_string())?;
    tell_codex(host, &changed, &Told::Archived(!at.is_null()));
    if let Some(project) = restored_project {
        host.publish("project.update", json!({"kind":"upsert","project":project}));
    }
    host.update_agents(&changed);
    host.publish(
        "workspace_update",
        if at.is_null() {
            json!({"kind":"upsert","workspace":workspace})
        } else {
            json!({"kind":"remove","id":id})
        },
    );
    Ok(json!({"workspace":workspace}))
}

fn create_workspace_or_agent(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
    made: &mut Option<Value>,
) -> Result<Reply, String> {
    let key = request["idempotencyKey"].as_str();
    if let Some(agent) = key
        .and_then(|key| host.state.creations.get(key))
        .and_then(|agent| host.state.agents.get(agent))
    {
        let workspace = agent["workspaceId"]
            .as_str()
            .and_then(|id| host.state.workspaces.get(id));
        return Ok(Reply::Payload(
            json!({"agent":enrich_agent(&host.home, &host.state, agent),"workspace":workspace}),
        ));
    }
    let input = request.get("agent").unwrap_or(request);
    let family = family_of(&host.home, input)?;
    let config = &input["config"];
    let provider = text(config, "provider")?;
    let role = if let Some(id) = config["agentRoleId"].as_str() {
        let settings = crate::config::read(&host.home).map_err(|err| err.to_string())?;
        crate::roles::resolve(&settings, Some(id), Some(provider))?
    } else {
        None
    };
    let (workspace, activated_project) = if kind == "create_agent_request" {
        let workspace_id = text(request, "workspaceId")?.to_owned();
        if !host.state.workspaces.contains_key(&workspace_id) {
            return Err("Unknown workspace".into());
        }
        let (project, _) = activate_workspace_ancestors(host, &workspace_id);
        (host.state.workspaces[&workspace_id].clone(), project)
    } else {
        let source = &request["source"];
        let worktree = match text(source, "kind")? {
            "directory" => false,
            "worktree" => true,
            _ => return Err("Unknown workspace source".into()),
        };
        let project = host
            .state
            .project(text(source, if worktree { "cwd" } else { "path" })?)?;
        host.publish("project.update", json!({"kind":"upsert","project":project}));
        let workspace = if worktree {
            let workspace = made
                .take()
                .ok_or("A worktree is checked out before its workspace is made")?;
            host.state
                .workspaces
                .insert(text(&workspace, "id")?.to_owned(), workspace.clone());
            workspace
        } else {
            host.state.workspace(&project)
        };
        (workspace, None)
    };
    let agent_id = id();
    if let Some(key) = key {
        host.state
            .creations
            .insert(key.to_owned(), agent_id.clone());
    }
    let prompt = input["initialPrompt"].as_str().unwrap_or_default();
    let created = now();
    let labels = if input["labels"].is_object() {
        input["labels"].clone()
    } else {
        json!({})
    };
    let cwd = workspace["workspaceDirectory"].as_str().unwrap_or_default();
    let feature_values = if config["featureValues"].is_object() {
        config["featureValues"].clone()
    } else {
        json!({})
    };
    let features = provider_features(&host.home, provider, Some(cwd), &feature_values);
    let additional_directories = normalize_dirs(&config["additionalDirectories"], cwd);
    let mut agent = json!({"id":agent_id,"provider":provider,"cwd":workspace["workspaceDirectory"],
        "workspaceId":workspace["id"],"status":"idle","model":config["model"],
        "thinkingOptionId":config["thinkingOptionId"],"labels":labels,
        "currentModeId":provider::mode(family, config["modeId"].as_str()),
        "availableModes":provider::modes(family),"pendingPermissions":[],
        "title":prompt.chars().take(72).collect::<String>(),"createdAt":created,"updatedAt":created});
    if let Some(role) = role {
        if let Some(model) = role.model.as_deref() {
            agent["model"] = json!(model);
        }
        if let Some(mode) = role.mode_id.as_deref() {
            agent["currentModeId"] = json!(mode);
        }
        if let Some(effort) = role.thinking_option_id.as_deref() {
            agent["thinkingOptionId"] = json!(effort);
        }
        role.attach(&mut agent);
    }
    if feature_values
        .as_object()
        .is_some_and(|map| !map.is_empty())
    {
        agent["featureValues"] = feature_values;
    }
    if !features.is_empty() {
        agent["features"] = Value::Array(features);
    }
    if !additional_directories.is_empty() {
        agent["additionalDirectories"] = json!(additional_directories);
    }
    host.state.agents.insert(agent_id.clone(), agent);
    host.persist().map_err(|error| error.to_string())?;
    if let Some(project) = activated_project {
        host.publish("project.update", json!({"kind":"upsert","project":project}));
    }
    host.publish(
        "workspace_update",
        json!({"kind":"upsert","workspace":workspace}),
    );
    host.update_agent(&agent_id);
    if !prompt.is_empty() {
        turn(
            shared,
            host,
            &agent_id,
            prompt,
            &input["clientMessageId"],
            input,
        )?;
    }
    let enriched = enrich_agent(&host.home, &host.state, &host.state.agents[&agent_id]);
    if kind == "create_agent_request" {
        return Ok(Reply::Envelope(envelope(
            "status",
            json!({"requestId":request["requestId"],"workspace":workspace,"agent":enriched,"status":"agent_created"}),
        )));
    }
    Ok(Reply::Payload(
        json!({"workspace":workspace,"agent":enriched,"status":"agent_created"}),
    ))
}
