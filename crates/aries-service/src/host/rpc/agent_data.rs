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
        "agent.tool_call.get.request" | "agent.fork_context.request" => history_job(host, request)
            .and_then(|job| job())
            .map(Reply::Payload),
        "agent.rewind.request" => rewind(shared, host, request),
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
    let (mut page, leading_turn, refreshed_prefix) = {
        let timeline = host.timeline(agent)?;
        let page = timeline
            .try_page(&epoch, request)
            .map_err(|e| e.to_string())?;
        let first_start = page["entries"]
            .as_array()
            .and_then(|entries| entries.first())
            .and_then(|entry| entry["seqStart"].as_u64());
        let leading_turn = first_start.and_then(|start| timeline.leading_turn(&epoch, start));
        let cursor = &request["leadingTurnCursor"];
        let refreshed_prefix = if request["direction"] == "after"
            && page["reset"] == false
            && cursor["epoch"] == epoch
        {
            cursor["seq"]
                .as_u64()
                .and_then(|seq| timeline.leading_turn(&epoch, seq))
                .and_then(|turn| turn.prefix())
        } else {
            None
        };
        (page, leading_turn, refreshed_prefix)
    };
    if let Some(prefix) = refreshed_prefix {
        page["refreshedTurnPrefix"] = prefix;
    }
    if let Some(turn) = leading_turn {
        if (page["reset"] == true || request["direction"] == "before")
            && let Some(prefix) = turn.prefix()
        {
            page["leadingTurnPrefix"] = prefix;
        }
        page["leadingTurnKey"] = json!(turn.key);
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

type HistoryJob = Box<dyn FnOnce() -> Result<Value, String> + Send>;

pub(super) async fn read_history(shared: &Shared, request: &Value) -> Result<Value, String> {
    super::super::timeline_load::warm(shared, text(request, "agentId")?, false).await?;
    let job = history_job(&mut shared.borrow_mut(), request)?;
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|e| e.to_string())?
}

fn history_job(host: &mut Host, request: &Value) -> Result<HistoryJob, String> {
    let agent = text(request, "agentId")?.to_owned();
    if request["type"] == "agent.fork_context.request" {
        let title = host.state.agents.get(&agent).ok_or("Unknown agent")?["title"]
            .as_str()
            .unwrap_or("conversation")
            .to_owned();
        let uploads = host.home.join("uploads");
        let snapshot = host
            .timeline(&agent)?
            .snapshot()
            .map_err(|e| e.to_string())?;
        let subagents =
            crate::orchestration::active_workers_compaction_summary(&host.state, &agent);
        return Ok(Box::new(move || {
            fork_context(&agent, &title, &uploads, snapshot, subagents)
        }));
    }
    let call = text(request, "callId")?.to_owned();
    let snapshot = host
        .timeline(&agent)?
        .snapshot_call(&call)
        .map_err(|e| e.to_string())?
        .ok_or("That call is not in this conversation")?;
    Ok(Box::new(move || {
        let mut item = snapshot
            .items()
            .next()
            .ok_or("Missing tool call")?
            .map_err(|e| e.to_string())?;
        if item["callId"] != call {
            return Err("Timeline tool changed on disk".to_owned());
        }
        crate::timeline::normalize_item(&mut item);
        let mut result = json!({"agentId":agent});
        result["item"] = item;
        Ok(result)
    }))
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

fn fork_context(
    agent_id: &str,
    title: &str,
    uploads: &std::path::Path,
    snapshot: crate::timeline::Snapshot,
    subagents: Option<String>,
) -> Result<Value, String> {
    use std::io::Write;
    std::fs::create_dir_all(uploads).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(uploads).map_err(|e| e.to_string())?;
    let mut words = std::io::BufWriter::new(file.as_file_mut());
    writeln!(words, "# {title}\n\nAn earlier conversation, for context.")
        .map_err(|e| e.to_string())?;
    let mut count = 0;
    snapshot
        .items()
        .try_for_each(|item| -> std::io::Result<()> {
            let item = item?;
            let said = item["text"].as_str().unwrap_or_default().trim();
            match item["type"].as_str() {
                Some("user_message") if !said.is_empty() => write!(words, "\n## User\n\n{said}\n")?,
                Some("assistant_message") if !said.is_empty() => {
                    write!(words, "\n## Assistant\n\n{said}\n")?
                }
                Some("tool_call") => {
                    let what = ["command", "filePath", "query", "url", "description"]
                        .iter()
                        .find_map(|key| item["detail"][*key].as_str())
                        .unwrap_or_default();
                    write!(
                        words,
                        "\n- {} {what}\n",
                        item["name"].as_str().unwrap_or("tool")
                    )?;
                }
                _ => return Ok(()),
            }
            count += 1;
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    if let Some(subagents) = subagents {
        writeln!(words, "\n{subagents}").map_err(|e| e.to_string())?;
    }
    words.flush().map_err(|e| e.to_string())?;
    drop(words);
    let name = format!("{}.md", id());
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    let size = file.as_file().metadata().map_err(|e| e.to_string())?.len();
    file.persist(uploads.join(&name))
        .map_err(|e| e.to_string())?;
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
            "size": size,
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
        let page = host
            .subtimeline(parent, started)?
            .try_page(started, request)
            .map_err(|e| e.to_string())?;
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
