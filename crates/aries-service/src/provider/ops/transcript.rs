#[cfg(test)]
use super::super::codex;
use super::super::{antigravity, claude, gemini};
use serde_json::Value;
use std::path::PathBuf;

pub(crate) fn claude_said(content: &Value) -> String {
    claude::said(content)
}

pub(crate) fn claude_detail(name: &str, input: &Value) -> Value {
    claude::detail(name, input)
}

pub(crate) fn claude_answered_named(
    name: &str,
    detail: Value,
    text: &str,
    result: &Value,
    failed: bool,
) -> Value {
    claude::answered_named(name, detail, text, result, failed)
}

pub(crate) fn antigravity_app_data_dir(settings: &Value) -> Option<PathBuf> {
    Some(antigravity::home(settings)?.join(antigravity::APP_DATA))
}

pub(crate) fn antigravity_default_home() -> &'static str {
    antigravity::DEFAULT_HOME
}

pub(crate) fn gemini_env_file(settings: &Value) -> Option<PathBuf> {
    Some(gemini::folder(settings)?.join(".env"))
}

#[cfg(test)]
pub(crate) fn claude_with_skills_marked(commands: Value) -> Value {
    claude::with_skills_marked(commands)
}

#[cfg(test)]
pub(crate) fn codex_skills_of(result: &Value) -> Vec<Value> {
    codex::skills_of(result)
}

#[cfg(test)]
pub(crate) const ANTIGRAVITY_APP_DATA: &str = antigravity::APP_DATA;

#[cfg(test)]
pub(crate) const ANTIGRAVITY_AUTH_STATE_FILE: &str = antigravity::AUTH_STATE_FILE;
