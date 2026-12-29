use super::super::{
    Host, Shared, envelope,
    projection::{enrich_agent, enrich_batch},
    sessions::session,
    subagents::resolve_subagent_parent,
    text,
};
use super::Reply;
use crate::{provider::Command, state::id};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) fn handle(
    shared: &Shared,
    host: &mut Host,
    kind: &str,
    request: &Value,
) -> Option<Result<Reply, String>> {
    Some(match kind {
        "fetch_agents_request" => Ok(Reply::Payload(fetch_agents(host))),
        "fetch_agent_request" => fetch_agent(host, request).map(Reply::Payload),
        "agent.artifacts.request" if request["scope"] == "all" => Ok(Reply::Payload(json!({
            "scope": "all",
            "artifacts": host.artifacts_all(),
        }))),
        "agent.artifacts.request" => fetch_artifacts(host, request).map(Reply::Payload),
        "fetch_agent_timeline_request" => fetch_timeline(host, request).map(Reply::Payload),
        "agent.turn_subagents.get.request" => get_turn_subagents(host, request).map(Reply::Payload),
        "agent.tool_call.get.request" => get_tool_call(host, request).map(Reply::Payload),
        "agent.pictures.request" => fetch_pictures(host, request).map(Reply::Payload),
        "pictures.storage.request" => Ok(Reply::Payload(pictures_storage(host))),
        "pictures.clear.request" => pictures_clear(host).map(Reply::Payload),
        "agent.pictures.find_legacy.request" => {
            Ok(Reply::Payload(find_legacy_pictures(host, request)))
        }
        "agent.rewind.request" => rewind(shared, host, request),
        "agent.fork_context.request" => fork_context(host, request).map(Reply::Payload),
        "agent.background_work.list.request" => {
            list_background_work(host, request).map(Reply::Payload)
        }
        "agent.background_work.stop.request" => {
            stop_background_work(host, request).map(Reply::Payload)
        }
        "agent.provider_subagents.list.request" => {
            list_provider_subagents(host, request).map(Reply::Payload)
        }
        "agent.provider_subagents.delete.request" => {
            delete_provider_subagents(host, request).map(Reply::Payload)
        }
        "agent.provider_subagents.timeline.get.request" => {
            provider_subagent_timeline(host, request).map(Reply::Payload)
        }
        "fetch_agent_history_request" => Ok(Reply::Payload(fetch_history(host, request))),
        _ => return None,
    })
}

fn fetch_agents(host: &Host) -> Value {
    let entries = enrich_batch(
        &host.home,
        &host.state,
        host.state
            .agents
            .values()
            .filter(|agent| agent["archivedAt"].is_null()),
    );
    json!({"entries": entries})
}

fn fetch_agent(host: &Host, request: &Value) -> Result<Value, String> {
    let agent = host
        .state
        .agents
        .get(text(request, "agentId")?)
        .ok_or("Unknown agent")?;
    Ok(json!({"agent": enrich_agent(&host.home, &host.state, agent)}))
}

fn fetch_artifacts(host: &mut Host, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?;
    let artifacts = host.artifacts(agent, request["scope"] == "project")?;
    Ok(json!({"agentId": agent, "scope": request["scope"], "artifacts": artifacts}))
}

