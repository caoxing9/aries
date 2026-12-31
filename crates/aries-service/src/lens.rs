//! What a connection sees and may ask, as to agents lent to other computers
//! ([`crate::borrow`]).
//!
//! A computer paired only for the agents here comes through the desktop's
//! bridge, which names it in its hello (`lent`). It sees its own
//! conversations, those working on its folders, and nothing else of this
//! computer; what it may ask is listed here, and of each request only the
//! fields named are read. Every other connection (this computer's own, its
//! phones, a computer paired for all) sees everything but those
//! conversations.

use crate::{
    borrow::{self, Connection},
    host::Shared,
    provider,
    state::State,
};
use serde_json::{Value, json};
use std::path::Path;

/// The events of a conversation that go to the computer it works for.
const EVENTS: [&str; 9] = [
    "agent_update",
    "workspace_update",
    "agent_stream",
    "agent.timeline.replacement",
    "agent.turn_subagents.update",
    "agent_permission_request",
    "agent_permission_resolved",
    "agent_attention_required",
    "agent.background_work.update",
];

/// A conversation's labels a client may set: how it lists it.
const LABELS: [&str; 4] = ["aries.group", "aries.named", "aries.pinned", "aries.muted"];

pub(crate) fn place(state: &State, v: &Value) -> Option<String> {
    let of = |record: &Value| {
        ["cwd", "workspaceDirectory", "projectRootPath"]
            .iter()
            .find_map(|key| borrow::place_in(record[*key].as_str()?))
    };
    let known = |records: &std::collections::BTreeMap<String, Value>, id: &Value| {
        records.get(id.as_str()?).and_then(of)
    };
    of(v)
        .or_else(|| {
            ["agent", "workspace", "project"]
                .iter()
                .find_map(|key| of(&v[*key]))
        })
        .or_else(|| known(&state.agents, &v["agentId"]))
        .or_else(|| known(&state.agents, &v["parentAgentId"]))
        .or_else(|| known(&state.workspaces, &v["workspaceId"]))
        .or_else(|| known(&state.projects, &v["projectId"]))
        .or_else(|| known(&state.workspaces, &v["id"]))
        .or_else(|| known(&state.projects, &v["id"]))
}

fn seen(home: &Path, state: &State, who: &Connection, v: &Value) -> bool {
    match (who.lent(), place(state, v)) {
        (None, place) => place.is_none(),
        (Some(lent), Some(place)) => borrow::owner(home, &place).as_deref() == Some(lent),
        (Some(_), None) => false,
    }
}

/// Only the providers whose agents can be kept to another computer's folder.
fn providers(frame: &mut Value) {
    if let Some(entries) = frame["message"]["payload"]["entries"].as_array_mut() {
        entries.retain(|entry| entry["family"] == borrow::FAMILY && entry["enabled"] != false);
        for entry in entries {
            let quota = entry["provider"]
                .as_str()
                .and_then(crate::account::cached_quota)
                .map(|quota| quota["windows"].clone())
                .filter(Value::is_array);
            if let Some(entry) = entry.as_object_mut() {
                entry.remove("orchestrationNote");
                if let Some(windows) = quota {
                    entry.insert("quota".into(), json!({"windows": windows}));
                }
            }
        }
    }
}

pub enum EventDelivery {
    Ready(tokio_tungstenite::tungstenite::Utf8Bytes),
    Mutate(Value),
}

pub fn event(
    shared: &Shared,
    who: &Connection,
    frame: &crate::host::EventFrame,
) -> Option<EventDelivery> {
    if let Some(lent) = who.lent() {
        if frame.kind == "providers_snapshot_update" {
            let mut value: Value = serde_json::from_str(frame.text.as_str()).ok()?;
            providers(&mut value);
            return Some(EventDelivery::Mutate(value));
        }
        if !EVENTS.contains(&frame.kind.as_str()) {
            return None;
        }
        let place = frame.lent_place.as_deref()?;
        let host = shared.borrow();
        return (borrow::owner(&host.home, place).as_deref() == Some(lent))
            .then(|| EventDelivery::Ready(frame.text.clone()));
    }
    frame
        .lent_place
        .is_none()
        .then(|| EventDelivery::Ready(frame.text.clone()))
}

/// Takes out of an answer that lists records those this connection does not see.
pub fn answer(shared: &Shared, who: &Connection, frame: &mut Value) {
    let lists: &[&str] = match frame["message"]["type"].as_str().unwrap_or_default() {
        "get_providers_snapshot_response" if who.lent().is_some() => return providers(frame),
        "project.list.response" => &["projects"],
        "fetch_workspaces_response" | "fetch_agents_response" => &["entries"],
        "fetch_agent_history_response" => &["entries", "workspaces"],
        "agent.artifacts.response" => &["artifacts"],
        _ => return,
    };
    let host = shared.borrow();
    for list in lists {
        if let Some(records) = frame["message"]["payload"][*list].as_array_mut() {
            records.retain(|record| seen(&host.home, &host.state, who, record));
        }
    }
}

/// `request`'s fields of these names, and none else.
fn pick(request: &Value, keys: &[&str]) -> Value {
    let mut out = json!({"type": request["type"], "requestId": request["requestId"]});
    for key in keys {
        if !request[*key].is_null() {
            out[*key] = request[*key].clone();
        }
    }
    out
}

fn pictures(input: &Value) -> Value {
    input["images"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|image| json!({"data": image["data"], "mimeType": image["mimeType"], "name": image["name"]}))
        .collect()
}

