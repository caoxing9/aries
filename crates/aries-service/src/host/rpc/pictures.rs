use super::super::{Shared, text};
use serde_json::{Value, json};

const MAX_UNSCOPED_LEGACY_SCAN_AGENTS: usize = 32;

struct AgentPictureTarget {
    id: String,
    provider: Option<String>,
    session: Option<String>,
    cwd: Option<String>,
}

fn provider_pictures_with_config(
    config: &Value,
    provider: &str,
    session: &str,
    message: &str,
    text: &str,
) -> Vec<Value> {
    let settings = &config["providers"][provider];
    match crate::provider::family(provider, settings) {
        Some("claude") if !message.is_empty() => {
            crate::history::claude_pictures(settings, session, message)
        }
        Some("codex") => crate::history::codex_pictures(settings, session, message, text),
        _ => Vec::new(),
    }
}

fn normalize_folder(path: &str) -> &str {
    let trimmed = path.trim();
    if trimmed.len() > 1 {
        trimmed.trim_end_matches('/')
    } else {
        trimmed
    }
}

fn path_inside_folder(path: &str, folder: &str) -> bool {
    let f = normalize_folder(folder);
    let p = normalize_folder(path);
    if f.is_empty() || p.is_empty() || p.split('/').any(|part| part == "..") {
        return false;
    }
    p == f || f == "/" || p.strip_prefix(f).is_some_and(|rest| rest.starts_with('/'))
}

pub(super) async fn handle_async(
    shared: &Shared,
    kind: &str,
    request: &Value,
) -> Result<Value, String> {
    match kind {
        "agent.pictures.request" => fetch_pictures_async(shared, request).await,
        "pictures.storage.request" => pictures_storage_async(shared).await,
        "pictures.clear.request" => pictures_clear_async(shared).await,
        "agent.pictures.find_legacy.request" => find_legacy_pictures_async(shared, request).await,
        _ => Err(format!("Unsupported async picture request: {kind}")),
    }
}

async fn fetch_pictures_async(shared: &Shared, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?.to_owned();
    let message = request["messageId"].as_str().unwrap_or_default().to_owned();
    let body_text = request["text"].as_str().unwrap_or_default().to_owned();
    if message.is_empty() && body_text.trim().is_empty() {
        return Ok(json!({"agentId": agent, "messageId": message, "pictures": []}));
    }
    let (home, provider, session, allow_legacy) = {
        let host = shared.borrow();
        let record = host.state.agents.get(&agent);
        let provider = record
            .and_then(|r| r["provider"].as_str())
            .map(str::to_owned);
        let session = record
            .and_then(|r| r.pointer("/persistence/sessionId").and_then(Value::as_str))
            .map(str::to_owned);
        let allow_legacy = record.is_some_and(|r| crate::lens::place(&host.state, r).is_none());
        (host.home.clone(), provider, session, allow_legacy)
    };
    let agent_for_reply = agent.clone();
    let message_for_reply = message.clone();
    let pictures = tokio::task::spawn_blocking(move || {
        let mut pictures = if !message.is_empty() {
            crate::pictures::kept(&home, &agent, &message)
        } else {
            Vec::new()
        };
        if pictures.is_empty()
            && let (Some(provider), Some(session)) = (provider.as_deref(), session.as_deref())
            && let Ok(config) = crate::config::read(&home)
        {
            pictures =
                provider_pictures_with_config(&config, provider, session, &message, &body_text);
        }
        if pictures.is_empty() && allow_legacy {
            pictures = crate::pictures::legacy_kept(&home, &message, &body_text);
        }
        pictures
    })
    .await
    .map_err(|error| error.to_string())?;
    Ok(json!({
        "agentId": agent_for_reply,
        "messageId": message_for_reply,
        "pictures": pictures,
    }))
}

async fn pictures_storage_async(shared: &Shared) -> Result<Value, String> {
    let home = shared.borrow().home.clone();
    let (count, bytes) = tokio::task::spawn_blocking(move || crate::pictures::storage(&home))
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({"count": count, "bytes": bytes}))
}

