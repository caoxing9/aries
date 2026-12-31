use super::router::{RouteCandidate, resolve_target_or_route_any, target_item};
use crate::{
    peers::{self, Peer, Reached},
    provider,
};
use serde_json::{Map, Value, json};

type Resolved = (
    String,
    &'static str,
    String,
    Option<String>,
    Option<String>,
    bool,
    Vec<RouteCandidate>,
);

pub(super) struct Hosted {
    pub(super) peer: Peer,
    entries: Vec<Value>,
    config: Value,
}

pub(super) async fn asked(request: &Value) -> Result<Option<Hosted>, String> {
    match &request["agentHost"] {
        Value::Null => Ok(None),
        Value::String(spec) if !spec.trim().is_empty() => {
            Ok(Some(Hosted::new(peers::reach(spec).await?)))
        }
        _ => Err("agentHost must be the name or id of a paired computer".into()),
    }
}

impl Hosted {
    pub(super) fn new(reached: Reached) -> Self {
        let providers: Map<String, Value> = reached
            .entries
            .iter()
            .filter_map(|entry| {
                let settings = json!({
                    "extends": entry["family"],
                    "enabled": true,
                    "allowAutoRoute": entry["allowAutoRoute"] != false,
                });
                Some((entry["provider"].as_str()?.to_owned(), settings))
            })
            .collect();
        Self {
            peer: reached.peer,
            entries: reached.entries,
            config: json!({"providers": providers}),
        }
    }

    fn entry(&self, provider: &str) -> Option<&Value> {
        self.entries
            .iter()
            .find(|entry| entry["provider"] == provider)
    }

    pub(super) fn resolve(
        &self,
        caller: Option<&str>,
        to: Option<&str>,
        route: Option<&Value>,
        agent_initiated: bool,
    ) -> Result<Resolved, String> {
        let name = &self.peer.name;
        let any = json!({"strategy": "any"});
        let route = match (to, route.filter(|route| !route.is_null())) {
            (None, None) => Some(&any),
            (_, route) => route,
        };
        let quota = |provider: &str| {
            self.entry(provider)
                .map(|entry| entry["quota"].clone())
                .filter(Value::is_object)
        };
        let found =
            resolve_target_or_route_any(&self.config, &self.entries, caller, to, route, quota)
                .map_err(|why| format!("On '{name}': {why}"))?;
        let Some(entry) = self.entry(&found.0) else {
            let there: Vec<&str> = self
                .entries
                .iter()
                .filter_map(|entry| entry["provider"].as_str())
                .collect();
            return Err(format!(
                "'{name}' has no '{}' to use. Only Claude Code can work on another computer's folder; there: {}",
                found.0,
                there.join(", ")
            ));
        };
        if entry["status"] != "ready" {
            return Err(format!("'{}' is not ready on '{name}'", found.0));
        }
        if agent_initiated && entry["allowAutoRoute"] == false {
            return Err(format!(
                "'{}' on '{name}' is reserved for the user's manual use (allowAutoRoute=false) and cannot be chosen by an agent. Do not substitute another target without asking the user",
                found.0
            ));
        }
        self.has_model(&found.0, found.3.as_deref())?;
        Ok(found)
    }

    pub(super) fn has_model(&self, provider: &str, model: Option<&str>) -> Result<(), String> {
        let there: Vec<&str> = self
            .entry(provider)
            .and_then(|entry| entry["models"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|known| known["id"].as_str())
            .collect();
        match model {
            Some(model) if !there.is_empty() && !there.contains(&model) => Err(format!(
                "'{provider}' on '{}' has no model '{model}'. There: {}",
                self.peer.name,
                there.join(", ")
            )),
            _ => Ok(()),
        }
    }

    pub(super) fn thinking(&self, provider: &str, model: &str) -> Option<String> {
        let entry = self.entry(provider)?;
        entry["defaultThinking"].as_str()?;
        provider::model_thinking(&entry["models"], model)
    }

    pub(super) fn said(&self) -> Value {
        json!({"id": self.peer.id, "name": self.peer.name})
    }
}

pub(super) async fn listed() -> Vec<Value> {
    peers::listed(|entry| {
        let mut item = target_item(entry, Some(entry["quota"].clone()).filter(Value::is_object));
        if let Some(item) = item.as_object_mut() {
            item.remove("roles");
        }
        item
    })
    .await
}

#[cfg(test)]
mod tests;
