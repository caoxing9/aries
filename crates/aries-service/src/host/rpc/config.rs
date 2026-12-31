use super::super::{Host, Shared, projection::provider_features, text};
use super::{PostEffects, Reply};
use crate::provider;
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn handle(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Option<Result<Reply, String>> {
    handle_inner(shared, host, kind, request, effects).transpose()
}

fn handle_inner(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
    effects: &mut PostEffects,
) -> Result<Option<Reply>, String> {
    let payload = match kind {
        "session.events.set_subscription.request" | "agent.timeline.set_subscription.request" => {
            json!({})
        }
        "get_providers_snapshot_request" => {
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            crate::models::watch::check(shared, host, &config);
            provider::snapshot(&config)
        }
        "experiments.get.request" | "experiments.set.request" => {
            let config = if kind == "experiments.set.request" {
                let patch = crate::experiments::patch(request)?;
                let config =
                    crate::config::update(&host.home, &patch).map_err(|error| error.to_string())?;
                host.experiments_changed(&config)?;
                if crate::habits::Settings::from_config(&config).enabled
                    && crate::habits::load(&host.home).last_analyzed_at.is_none()
                {
                    effects.trigger_habit_analyze = true;
                }
                config
            } else {
                crate::config::read(&host.home).map_err(|error| error.to_string())?
            };
            json!({"experiments":config["experiments"]})
        }
        "get_daemon_config_request" => {
            json!({"config":crate::config::read(&host.home).map_err(|error| error.to_string())?})
        }
        "set_daemon_config_request" => {
            let config = crate::config::update(&host.home, &request["config"])
                .map_err(|error| error.to_string())?;
            if request["config"]
                .pointer("/orchestration/maxConsecutiveFailures")
                .is_some()
            {
                let limits = crate::orchestration::Limits::from_config(&config);
                let changed: Vec<_> = host
                    .state
                    .agents
                    .iter_mut()
                    .filter_map(|(id, agent)| limits.sync_failure_limit(agent).then(|| id.clone()))
                    .collect();
                if !changed.is_empty() {
                    host.persist().map_err(|error| error.to_string())?;
                    host.update_agents(&changed);
                }
            }
            if !crate::limits::enabled(&config) {
                let waiting: Vec<String> = host
                    .state
                    .agents
                    .iter_mut()
                    .filter_map(|(id, agent)| crate::limits::forget(agent).then(|| id.clone()))
                    .collect();
                if !waiting.is_empty() {
                    host.persist().map_err(|error| error.to_string())?;
                }
                host.update_agents(&waiting);
            }
            if request["config"].get("experiments").is_some() {
                host.experiments_changed(&config)?;
                if crate::habits::Settings::from_config(&config).enabled
                    && crate::habits::load(&host.home).last_analyzed_at.is_none()
                {
                    effects.trigger_habit_analyze = true;
                }
            }
            host.restart_idle_sessions();
            if request["config"].get("providers").is_some()
                || request["config"].get("removeProviders").is_some()
            {
                crate::models::watch::check(shared, host, &config);
            }
            host.publish("providers_snapshot_update", provider::snapshot(&config));
            if request["config"].get("todo").is_some() {
                host.publish("todo_update", json!({}));
            }
            if request["config"].get("archivedWorktreeCleanup").is_some()
                || request["config"]
                    .pointer("/orchestration/autoCleanupSettledWorktrees")
                    .is_some()
            {
                effects.trigger_worktree_sweep = true;
            }
            json!({"config":config})
        }
        "daemon.get_pairing_offer.request" => json!({"relayEnabled":false,"url":null}),
        "provider.mcp.list.request" => {
            let name = text(request, "provider")?;
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][name];
            let family = provider::family(name, settings).ok_or("Unknown provider")?;
            let cwd = request["cwd"].as_str();
            let servers = match family {
                "antigravity" => provider::ops::sessions::list_mcp_servers(family, settings, cwd),
                _ => return Err(format!("{name} MCP servers are not managed here")),
            };
            json!({"provider":name,"servers":servers})
        }
        "provider.mcp.mutate.request" => {
            let name = text(request, "provider")?;
            let action = text(request, "action")?;
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][name];
            let family = provider::family(name, settings).ok_or("Unknown provider")?;
            let cwd = request["cwd"].as_str();
            let servers =
                provider::ops::sessions::mutate_mcp_server(family, settings, action, request, cwd)?;
            let agents = &host.state.agents;
            let keep: HashSet<String> = host
                .sessions
                .live
                .keys()
                .filter(|agent| {
                    agents.get(*agent).is_some_and(|record| {
                        record["provider"] != name || record["status"] == "running"
                    })
                })
                .cloned()
                .collect();
            host.sessions.live.retain(|agent, _| keep.contains(agent));
            json!({"provider":name,"servers":servers})
        }
        "restart_server_request" | "daemon.update.request" => {
            host.restart = true;
            json!({"status":"restarting"})
        }
        "list_provider_features_request" => {
            let draft = &request["draftConfig"];
            let provider = draft["provider"]
                .as_str()
                .or_else(|| request["provider"].as_str())
                .unwrap_or_default();
            let cwd = draft["cwd"].as_str().or_else(|| request["cwd"].as_str());
            let values = if draft["featureValues"].is_object() {
                &draft["featureValues"]
            } else {
                &request["featureValues"]
            };
            let features = if provider.is_empty() {
                Vec::new()
            } else {
                provider_features(&host.home, provider, cwd, values)
            };
            json!({"provider":provider,"features":features})
        }
        "aries.push.usage.request" => {
            host.push.usage(
                text(request, "label")?,
                request["percent"].as_u64().unwrap_or(0) as u32,
                request["ends"].as_str(),
            );
            json!({})
        }
        "push.register.request" => {
            let reply = host.push.register_request(request)?;
            if host.push.needs_gateway_refresh() {
                effects.refresh_push_gateway = true;
            }
            reply
        }
        "push.sync_auth.request" => {
            let reply = host.push.sync_auth_request(request)?;
            if host.push.needs_gateway_refresh() {
                effects.refresh_push_gateway = true;
            }
            reply
        }
        _ => return Ok(None),
    };
    Ok(Some(Reply::Payload(payload)))
}
