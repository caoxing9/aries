use super::{
    Shared, envelope, history_sync::follow, now, provider_ops::provider_of,
    storage::save_timeline_with, text,
};
use crate::{provider, state::id};
use serde_json::{Value, json};
use std::collections::HashSet;

const IMPORT_SCAN: usize = 1000;

fn known_session_ids(shared: &Shared) -> HashSet<String> {
    shared
        .borrow()
        .state
        .agents
        .values()
        .filter_map(|agent| {
            agent
                .pointer("/persistence/sessionId")?
                .as_str()
                .map(str::to_owned)
        })
        .collect()
}

fn default_import_providers(shared: &Shared) -> Result<Vec<String>, String> {
    let config = crate::config::read(&shared.borrow().home).map_err(|error| error.to_string())?;
    let mut names = vec![
        "claude".to_owned(),
        "codex".to_owned(),
        "antigravity".to_owned(),
    ];
    if let Some(map) = config["providers"].as_object() {
        for (name, settings) in map {
            if provider::family(name, settings) == Some("antigravity")
                && !names.iter().any(|existing| existing == name)
            {
                names.push(name.clone());
            }
        }
    }
    Ok(names)
}

async fn collect_unimported_sessions(
    shared: &Shared,
    names: Vec<String>,
    known: &HashSet<String>,
    limit: usize,
    query: &str,
) -> Result<Vec<Value>, String> {
    let mut sessions = Vec::new();
    for name in names {
        let (settings, Some(family)) = provider_of(shared, &name)? else {
            continue;
        };
        if settings["enabled"] == false {
            continue;
        }
        let found = if family == "antigravity" {
            if provider::unattended_executable("antigravity", &settings).is_none()
                || !provider::ops::auth::is_logged_in(family, &settings)
            {
                Vec::new()
            } else {
                provider::ops::sessions::list_sessions(family, &name, &settings, limit, query).await
            }
        } else {
            let query = query.to_owned();
            tokio::task::spawn_blocking(move || {
                crate::history::recent(&name, family, &settings, limit, &query)
            })
            .await
            .map_err(|error| error.to_string())?
        };
        sessions.extend(found.into_iter().filter(|session| {
            session["providerHandleId"]
                .as_str()
                .is_some_and(|id| !known.contains(id))
        }));
    }
    Ok(sessions)
}

async fn import_projects(shared: &Shared, reply: impl Fn(Value) -> Value) -> Result<Value, String> {
    let known = known_session_ids(shared);
    let names = default_import_providers(shared)?;
    let sessions = collect_unimported_sessions(shared, names, &known, IMPORT_SCAN, "").await?;
    let projects = tokio::task::spawn_blocking(move || crate::history::projects(sessions))
        .await
        .map_err(|error| error.to_string())?;
    Ok(reply(json!({"projects": projects})))
}