/// A new conversation as such a computer may have it: a provider of
/// [`borrow::FAMILY`], its model, reasoning and mode, and the first message.
fn agent(home: &Path, input: &Value) -> Result<Value, String> {
    let provider = input["config"]["provider"].as_str().unwrap_or_default();
    let config = crate::config::read(home).map_err(|error| error.to_string())?;
    if provider::family(provider, &config["providers"][provider]) != Some(borrow::FAMILY) {
        return Err("Only Claude Code can work on another computer's folder".into());
    }
    if input["attachments"]
        .as_array()
        .is_some_and(|files| !files.is_empty())
    {
        return Err("Files cannot be attached for another computer's agent".into());
    }
    Ok(json!({
        "config": {"provider": provider, "model": input["config"]["model"],
            "modeId": input["config"]["modeId"],
            "thinkingOptionId": input["config"]["thinkingOptionId"]},
        "initialPrompt": input["initialPrompt"], "clientMessageId": input["clientMessageId"],
        "images": pictures(input), "labels": {},
    }))
}

/// `request` as a computer paired only for the agents may ask it: on its own
/// conversations, and with nothing in it that is not for it.
pub fn admit(shared: &Shared, who: &Connection, request: &Value) -> Result<Value, String> {
    const NO: &str = "This computer is paired only for using the agents here";
    let Some(lent) = who.lent() else {
        return Ok(request.clone());
    };
    let host = shared.borrow();
    let own = |key: &str, records: &std::collections::BTreeMap<String, Value>| {
        request[key]
            .as_str()
            .and_then(|id| records.get(id))
            .filter(|record| seen(&host.home, &host.state, who, record))
            .map(|_| ())
            .ok_or_else(|| "Unknown conversation".to_owned())
    };
    let kind = request["type"].as_str().unwrap_or_default();
    match kind {
        "borrow/open" => Ok(pick(request, &["name"])),
        "borrow/serve" => Ok(pick(request, &["ids"])),
        "borrow/result" => Ok(pick(request, &["callId", "text", "error"])),
        "session.events.set_subscription.request"
        | "project.list.request"
        | "fetch_workspaces_request"
        | "fetch_agents_request"
        | "get_providers_snapshot_request" => Ok(pick(request, &[])),
        "agent.timeline.set_subscription.request" => {
            let mut asked = pick(request, &[]);
            asked["agentIds"] = request["agentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|id| seen(&host.home, &host.state, who, &json!({"agentId": id})))
                .cloned()
                .collect();
            Ok(asked)
        }
        "workspace.create.request" => {
            let path = request["source"]["path"].as_str().unwrap_or_default();
            if request["source"]["kind"] != "directory"
                || borrow::of_cwd(&host.home, path)
                    .and_then(|place| borrow::owner(&host.home, &place))
                    .as_deref()
                    != Some(lent)
            {
                return Err(NO.into());
            }
            let mut asked = pick(request, &[]);
            asked["source"] = json!({"kind": "directory", "path": path});
            asked["agent"] = agent(&host.home, &request["agent"])?;
            // Said again, it is the same conversation: its own, not another's of that key.
            if let Some(key) = request["idempotencyKey"].as_str() {
                asked["idempotencyKey"] = json!(format!("{lent}:{key}"));
            }
            Ok(asked)
        }
        "create_agent_request" => {
            own("workspaceId", &host.state.workspaces)?;
            let mut asked = pick(request, &["workspaceId"]);
            asked["agent"] = agent(&host.home, request.get("agent").unwrap_or(request))?;
            Ok(asked)
        }
        "send_agent_message_request" => {
            own("agentId", &host.state.agents)?;
            if request["attachments"]
                .as_array()
                .is_some_and(|files| !files.is_empty())
            {
                return Err("Files cannot be attached for another computer's agent".into());
            }
            let mut asked = pick(
                request,
                &["agentId", "text", "messageId", "activeTurnBehavior"],
            );
            asked["images"] = pictures(request);
            Ok(asked)
        }
        "update_agent_request" => {
            own("agentId", &host.state.agents)?;
            let mut asked = pick(request, &["agentId", "name"]);
            if let Some(labels) = request["labels"].as_object() {
                asked["labels"] = labels
                    .iter()
                    .filter(|(key, _)| LABELS.contains(&key.as_str()))
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect::<serde_json::Map<_, _>>()
                    .into();
            }
            Ok(asked)
        }
        "fetch_agent_request"
        | "fetch_agent_timeline_request"
        | "agent.turn_subagents.get.request"
        | "agent.pictures.request"
        | "agent.tool_call.get.request"
        | "clear_agent_attention"
        | "cancel_agent_request"
        | "agent.continue.cancel.request"
        | "retry_agent_request"
        | "agent_permission_response"
        | "agent_permission_snooze"
        | "set_agent_model_request"
        | "set_agent_mode_request"
        | "set_agent_thinking_request"
        | "archive_agent_request" => {
            own("agentId", &host.state.agents)?;
            Ok(pick(
                request,
                &[
                    "agentId",
                    "messageId",
                    "cursor",
                    "direction",
                    "limit",
                    "brief",
                    "callId",
                    "response",
                    "modelId",
                    "modeId",
                    "thinkingOptionId",
                ],
            ))
        }
        "workspace.clear_attention.request"
        | "archive_workspace_request"
        | "workspace.archive.undo.request"
        | "workspace.title.set.request"
        | "workspace.pin.set.request"
        | "workspace.mark_unread.request" => {
            own("workspaceId", &host.state.workspaces)?;
            Ok(pick(request, &["workspaceId", "title", "pinned"]))
        }
        _ => Err(NO.into()),
    }
}