fn fetch_timeline(host: &mut Host, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?;
    let epoch = host.epoch(agent);
    let (mut page, leading_turn_key) = {
        let timeline = host.timeline(agent)?;
        let page = timeline.page(&epoch, request);
        let first_start = page["entries"]
            .as_array()
            .and_then(|entries| entries.first())
            .and_then(|entry| entry["seqStart"].as_u64());
        let leading_turn_key =
            first_start.and_then(|start| timeline.leading_turn_key(&epoch, start));
        (page, leading_turn_key)
    };
    if let Some(key) = leading_turn_key {
        page["leadingTurnKey"] = json!(key);
    }
    if host.has_turn_subagents_signal(agent) {
        let snapshot = host.turn_subagents_snapshot(agent)?;
        let covers_all = page["hasOlder"] == false && page["hasNewer"] == false;
        let filtered = match page["entries"]
            .as_array()
            .filter(|rows| !rows.is_empty() && !covers_all)
        {
            Some(rows) => {
                let min_seq = rows[0]["seqStart"].as_u64().unwrap_or(0);
                let max_seq = rows
                    .iter()
                    .filter_map(|entry| entry["seqEnd"].as_u64())
                    .max()
                    .unwrap_or(min_seq);
                crate::orchestration::filter_snapshot_for_seq_range(&snapshot, min_seq, max_seq)
            }
            None => snapshot,
        };
        page["turnSubagents"] =
            serde_json::to_value(&filtered).map_err(|error| error.to_string())?;
    }
    page["agent"] = enrich_agent(&host.home, &host.state, &host.state.agents[agent]);
    Ok(page)
}

fn get_turn_subagents(host: &mut Host, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?;
    let snapshot = host.turn_subagents_snapshot(agent)?;
    Ok(json!({
        "turnSubagents": serde_json::to_value(&snapshot).map_err(|error| error.to_string())?,
    }))
}

fn get_tool_call(host: &mut Host, request: &Value) -> Result<Value, String> {
    let (agent, call) = (text(request, "agentId")?, text(request, "callId")?);
    let item = host
        .timeline(agent)?
        .call(call)
        .map(crate::orchestration::brief::enrich_item)
        .ok_or("That call is not in this conversation")?;
    Ok(json!({"agentId": agent, "item": item}))
}

fn fetch_pictures(host: &Host, request: &Value) -> Result<Value, String> {
    let agent = text(request, "agentId")?;
    let message = request["messageId"].as_str().unwrap_or_default();
    let body_text = request["text"].as_str().unwrap_or_default();
    if message.is_empty() && body_text.trim().is_empty() {
        return Ok(json!({"agentId": agent, "messageId": message, "pictures": []}));
    }
    let mut pictures = if !message.is_empty() {
        crate::pictures::kept(&host.home, agent, message)
    } else {
        Vec::new()
    };
    if pictures.is_empty() {
        pictures = host.provider_pictures(agent, message, body_text);
    }
    let is_lent_agent = host
        .state
        .agents
        .get(agent)
        .is_some_and(crate::borrow::is_lent);
    if pictures.is_empty() && !is_lent_agent {
        pictures = crate::pictures::legacy_kept(&host.home, message, body_text);
    }
    Ok(json!({"agentId": agent, "messageId": message, "pictures": pictures}))
}

fn pictures_storage(host: &Host) -> Value {
    let (count, bytes) = crate::pictures::storage(&host.home);
    json!({"count": count, "bytes": bytes})
}

fn pictures_clear(host: &Host) -> Result<Value, String> {
    crate::pictures::clear(&host.home).map_err(|error| error.to_string())?;
    Ok(json!({"ok": true}))
}

fn find_legacy_pictures(host: &Host, request: &Value) -> Value {
    let cwd = request["cwd"].as_str().unwrap_or_default().trim();
    let message = request["messageId"].as_str().unwrap_or_default();
    let body_text = request["text"].as_str().unwrap_or_default();
    if message.is_empty() && body_text.trim().is_empty() {
        return json!({"pictures": []});
    }
    let mut agents: Vec<(&str, &str, Option<&str>)> = host
        .state
        .agents
        .iter()
        .filter(|(_, record)| !crate::borrow::is_lent(record))
        .map(|(id, record)| {
            let updated = record["updatedAt"].as_str().unwrap_or_default();
            let agent_cwd = record["cwd"].as_str().or_else(|| {
                record["workspaceId"]
                    .as_str()
                    .and_then(|ws| host.state.workspaces.get(ws))
                    .and_then(|ws| ws["workspaceDirectory"].as_str())
            });
            (id.as_str(), updated, agent_cwd)
        })
        .collect();
    agents.sort_by(|left, right| right.1.cmp(left.1).then_with(|| left.0.cmp(right.0)));
    let preferred: Vec<String> = if cwd.is_empty() {
        Vec::new()
    } else {
        agents
            .iter()
            .filter(|(_, _, agent_cwd)| *agent_cwd == Some(cwd))
            .map(|(id, ..)| (*id).to_owned())
            .collect()
    };
    let all: Vec<String> = agents.iter().map(|(id, ..)| (*id).to_owned()).collect();
    let mut found = crate::pictures::find_across_agents(&host.home, &preferred, &all, message);
    if found.is_empty() {
        found = crate::pictures::legacy_kept(&host.home, message, body_text);
    }
    if found.is_empty() {
        let mut seen = std::collections::HashSet::new();
        for agent_id in preferred.iter().chain(all.iter()) {
            if !seen.insert(agent_id.as_str()) {
                continue;
            }
            let pics = host.provider_pictures(agent_id, message, body_text);
            if !pics.is_empty() {
                found = pics;
                break;
            }
        }
    }
    json!({"pictures": crate::pictures::to_data_urls(&found)})
}

