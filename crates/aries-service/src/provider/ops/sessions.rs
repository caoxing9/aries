use super::super::{ProviderFamily, antigravity, codex};
use serde_json::Value;
use std::io;

pub(crate) async fn archive_thread(
    family: &str,
    settings: &Value,
    thread: &str,
    archived: bool,
) -> io::Result<()> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Codex) => codex::archive(settings, thread, archived).await,
        _ => Err(io::Error::other(format!(
            "{family} does not support archiving threads"
        ))),
    }
}

pub(crate) async fn rename_thread(
    family: &str,
    settings: &Value,
    thread: &str,
    name: &str,
) -> io::Result<()> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Codex) => codex::rename(settings, thread, name).await,
        _ => Err(io::Error::other(format!(
            "{family} does not support renaming threads"
        ))),
    }
}

pub(crate) async fn list_sessions(
    family: &str,
    provider: &str,
    settings: &Value,
    limit: usize,
    query: &str,
) -> Vec<Value> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => {
            antigravity::list_sessions(provider, settings, limit, query).await
        }
        _ => Vec::new(),
    }
}

pub(crate) async fn load_session(
    family: &str,
    settings: &Value,
    cwd: &str,
    handle: &str,
) -> Result<Vec<Value>, String> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => antigravity::load_session(settings, cwd, handle).await,
        _ => Err(format!("{family} does not support loading remote sessions")),
    }
}

pub(crate) fn list_mcp_servers(family: &str, settings: &Value, cwd: Option<&str>) -> Vec<Value> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => antigravity::list_mcp_servers(settings, cwd),
        _ => Vec::new(),
    }
}

pub(crate) fn mutate_mcp_server(
    family: &str,
    settings: &Value,
    action: &str,
    request: &Value,
    cwd: Option<&str>,
) -> Result<Vec<Value>, String> {
    match ProviderFamily::parse(family) {
        Some(ProviderFamily::Antigravity) => {
            antigravity::mutate_mcp_server(settings, action, request, cwd)
        }
        _ => Err(format!("{family} MCP servers are not managed here")),
    }
}
