use super::super::{ProviderFamily, antigravity, claude, dsh, grok};
use serde_json::Value;

pub(crate) fn list_models(family: &str, settings: &Value) -> Option<Vec<Value>> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Grok) => Some(grok::models(settings)),
        Some(ProviderFamily::Dsh) => Some(dsh::models(settings)),
        Some(ProviderFamily::Antigravity) => Some(antigravity::models(settings)),
        _ => None,
    }
}

pub(crate) async fn refresh_models(
    family: &str,
    settings: &Value,
    cwd: &str,
) -> Result<(), String> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => antigravity::refresh_models(settings).await,
        Some(ProviderFamily::Claude) => claude::refresh_models(settings).await,
        Some(ProviderFamily::Grok) => grok::refresh(settings, cwd)
            .await
            .map(drop)
            .map_err(|error| error.to_string()),
        Some(ProviderFamily::Dsh) => dsh::refresh(settings, cwd)
            .await
            .map(drop)
            .map_err(|error| error.to_string()),
        _ => Err(format!("Cannot discover models for {family}")),
    }
}

pub(crate) fn profile_key(family: &str, settings: &Value) -> Option<String> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => Some(format!(
            "{}:{}",
            antigravity::method(settings),
            antigravity::home(settings).unwrap_or_default().display()
        )),
        Some(ProviderFamily::Grok) => Some(grok::profile(settings)),
        Some(ProviderFamily::Dsh) => Some(dsh::profile(settings)),
        _ => None,
    }
}

pub(crate) fn antigravity_models_and_plan(settings: &Value) -> (Vec<Value>, Option<Value>) {
    (antigravity::models(settings), antigravity::plan(settings))
}
