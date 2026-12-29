use super::super::{
    Host,
    artifacts::artifact_read,
    history_sync::{Told, tell_codex},
    now, text,
};
use super::{PostEffects, Reply, workspaces::archive_workspace_agents};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

pub(super) fn handle(
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Option<Result<Reply, String>> {
    handle_inner(host, kind, request, effects).transpose()
}

fn handle_inner(
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Result<Option<Reply>, String> {
    let payload = match kind {
        "project.list.request" => {
            let projects: Vec<_> = host
                .state
                .projects
                .values()
                .filter(|project| project["archivedAt"].is_null())
                .collect();
            json!({"projects": projects})
        }
        kind if kind == "file_explorer_request" || kind.starts_with("fs.") => {
            let cwd = text(request, "cwd")?;
            if host.is_known_cwd(cwd) || artifact_read(host, cwd, request) {
                crate::files::execute(Path::new(cwd), request).unwrap_or_else(|error| {
                    json!({
                        "cwd":cwd,"path":request["path"],"mode":request["mode"],"error":error.to_string(),
                        "result":{"status":"error","error":error.to_string()}
                    })
                })
            } else if kind == "file_explorer_request"
                && request["mode"] == "list"
                && request["path"].as_str().is_none_or(|path| path == ".")
                && Path::new(cwd).is_absolute()
            {
                let mut listed = crate::files::execute(Path::new(cwd), request)
                    .map_err(|error| error.to_string())?;
                if let Some(entries) = listed
                    .pointer_mut("/directory/entries")
                    .and_then(Value::as_array_mut)
                {
                    entries.retain(|entry| entry["kind"] == "directory");
                }
                listed
            } else {
                return Err("Unknown workspace directory".into());
            }
        }
        "directory_suggestions_request" => crate::projects::suggestions(request)?,
        "project.rename.request" => {
            let key = text(request, "projectId")?;
            let custom_name = text(request, "customName")?;
            let project = host.state.projects.get_mut(key).ok_or("Unknown project")?;
            project["projectDisplayName"] = json!(custom_name);
            let project = project.clone();
            let mut active_workspaces = Vec::new();
            for workspace in host
                .state
                .workspaces
                .values_mut()
                .filter(|workspace| workspace["projectId"] == key)
            {
                workspace["projectDisplayName"] = project["projectDisplayName"].clone();
                if workspace["archivedAt"].is_null() {
                    active_workspaces.push(workspace.clone());
                }
            }
            host.persist().map_err(|error| error.to_string())?;
            if project["archivedAt"].is_null() {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                for workspace in active_workspaces {
                    host.publish(
                        "workspace_update",
                        json!({"kind":"upsert","workspace":workspace}),
                    );
                }
            }
            json!({"project":project})
        }
        "project.remove.request" => remove_project(host, request, effects)?,
        "project.add.request" | "project.create_directory.request" => {
            let cwd = if kind == "project.create_directory.request" {
                crate::projects::create_dir(request)?
            } else {
                text(request, "cwd")?.to_owned()
            };
            let project = host.state.project(&cwd)?;
            let workspace = host.state.workspace(&project);
            host.persist().map_err(|error| error.to_string())?;
            host.publish("project.update", json!({"kind":"upsert","project":project}));
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({"project":project})
        }
        _ => return Ok(None),
    };
    Ok(Some(Reply::Payload(payload)))
}

fn remove_project(
    host: &mut Host,
    request: &Value,
    effects: &mut PostEffects,
) -> Result<Value, String> {
    let key = text(request, "projectId")?;
    let at = now();
    let project = host.state.projects.get_mut(key).ok_or("Unknown project")?;
    if project["archivedAt"].is_null() {
        project["archivedAt"] = at.clone();
    }
    let workspace_ids: HashSet<String> = host
        .state
        .workspaces
        .iter()
        .filter(|(_, workspace)| workspace["projectId"] == key)
        .map(|(id, _)| id.clone())
        .collect();
    let mut removed_workspaces = Vec::new();
    for (workspace_id, workspace) in host
        .state
        .workspaces
        .iter_mut()
        .filter(|(id, _)| workspace_ids.contains(*id))
    {
        if workspace["archivedAt"].is_null() {
            workspace["archivedAt"] = at.clone();
            removed_workspaces.push(workspace_id.clone());
        }
    }
    let (archived_agents, archived_children) = archive_workspace_agents(host, &workspace_ids, &at);
    effects.archived_workers_cleanup.extend(archived_children);
    host.persist().map_err(|error| error.to_string())?;
    tell_codex(host, &archived_agents, &Told::Archived(true));
    host.update_agents(&archived_agents);
    host.publish("project.update", json!({"kind":"remove","projectId":key}));
    for workspace_id in removed_workspaces {
        effects
            .archived_workspaces_cleanup
            .push(workspace_id.clone());
        host.publish(
            "workspace_update",
            json!({"kind":"remove","id":workspace_id}),
        );
    }
    Ok(json!({}))
}
