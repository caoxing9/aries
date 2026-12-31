use super::super::{
    hosted,
    router::{
        RouteResolution, agent_route_or_default, list_targets, resolve_route,
        resolve_target_or_route_with_quota,
    },
    tree::agent_by_token,
};
use crate::host::{Host, Shared};
use serde_json::{Value, json};

fn field<'a>(request: &'a Value, key: &str) -> Option<&'a str> {
    request[key]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

pub(super) async fn handle_targets(shared: &Shared, request: &Value) -> Result<Value, String> {
    let mut targets = {
        let host = shared.borrow();
        if let Some(token) = request["token"].as_str().filter(|s| !s.is_empty()) {
            agent_by_token(&host.state, token)?;
        }
        list_targets(&crate::config::read(&host.home).map_err(|error| error.to_string())?)
    };
    targets["agentHosts"] = json!(hosted::listed().await);
    Ok(targets)
}

fn caller_of(host: &Host, request: &Value) -> Result<Option<String>, String> {
    let explicit = field(request, "agentId").or_else(|| field(request, "parentAgentId"));
    let provider_of = |id: &str| {
        host.state
            .agents
            .get(id)
            .and_then(|agent| agent["provider"].as_str())
            .map(str::to_owned)
    };
    if let Some(token) = field(request, "token") {
        let caller = agent_by_token(&host.state, token)?;
        if explicit.is_some_and(|explicit| explicit != caller) {
            return Err("agentId does not match authenticated agent token".into());
        }
        return Ok(provider_of(&caller));
    }
    Ok(field(request, "callerProvider")
        .map(str::to_owned)
        .or_else(|| provider_of(explicit?)))
}

pub(super) async fn handle_route(shared: &Shared, request: &Value) -> Result<Value, String> {
    let hosted = hosted::asked(request).await?;
    let host = shared.borrow();
    let agent_initiated = field(request, "token").is_some();
    let caller = caller_of(&host, request)?;
    let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
    let raw_to = field(request, "to");
    let role = crate::roles::resolve(&config, request["agentRoleId"].as_str(), raw_to)?;
    let raw_to = role.as_ref().map(|role| role.provider.as_str()).or(raw_to);
    let raw_route = request
        .get("route")
        .filter(|route| !route.is_null() && role.is_none());
    let resolved = match &hosted {
        Some(hosted) => hosted.resolve(caller.as_deref(), raw_to, raw_route, agent_initiated)?,
        None if raw_to.is_none() => {
            let route = agent_route_or_default(raw_route, raw_to, agent_initiated)
                .unwrap_or_else(|| json!({}));
            return Ok(resolve_route(&config, caller.as_deref(), &route)?.to_json());
        }
        None => resolve_target_or_route_with_quota(
            &config,
            caller.as_deref(),
            raw_to,
            raw_route,
            agent_initiated,
            crate::account::cached_quota,
        )?,
    };
    let (provider, family, label, model, reason, used_fallback, candidates) = resolved;
    let mut out = RouteResolution {
        provider,
        family,
        label,
        model: role.and_then(|role| role.model).or(model),
        reason: reason.unwrap_or_else(|| "explicit target".to_owned()),
        used_fallback,
        candidates,
    }
    .to_json();
    if let Some(hosted) = &hosted {
        out["agentHost"] = hosted.said();
    }
    Ok(out)
}
