use super::{Host, now};
use crate::{provider, state::State};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    path::Path,
};

pub(super) struct CachedUsageMeta {
    epoch: u64,
    config_rev: crate::models::Revision,
    waiting: usize,
    orch_stats: Option<Value>,
    features: Option<Vec<Value>>,
    provider: Option<String>,
    cwd: Option<String>,
    feature_values: Value,
}

pub(super) struct ProjectionCache {
    pub(super) agent_meta_epoch: Cell<u64>,
    pub(super) usage_meta: HashMap<String, CachedUsageMeta>,
}

impl ProjectionCache {
    pub(super) fn new() -> Self {
        Self {
            agent_meta_epoch: Cell::new(0),
            usage_meta: HashMap::new(),
        }
    }
}

pub(super) fn standing<'a>(agents: impl Iterator<Item = &'a Value> + Clone) -> &'static str {
    let any = |test: fn(&Value) -> bool| agents.clone().any(test);
    if any(|agent| {
        agent["pendingPermissions"]
            .as_array()
            .is_some_and(|asked| !asked.is_empty())
    }) {
        "needs_input"
    } else if any(|agent| agent["status"] == "running") {
        "running"
    } else if any(|agent| {
        agent["status"] == "error"
            && agent["requiresAttention"] == true
            && !agent["continueAt"].is_string()
    }) {
        "failed"
    } else if any(|agent| agent["continueAt"].is_string()) {
        "waiting"
    } else if any(|agent| agent["requiresAttention"] == true) {
        "attention"
    } else {
        "done"
    }
}

pub(crate) fn provider_features(
    home: &Path,
    provider: &str,
    cwd: Option<&str>,
    values: &Value,
) -> Vec<Value> {
    let Ok(config) = crate::config::read(home) else {
        return Vec::new();
    };
    let settings = &config["providers"][provider];
    provider::ops::features::features(provider::family(provider, settings), settings, cwd, values)
}

pub(super) fn feature_values_of(agent: &Value) -> Value {
    if agent["featureValues"].is_object() {
        return agent["featureValues"].clone();
    }
    let mut map = serde_json::Map::new();
    for feat in agent["features"].as_array().into_iter().flatten() {
        if let Some(id) = feat["id"].as_str()
            && !feat["value"].is_null()
        {
            map.insert(id.to_owned(), feat["value"].clone());
        }
    }
    Value::Object(map)
}

#[derive(Default)]
struct FeatureCache {
    codex: HashMap<String, Option<(Vec<Value>, String)>>,
    antigravity: HashMap<(String, Option<String>), Vec<String>>,
}

impl FeatureCache {
    fn provider_features(
        &mut self,
        config: Option<&Value>,
        provider: &str,
        cwd: Option<&str>,
        values: &Value,
    ) -> Vec<Value> {
        let Some(config) = config else {
            return Vec::new();
        };
        let settings = &config["providers"][provider];
        match provider::family(provider, settings) {
            Some("antigravity") => {
                let key = (provider.to_owned(), cwd.map(str::to_owned));
                let agents = self
                    .antigravity
                    .entry(key)
                    .or_insert_with(|| {
                        provider::ops::features::discover_antigravity_agents(settings, cwd)
                    })
                    .clone();
                provider::ops::features::features_with_antigravity_agents(agents, values)
            }
            Some("codex") => {
                let speeds = self
                    .codex
                    .entry(provider.to_owned())
                    .or_insert_with(|| crate::models::codex_speeds(settings));
                provider::ops::features::codex_features_with_speeds(speeds.as_ref(), values)
            }
            _ => Vec::new(),
        }
    }
}

struct EnrichContext<'a> {
    config: Option<Value>,
    index: crate::orchestration::AgentIndex<'a>,
    features: FeatureCache,
}

impl<'a> EnrichContext<'a> {
    fn new(home: &Path, state: &'a State) -> Self {
        Self {
            config: crate::config::read(home).ok(),
            index: crate::orchestration::AgentIndex::build(state),
            features: FeatureCache::default(),
        }
    }

    fn project(
        &mut self,
        state: &State,
        agent: &Value,
        meta_ctx: Option<(u64, crate::models::Revision)>,
    ) -> (Value, Option<CachedUsageMeta>) {
        let mut out = agent.clone();
        crate::orchestration::strip_internal_fields(&mut out);
        crate::orchestration::execution::project(&mut out);
        if let Some(worker_state) =
            crate::orchestration::execution::worker_projection_with_index(&out, state, &self.index)
        {
            out["workerState"] = worker_state;
        }
        let capture = meta_ctx.is_some();
        let mut waiting = 0usize;
        let mut orch_stats = None;
        if let Some(id) = out["id"].as_str().map(str::to_owned) {
            let pending = state.inbox.get(&id).map_or(0, Vec::len);
            if pending > 0 {
                out["pendingInboxCount"] = json!(pending);
            }
            waiting = self.index.active_notifying_workers(state, &id);
            if waiting > 0 {
                out["waitingOnWorkers"] = json!(waiting);
            }
            if let Some(stats) = self.index.tree_stats(state, &id) {
                if capture {
                    orch_stats = Some(stats.clone());
                }
                out["orchStats"] = stats;
            }
        }
        let provider = out["provider"].as_str().map(str::to_owned);
        let cwd = (provider.is_some() || capture)
            .then(|| out["cwd"].as_str().map(str::to_owned))
            .flatten();
        let mut cached_features = None;
        let mut values = Value::Null;
        if let Some(ref provider) = provider {
            values = feature_values_of(&out);
            let features = self.features.provider_features(
                self.config.as_ref(),
                provider,
                cwd.as_deref(),
                &values,
            );
            if !features.is_empty() || out["features"].is_array() {
                if capture {
                    cached_features = Some(features.clone());
                }
                out["features"] = Value::Array(features);
            }
        } else if capture {
            values = feature_values_of(&out);
        }
        let meta = meta_ctx.map(|(epoch, config_rev)| CachedUsageMeta {
            epoch,
            config_rev,
            waiting,
            orch_stats,
            features: cached_features,
            provider,
            cwd,
            feature_values: values,
        });
        (out, meta)
    }
}