fn rewind(shared: &Shared, host: &mut Host, request: &Value) -> Result<Reply, String> {
    let (agent_id, message) = (text(request, "agentId")?, text(request, "messageId")?);
    let mode = request["mode"].as_str().unwrap_or("conversation");
    let (files, conversation) = (mode != "conversation", mode != "files");
    if host
        .state
        .agents
        .get(agent_id)
        .is_some_and(|agent| agent["status"] == "running")
    {
        return Err("The agent is working: stop it first".into());
    }
    let turns = host.timeline(agent_id)?.turns_from(message);
    if turns == 0 {
        return Err("That message is not in this conversation".into());
    }
    if host
        .state
        .agents
        .get_mut(agent_id)
        .is_some_and(crate::limits::forget)
    {
        host.update_agent(agent_id);
    }
    let commands = session(shared, host, agent_id)?;
    host.sessions.rewinds.insert(
        agent_id.to_owned(),
        (
            request["requestId"].clone(),
            message.to_owned(),
            conversation,
        ),
    );
    let asked = commands.send(Command::Rewind {
        message: message.to_owned(),
        turns,
        files,
        conversation,
    });
    if asked.is_err() {
        host.sessions.rewinds.remove(agent_id);
        return Err("The agent's session ended".into());
    }
    Ok(Reply::Envelope(envelope(
        "agent.rewind.accepted",
        json!({"agentId": agent_id}),
    )))
}

fn fork_context(host: &mut Host, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?;
    let title = host.state.agents.get(agent_id).ok_or("Unknown agent")?["title"]
        .as_str()
        .unwrap_or("conversation")
        .to_owned();
    let mut words = format!("# {title}\n\nAn earlier conversation, for context.\n");
    let mut count = 0;
    for item in host.timeline(agent_id)?.items() {
        let said = item["text"].as_str().unwrap_or_default().trim();
        match item["type"].as_str() {
            Some("user_message") if !said.is_empty() => {
                words.push_str(&format!("\n## User\n\n{said}\n"))
            }
            Some("assistant_message") if !said.is_empty() => {
                words.push_str(&format!("\n## Assistant\n\n{said}\n"))
            }
            Some("tool_call") => {
                let what = ["command", "filePath", "query", "url", "description"]
                    .iter()
                    .find_map(|key| item["detail"][*key].as_str())
                    .unwrap_or_default();
                words.push_str(&format!(
                    "\n- {} {what}\n",
                    item["name"].as_str().unwrap_or("tool")
                ));
            }
            _ => continue,
        }
        count += 1;
    }
    if let Some(subagents) =
        crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
    {
        words.push('\n');
        words.push_str(&subagents);
        words.push('\n');
    }
    let uploads = host.home.join("uploads");
    std::fs::create_dir_all(&uploads).map_err(|error| error.to_string())?;
    let name = format!("{}.md", id());
    crate::state::write(&uploads, &name, words.as_bytes()).map_err(|error| error.to_string())?;
    let path = std::fs::canonicalize(uploads.join(&name)).map_err(|error| error.to_string())?;
    let file_name = format!(
        "{}.md",
        title.chars().take(40).collect::<String>().replace('/', "-")
    );
    Ok(json!({
        "agentId": agent_id,
        "itemCount": count,
        "error": null,
        "attachment": {
            "type": "file",
            "path": path,
            "fileName": file_name,
            "mimeType": "text/markdown",
            "size": words.len(),
        },
    }))
}