async fn fetch_recent_provider_sessions(
    shared: &Shared,
    request: &Value,
    reply: impl Fn(Value) -> Value,
) -> Result<Value, String> {
    let limit = request["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize;
    let query = request["query"].as_str().unwrap_or_default();
    let wanted = match request["providers"].as_array() {
        Some(named) => named
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        None => default_import_providers(shared)?,
    };
    let known = known_session_ids(shared);
    let mut entries = collect_unimported_sessions(shared, wanted, &known, limit, query).await?;
    entries.sort_by(|left, right| {
        right["lastActivityAt"]
            .as_str()
            .cmp(&left["lastActivityAt"].as_str())
    });
    entries.truncate(limit);
    Ok(reply(json!({"entries": entries})))
}

async fn refresh_agent(shared: &Shared, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?;
    super::timeline_load::warm(shared, agent, true).await?;
    if let Err(error) = follow(shared, agent).await {
        eprintln!("Reading what was said outside Aries: {error}");
    }
    super::rpc::answer(shared, request, None)
}

async fn import_agent(shared: &Shared, request: &Value) -> Result<Value, String> {
    let provider = text(request, "providerId")?.to_owned();
    let handle = text(request, "providerHandleId")?.to_owned();
    let cwd = text(request, "cwd")?.to_owned();
    let (settings, family) = provider_of(shared, &provider)?;
    let family = family
        .filter(|_| settings["enabled"] != false)
        .ok_or("Unknown provider")?;
    if let Some(known) = shared.borrow().state.agents.values().find(|agent| {
        agent["provider"] == provider
            && agent
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
                == Some(handle.as_str())
    }) {
        return Ok(envelope(
            "status",
            json!({"requestId":request["requestId"],"status":"agent_resumed","agent":known}),
        ));
    }
    let said = if family == "antigravity" {
        provider::ops::sessions::load_session(family, &settings, &cwd, &handle).await?
    } else {
        let (settings, handle) = (settings.clone(), handle.clone());
        tokio::task::spawn_blocking(move || {
            if family == "codex" {
                return crate::history::record(family, &settings, &handle)
                    .and_then(|path| crate::history::codex_preview(&path).ok())
                    .unwrap_or_default();
            }
            crate::history::read(family, &settings, &handle)
        })
        .await
        .map_err(|error| error.to_string())?
    };
    if said.is_empty() {
        return Err("That session has no record on this host".into());
    }
    let (model, thinking) = {
        let (settings, handle) = (settings.clone(), handle.clone());
        let asked = (
            request["modelId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            request["thinkingOptionId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
        );
        tokio::task::spawn_blocking(move || {
            let (model, effort) = crate::history::last_choice(family, &settings, &handle);
            crate::models::kept_choice(
                model,
                effort,
                &crate::models::list(family, &settings),
                asked,
            )
        })
        .await
        .map_err(|error| error.to_string())?
    };
    let title: String = said
        .iter()
        .find(|item| item["type"] == "user_message")
        .and_then(|item| item["text"].as_str())
        .or_else(|| request["title"].as_str())
        .unwrap_or_default()
        .chars()
        .take(72)
        .collect();
    let mut host = shared.borrow_mut();
    if let Some(known) = host.state.agents.values().find(|agent| {
        agent["provider"] == provider
            && agent
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
                == Some(handle.as_str())
    }) {
        return Ok(envelope(
            "status",
            json!({"requestId":request["requestId"],"status":"agent_resumed","agent":known}),
        ));
    }
    let project = host.state.project(&cwd)?;
    host.publish("project.update", json!({"kind":"upsert","project":project}));
    let workspace = host.state.workspace(&project);
    let agent_id = id();
    let created = now();
    let agent = json!({"id":agent_id,"provider":provider,"cwd":workspace["workspaceDirectory"],
        "workspaceId":workspace["id"],"status":"idle","labels":{},"persistence":{"sessionId":handle},
        "model":model,"thinkingOptionId":thinking,
        "currentModeId":provider::mode(family, request["modeId"].as_str()),"availableModes":provider::modes(family),
        "pendingPermissions":[],"title":title,"createdAt":created,"updatedAt":created});
    host.state.agents.insert(agent_id.clone(), agent);
    if family == "antigravity" {
        let path = host
            .home
            .join("timelines")
            .join(format!("{agent_id}.jsonl"));
        if let Ok(mut timeline) = host.load_timeline_locked(path) {
            for item in &said {
                timeline.push(item);
            }
            let _ = save_timeline_with(
                &host.storage.io_lock,
                &host.storage.timeline_io_gen,
                &mut timeline,
            );
            host.insert_timeline(agent_id.clone(), timeline);
        }
    }
    host.persist().map_err(|error| error.to_string())?;
    host.publish(
        "workspace_update",
        json!({"kind":"upsert","workspace":workspace}),
    );
    host.update_agent(&agent_id);
    Ok(envelope(
        "status",
        json!({"requestId":request["requestId"],"status":"agent_created","agent":host.state.agents[&agent_id]}),
    ))
}

pub(super) async fn handle_async(
    shared: &Shared,
    kind: &str,
    request: &Value,
    reply: impl Fn(Value) -> Value,
) -> Option<Result<Value, String>> {
    match kind {
        "import.projects.request" => Some(import_projects(shared, reply).await),
        "fetch_recent_provider_sessions_request" => {
            Some(fetch_recent_provider_sessions(shared, request, reply).await)
        }
        "fetch_agent_timeline_request" => Some(
            async {
                super::timeline_load::warm(shared, text(request, "agentId")?, false).await?;
                super::rpc::answer(shared, request, None)
            }
            .await,
        ),
        "refresh_agent_request" => Some(refresh_agent(shared, request).await),
        "import_agent_request" => Some(import_agent(shared, request).await),
        _ => None,
    }
}