pub(crate) fn enrich_batch<'a>(
    home: &Path,
    state: &'a State,
    agents: impl IntoIterator<Item = &'a Value>,
) -> Vec<Value> {
    let mut ctx = EnrichContext::new(home, state);
    agents
        .into_iter()
        .map(|agent| ctx.project(state, agent, None).0)
        .collect()
}

pub(super) fn enrich_agent(home: &Path, state: &State, agent: &Value) -> Value {
    let mut ctx = EnrichContext::new(home, state);
    ctx.project(state, agent, None).0
}

pub(crate) fn enrich(home: &Path, state: &State, agent: &Value) -> Value {
    enrich_agent(home, state, agent)
}

impl Host {
    pub(crate) fn update_agent(&mut self, agent: &str) {
        self.update_agent_ids(std::iter::once(agent));
    }

    pub(crate) fn update_agents(&mut self, ids: &[String]) {
        if !ids.is_empty() {
            self.update_agent_ids(ids.iter().map(String::as_str));
        }
    }

    fn update_agent_ids<'a>(&mut self, ids: impl IntoIterator<Item = &'a str>) {
        let targets: Vec<String> = ids
            .into_iter()
            .filter(|id| self.state.agents.contains_key(*id))
            .map(str::to_owned)
            .collect();
        if targets.is_empty() {
            return;
        }
        let next_epoch = self.projection.agent_meta_epoch.get().wrapping_add(1);
        self.projection.agent_meta_epoch.set(next_epoch);
        let config_rev = crate::models::Revision::read(self.home.join("config.json"));
        let mut ctx = EnrichContext::new(&self.home, &self.state);
        let mut workspaces = Vec::new();
        let mut seen_workspaces = HashSet::new();
        let mut refreshed_meta = Vec::with_capacity(targets.len());

        for id in &targets {
            let Some(record) = self.state.agents.get(id) else {
                continue;
            };
            let (enriched, meta) =
                ctx.project(&self.state, record, Some((next_epoch, config_rev.clone())));
            if let Some(meta) = meta {
                refreshed_meta.push((id.clone(), meta));
            }
            self.publish("agent_update", json!({"kind":"upsert","agent":enriched}));
            if let Some(workspace) = record["workspaceId"].as_str()
                && seen_workspaces.insert(workspace.to_owned())
            {
                workspaces.push(workspace.to_owned());
            }
        }
        drop(ctx);
        if self.projection.usage_meta.len() > self.state.agents.len() + 64 {
            let agents = &self.state.agents;
            self.projection
                .usage_meta
                .retain(|id, _| agents.contains_key(id));
        }
        for (id, meta) in refreshed_meta {
            self.projection.usage_meta.insert(id, meta);
        }
        for workspace in workspaces {
            let status = standing(self.state.agents.values().filter(|agent| {
                agent["workspaceId"] == workspace.as_str() && agent["archivedAt"].is_null()
            }));
            if let Some(record) = self.state.workspaces.get_mut(&workspace)
                && record["archivedAt"].is_null()
                && record["status"] != status
            {
                self.checkouts.stale.insert(workspace.clone());
                record["status"] = json!(status);
                record["activityAt"] = now();
                let record = record.clone();
                self.publish(
                    "workspace_update",
                    json!({"kind":"upsert","workspace":record}),
                );
            }
        }
    }

    pub(super) fn update_agent_usage(&mut self, agent: &str) {
        let Some(record) = self.state.agents.get(agent) else {
            return;
        };
        let epoch = self.projection.agent_meta_epoch.get();
        let values = feature_values_of(record);
        let provider = record["provider"].as_str();
        let cwd = record["cwd"].as_str();
        let cached_hit = self.projection.usage_meta.get(agent).filter(|meta| {
            meta.epoch == epoch
                && meta.provider.as_deref() == provider
                && meta.cwd.as_deref() == cwd
                && meta.feature_values == values
                && meta.config_rev.current()
        });
        let enriched = if let Some(meta) = cached_hit {
            let mut out = record.clone();
            crate::orchestration::strip_internal_fields(&mut out);
            let pending = self.state.inbox.get(agent).map_or(0, Vec::len);
            if pending > 0 {
                out["pendingInboxCount"] = json!(pending);
            }
            crate::orchestration::execution::project(&mut out);
            if out.pointer("/lineage/visibility").and_then(Value::as_str) == Some("supervised")
                && let Some(worker_state) =
                    crate::orchestration::execution::worker_projection(&out, &self.state)
            {
                out["workerState"] = worker_state;
            }
            if meta.waiting > 0 {
                out["waitingOnWorkers"] = json!(meta.waiting);
            }
            if let Some(stats) = &meta.orch_stats {
                out["orchStats"] = stats.clone();
            }
            if let Some(features) = &meta.features {
                out["features"] = Value::Array(features.clone());
            }
            out
        } else {
            let config_rev = crate::models::Revision::read(self.home.join("config.json"));
            let mut ctx = EnrichContext::new(&self.home, &self.state);
            let (out, meta) = ctx.project(&self.state, record, Some((epoch, config_rev)));
            drop(ctx);
            if let Some(meta) = meta {
                self.projection.usage_meta.insert(agent.to_owned(), meta);
            }
            out
        };
        self.publish("agent_update", json!({"kind":"upsert","agent":enriched}));
    }
}