fn list_background_work(host: &Host, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?;
    Ok(json!({
        "agentId": agent_id,
        "items": host.sessions.background.get(agent_id).cloned().unwrap_or_else(|| json!([])),
    }))
}

fn stop_background_work(host: &Host, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?;
    let task = request["stopToken"]
        .as_str()
        .or(request["itemId"].as_str())
        .ok_or("Missing itemId")?;
    let told = host.sessions.live.get(agent_id).is_some_and(|session| {
        session
            .commands
            .send(Command::StopTask(task.to_owned()))
            .is_ok()
    });
    if !told {
        return Err("Nothing of this agent's is running".into());
    }
    Ok(json!({"agentId": agent_id}))
}

fn list_provider_subagents(host: &mut Host, request: &Value) -> Result<Value, String> {
    let parent = resolve_subagent_parent(&host.state, request)?;
    host.sync_antigravity_subagents_from_disk(&parent);
    Ok(json!({
        "parentAgentId": parent,
        "subagents": host.state.subagents.get(&parent).cloned().unwrap_or_default(),
    }))
}

fn delete_provider_subagents(host: &mut Host, request: &Value) -> Result<Value, String> {
    let parent = resolve_subagent_parent(&host.state, request)?;
    let all = request["all"].as_bool().unwrap_or(false);
    let force = request["force"].as_bool().unwrap_or(false);
    let mut ids: Vec<String> = Vec::new();
    if let Some(id) = request["subagentId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ids.push(id.to_owned());
    }
    if let Some(arr) = request["subagentIds"].as_array() {
        for id in arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_owned());
            }
        }
    }
    host.delete_provider_subagents(&parent, &ids, all, force)
}

fn provider_subagent_timeline(host: &mut Host, request: &Value) -> Result<Value, String> {
    let (parent, started) = (
        text(request, "parentAgentId")?,
        text(request, "subagentId")?,
    );
    if let Some(items) = host.provider_subagent(parent, started) {
        let limit = request["limit"].as_u64().unwrap_or(300).clamp(1, 1000) as usize;
        let from = items.len().saturating_sub(limit);
        let rows: Vec<Value> = items[from..]
            .iter()
            .map(|item| json!({"item": crate::orchestration::brief::enrich_item(item)}))
            .collect();
        Ok(json!({
            "parentAgentId": parent,
            "subagentId": started,
            "rows": rows,
            "hasOlder": from > 0,
        }))
    } else {
        let page = host.subtimeline(parent, started)?.page(started, request);
        Ok(json!({
            "parentAgentId": parent,
            "subagentId": started,
            "rows": page["entries"],
            "hasOlder": page["hasOlder"],
        }))
    }
}

fn fetch_history(host: &Host, request: &Value) -> Value {
    let query = request["search"]
        .as_str()
        .unwrap_or_default()
        .to_lowercase();
    let mut entries: Vec<_> = host
        .state
        .agents
        .values()
        .filter(|agent| {
            agent["title"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
                .contains(&query)
        })
        .collect();
    entries.sort_by(|left, right| right["updatedAt"].as_str().cmp(&left["updatedAt"].as_str()));
    let workspaces: Vec<_> = entries
        .iter()
        .filter_map(|agent| agent["workspaceId"].as_str())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|id| host.state.workspaces.get(id))
        .cloned()
        .collect();
    let enriched = enrich_batch(&host.home, &host.state, entries);
    json!({"entries": enriched, "workspaces": workspaces})
}