async fn pictures_clear_async(shared: &Shared) -> Result<Value, String> {
    let home = shared.borrow().home.clone();
    tokio::task::spawn_blocking(move || crate::pictures::clear(&home))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(json!({"ok": true}))
}

async fn find_legacy_pictures_async(shared: &Shared, request: &Value) -> Result<Value, String> {
    let cwd = request["cwd"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    let scope_folder = request["scopeFolder"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let message = request["messageId"].as_str().unwrap_or_default().to_owned();
    let body_text = request["text"].as_str().unwrap_or_default().to_owned();
    if message.is_empty() && body_text.trim().is_empty() {
        return Ok(json!({"pictures": []}));
    }
    let (home, agents) = {
        let host = shared.borrow();
        let mut rows: Vec<(String, AgentPictureTarget)> = host
            .state
            .agents
            .iter()
            .filter(|(_, record)| crate::lens::place(&host.state, record).is_none())
            .filter_map(|(id, record)| {
                let agent_cwd = record["cwd"]
                    .as_str()
                    .or_else(|| {
                        record["workspaceId"]
                            .as_str()
                            .and_then(|ws| host.state.workspaces.get(ws))
                            .and_then(|ws| ws["workspaceDirectory"].as_str())
                    })
                    .map(str::to_owned);
                if let Some(ref folder) = scope_folder
                    && !agent_cwd
                        .as_deref()
                        .is_some_and(|c| path_inside_folder(c, folder))
                {
                    return None;
                }
                let updated = record["updatedAt"].as_str().unwrap_or_default().to_owned();
                Some((
                    updated,
                    AgentPictureTarget {
                        id: id.clone(),
                        provider: record["provider"].as_str().map(str::to_owned),
                        session: record
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        cwd: agent_cwd,
                    },
                ))
            })
            .collect();
        rows.sort_by(|left, right| {
            right
                .0
                .cmp(&left.0)
                .then_with(|| left.1.id.cmp(&right.1.id))
        });
        let agents: Vec<AgentPictureTarget> = rows.into_iter().map(|(_, target)| target).collect();
        (host.home.clone(), agents)
    };
    let urls = tokio::task::spawn_blocking(move || {
        let preferred_ids: Vec<String> = if cwd.is_empty() {
            Vec::new()
        } else {
            agents
                .iter()
                .filter(|agent| agent.cwd.as_deref() == Some(cwd.as_str()))
                .map(|agent| agent.id.clone())
                .collect()
        };
        let fallback_ids: Vec<String> = if scope_folder.is_some() && !cwd.is_empty() {
            Vec::new()
        } else {
            agents.iter().map(|agent| agent.id.clone()).collect()
        };
        let mut found =
            crate::pictures::find_across_agents(&home, &preferred_ids, &fallback_ids, &message);
        if found.is_empty() && scope_folder.is_none() {
            found = crate::pictures::legacy_kept(&home, &message, &body_text);
        }
        if found.is_empty()
            && let Ok(config) = crate::config::read(&home)
        {
            let candidates: Vec<&AgentPictureTarget> = if !cwd.is_empty() {
                agents
                    .iter()
                    .filter(|agent| agent.cwd.as_deref() == Some(cwd.as_str()))
                    .collect()
            } else {
                agents
                    .iter()
                    .take(MAX_UNSCOPED_LEGACY_SCAN_AGENTS)
                    .collect()
            };
            for agent in candidates {
                let (Some(provider), Some(session)) =
                    (agent.provider.as_deref(), agent.session.as_deref())
                else {
                    continue;
                };
                let pics =
                    provider_pictures_with_config(&config, provider, session, &message, &body_text);
                if !pics.is_empty() {
                    found = pics;
                    break;
                }
            }
        }
        crate::pictures::to_data_urls(&found)
    })
    .await
    .map_err(|error| error.to_string())?;
    Ok(json!({"pictures": urls}))
}
