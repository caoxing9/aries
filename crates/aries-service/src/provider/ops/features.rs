use super::super::{ProviderFamily, antigravity, codex};
use serde_json::Value;

pub(crate) fn features(
    family: Option<&str>,
    settings: &Value,
    cwd: Option<&str>,
    values: &Value,
) -> Vec<Value> {
    match family.and_then(ProviderFamily::parse) {
        Some(ProviderFamily::Antigravity) => antigravity::features(settings, cwd, values),
        Some(ProviderFamily::Codex) => codex::features(settings, values),
        _ => Vec::new(),
    }
}

pub(crate) fn discover_antigravity_agents(settings: &Value, cwd: Option<&str>) -> Vec<String> {
    antigravity::discover_agents(settings, cwd)
}

pub(crate) fn features_with_antigravity_agents(agents: Vec<String>, values: &Value) -> Vec<Value> {
    antigravity::features_with_agents(agents, values)
}

pub(crate) fn codex_features_with_speeds(
    speeds: Option<&(Vec<Value>, String)>,
    values: &Value,
) -> Vec<Value> {
    codex::features_with_speeds(speeds, values)
}
