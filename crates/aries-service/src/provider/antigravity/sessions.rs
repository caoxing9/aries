use super::super::{
    acp::{merge_call_update, row},
    compaction,
};
use super::ephemeral::EphemeralAcp;
use super::profile::auth_error;
use super::tools::{is_terminal_call_status, todo_item};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};

#[derive(Default)]
pub(super) struct SessionReplay {
    pub(super) items: Vec<Value>,
    calls: HashMap<String, Value>,
    call_index: HashMap<String, usize>,
    last_text_kind: Option<&'static str>,
}

impl SessionReplay {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn push_text(&mut self, kind: &'static str, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.last_text_kind == Some(kind)
            && let Some(last) = self.items.last_mut()
            && last["type"] == kind
            && let Some(Value::String(prev)) = last.get_mut("text")
        {
            prev.push_str(text);
            return;
        }
        self.items.push(json!({"type": kind, "text": text}));
        self.last_text_kind = Some(kind);
    }

    pub(super) fn apply(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("compaction_update" | "compaction_summary_chunk") => {
                if let Some(mut item) = compaction::acp_update(update) {
                    if let Some(previous) = self.items.iter_mut().rev().find(|entry| {
                        entry["type"] == "compaction"
                            && entry["compactionId"] == item["compactionId"]
                    }) {
                        if item["status"] != "loading" {
                            *previous = item;
                        }
                    } else {
                        if item["status"] == "loading" {
                            item["status"] = json!("unconfirmed");
                        }
                        self.items.push(item);
                        self.last_text_kind = None;
                    }
                }
            }
            Some("user_message_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.push_text("user_message", text);
                }
            }
            Some("agent_message_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.push_text("assistant_message", text);
                }
            }
            Some("agent_thought_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.push_text("reasoning", text);
                }
            }
            Some(kind @ ("tool_call" | "tool_call_update")) => {
                let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
                    return;
                };
                let done = {
                    let call = self.calls.entry(id.clone()).or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *call = json!({});
                    }
                    merge_call_update(call, update);
                    is_terminal_call_status(call["status"].as_str())
                };
                let owned_snapshot = if done { self.calls.remove(&id) } else { None };
                let snapshot = owned_snapshot.as_ref().unwrap_or_else(|| &self.calls[&id]);
                let title = snapshot["title"].as_str().unwrap_or_default();
                if title.ends_with("update_steps") {
                    if let Some(steps) = snapshot["rawInput"]["steps"].as_array() {
                        let list: Vec<_> = steps
                            .iter()
                            .map(|step| todo_item(&step["title"], step["status"].as_str()))
                            .collect();
                        self.items.push(json!({"type": "todo_list", "items": list}));
                        self.last_text_kind = None;
                    }
                    return;
                }
                let shown = row(&id, snapshot);
                if let Some(&idx) = self.call_index.get(&id) {
                    self.items[idx] = shown;
                } else {
                    self.call_index.insert(id, self.items.len());
                    self.items.push(shown);
                    self.last_text_kind = None;
                }
            }
            Some("plan") => {
                let list: Vec<_> = update["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| todo_item(&entry["content"], entry["status"].as_str()))
                    .collect();
                if !list.is_empty() {
                    self.items.push(json!({"type": "todo_list", "items": list}));
                    self.last_text_kind = None;
                }
            }
            _ => {}
        }
    }
}

pub async fn list_sessions(
    provider: &str,
    settings: &Value,
    limit: usize,
    query: &str,
) -> Vec<Value> {
    let cwd = std::env::temp_dir().display().to_string();
    let label = settings["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Antigravity")
        .to_owned();
    let needle = query.trim().to_lowercase();
    let listing = async {
        let (mut acp, started) = EphemeralAcp::start(settings, &cwd, None, Duration::from_secs(20))
            .await
            .ok()?;
        if started
            .pointer("/agentCapabilities/sessionCapabilities/list")
            .is_none_or(Value::is_null)
        {
            return Some(Vec::new());
        }
        acp.authenticate().await.ok()?.ok()?;

        let mut sessions = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..5 {
            let mut params = json!({});
            if let Some(c) = cursor.as_deref() {
                params["cursor"] = json!(c);
            }
            let Ok(Ok(res)) = acp.request("session/list", params).await else {
                break;
            };
            for entry in res["sessions"].as_array().into_iter().flatten() {
                let Some(id) = entry["sessionId"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let cwd = entry["cwd"].as_str().unwrap_or_default();
                if cwd.is_empty() {
                    continue;
                }
                let title = entry["title"].as_str().map(str::trim).unwrap_or_default();
                if !needle.is_empty()
                    && !title.to_lowercase().contains(&needle)
                    && !cwd.to_lowercase().contains(&needle)
                {
                    continue;
                }
                let updated = entry["updatedAt"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
                sessions.push(json!({
                    "providerId": provider,
                    "providerLabel": label,
                    "providerHandleId": id,
                    "cwd": cwd,
                    "title": if title.is_empty() { Value::Null } else { json!(title) },
                    "lastActivityAt": updated,
                }));
                if sessions.len() >= limit {
                    return Some(sessions);
                }
            }
            cursor = res["nextCursor"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        Some(sessions)
    };
    tokio::time::timeout(Duration::from_secs(20), listing)
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

pub async fn load_session(
    settings: &Value,
    cwd: &str,
    session_id: &str,
) -> Result<Vec<Value>, String> {
    let local = crate::history::read("antigravity", settings, session_id);
    if !local.is_empty() {
        return Ok(local);
    }
    let loading = async {
        let (mut acp, started) = EphemeralAcp::start(settings, cwd, None, Duration::from_secs(30))
            .await
            .map_err(|e| e.to_string())?;
        let can_load = started["agentCapabilities"]["loadSession"] == true
            || !started["agentCapabilities"]["sessionCapabilities"]["load"].is_null();
        if !can_load {
            return Err("Antigravity CLI does not support session/load".to_owned());
        }
        acp.authenticate()
            .await
            .map_err(|e| e.to_string())?
            .map_err(|(code, said)| auth_error(code, said, acp.method))?;
        let mut replay = SessionReplay::new();
        acp.request_with_updates(
            "session/load",
            json!({"sessionId": session_id, "cwd": cwd, "mcpServers": []}),
            |params| {
                replay.apply(&params["update"]);
            },
        )
        .await
        .map_err(|e| e.to_string())?
        .map_err(|(_, said)| said)?;
        acp.close_session(session_id).await;
        Ok(replay.items)
    };
    tokio::time::timeout(Duration::from_secs(30), loading)
        .await
        .map_err(|_| "Antigravity timed out while loading session".to_owned())?
}
