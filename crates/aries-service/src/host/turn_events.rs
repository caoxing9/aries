use super::{
    Host, Shared, now,
    recovery::schedule_recovery,
    sessions::clear_prediction,
    storage::{cut_timeline_with, save_timeline_with},
};
use crate::provider::{self, Command, Event, Outcome};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

impl Host {
    pub(super) fn heard(&mut self, agent: &str, event: Event) {
        let Some(record) = self.state.agents.get_mut(agent) else {
            return;
        };
        match event {
            Event::Activity => {
                self.touch_timeout_base(agent);
                return;
            }
            Event::Item(item) => {
                let made_progress = item["type"] == "tool_call"
                    || (item["type"] == "assistant_message"
                        && !item["text"].as_str().unwrap_or_default().trim().is_empty());
                let live_activity = is_live_activity_item(&item);
                if made_progress && let Some(active) = self.sessions.active_turns.get_mut(agent) {
                    active.progressed = true;
                    if !active.recovering && active.recovery_attempts > 0 {
                        active.recovery_attempts = 0;
                        active.recovery_started = None;
                    }
                }
                if live_activity {
                    self.touch_timeout_base(agent);
                }
                if item["type"] == "compaction" && item["status"] == "completed" {
                    self.sessions.compacted_agents.insert(agent.to_owned());
                }
                if let Err(error) = self.append(agent, item) {
                    eprintln!("Saving a timeline item: {error}");
                }
                return;
            }
            Event::PolicyDenied {
                tool,
                reason,
                message,
            } => {
                self.append(
                    agent,
                    json!({
                        "type": "policy_denied",
                        "tool": tool,
                        "reason": reason,
                        "message": message,
                        "status": "failed",
                    }),
                )
                .ok();
                return;
            }
            Event::Idle(outcome) => {
                self.finished(agent, &outcome);
                return;
            }
            Event::Background(tasks) => {
                let items: Vec<Value> = tasks
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|task| {
                        let mut item = task.clone();
                        let can_stop = task["canStop"].as_bool().unwrap_or(true);
                        item["canStop"] = json!(can_stop);
                        if can_stop {
                            if item["stopToken"].is_null() {
                                item["stopToken"] = task["id"].clone();
                            }
                        } else if let Some(obj) = item.as_object_mut() {
                            obj.remove("stopToken");
                        }
                        item
                    })
                    .collect();
                self.sessions
                    .background
                    .insert(agent.to_owned(), json!(items));
                self.publish(
                    "agent.background_work.update",
                    json!({"agentId":agent,"items":items}),
                );
                return;
            }
            Event::Rewound(done) => {
                let Some((request, message, conversation)) = self.sessions.rewinds.remove(agent)
                else {
                    return;
                };
                let done = done.and_then(|()| {
                    if conversation {
                        self.timeline(agent)?;
                        let changed = {
                            let timeline = self.storage.timelines.get_mut(agent).unwrap();
                            cut_timeline_with(
                                &self.storage.io_lock,
                                &self.storage.timeline_io_gen,
                                timeline,
                                &message,
                            )
                            .map_err(|error| error.to_string())?
                        };
                        if changed {
                            self.storage.dirty_timelines.remove(agent);
                        }
                        self.artifacts.entries.remove(agent);
                        if let Some(record) = self.state.agents.get_mut(agent) {
                            clear_context_usage(record);
                            clear_prediction(record, self.sessions.live.get(agent));
                            let _ = crate::habits::clear_for_agent(&self.home, agent, record);
                            record["cuts"] = json!(record["cuts"].as_u64().unwrap_or(0) + 1);
                        }
                        self.persist().map_err(|error| error.to_string())?;
                    }
                    Ok(())
                });
                self.publish(
                    "agent.rewind.response",
                    json!({"requestId":request,"agentId":agent,"error":done.as_ref().err()}),
                );
                if done.is_ok() {
                    self.publish("agent.timeline.replacement", json!({"agentId":agent}));
                    self.update_agent(agent);
                }
                return;
            }
            Event::ProviderModels => {
                if let Ok(config) = crate::config::read(&self.home) {
                    self.publish("providers_snapshot_update", provider::snapshot(&config));
                }
                return;
            }
            Event::Commands(list) => {
                let place = |key: &str| record[key].as_str().unwrap_or_default().to_owned();
                self.sessions
                    .commands
                    .insert((place("provider"), place("cwd")), (Instant::now(), list));
                return;
            }
            Event::SessionCommands(list) => {
                if let Some(live) = self.sessions.live.get_mut(agent) {
                    live.session_commands = list;
                }
                return;
            }
            Event::Sub { id, item } => {
                if is_live_activity_item(&item) {
                    self.touch_timeout_base(agent);
                }
                let bg = self.storage.io_background_active.get();
                let item_kind = item["type"].as_str().unwrap_or_default().to_owned();
                let key = format!("{agent}/{id}");
                let pushed = self.subtimeline(agent, &id).map(|timeline| {
                    timeline.push(&item);
                });
                let kept = pushed.and_then(|()| {
                    if matches!(item_kind.as_str(), "assistant_message" | "reasoning") {
                        return Ok(());
                    }
                    if bg && item_kind == "tool_call" {
                        self.storage.dirty_timelines.insert(key.clone());
                        self.storage.io_notify.notify_one();
                        return Ok(());
                    }
                    let timeline = self.storage.timelines.get_mut(&key).unwrap();
                    let saved = save_timeline_with(
                        &self.storage.io_lock,
                        &self.storage.timeline_io_gen,
                        timeline,
                    )
                    .map_err(|error| error.to_string());
                    if saved.is_ok() {
                        self.storage.dirty_timelines.remove(&key);
                    } else if bg {
                        self.storage.dirty_timelines.insert(key.clone());
                        self.storage.io_notify.notify_one();
                    }
                    saved
                });
                if let Err(error) = kept {
                    eprintln!("Saving a sub-agent's item: {error}");
                }
                return;
            }
            Event::Subagent(known) => {
                self.touch_timeout_base(agent);
                self.subagent(agent, &known);
                if let Err(error) = self.persist_coalesced() {
                    eprintln!("Saving a sub-agent: {error}");
                }
                return;
            }
            Event::Suggestion(text) => {
                if record["status"] != "idle"
                    || record["pendingPermissions"]
                        .as_array()
                        .is_some_and(|p| !p.is_empty())
                {
                    return;
                }
                record["promptSuggestion"] = json!(text);
                crate::habits::dedupe_against_prediction(record);
                return self.update_agent(agent);
            }
            Event::Busy => {
                clear_prediction(record, self.sessions.live.get(agent));
                let _ = crate::habits::clear_for_agent(&self.home, agent, record);
                if record["status"] == "running" {
                    self.touch_timeout_base(agent);
                    return;
                }
                let started_at = now();
                record["status"] = json!("running");
                crate::orchestration::execution::begin_turn(record);
                record["turnStartedAt"] = started_at.clone();
                record["timeoutBaseAt"] = started_at;
                record["readTo"] = Value::Null;
                record["requiresAttention"] = json!(false);
                if let Some(active) = self.sessions.active_turns.get_mut(agent) {
                    let now_instant = Instant::now();
                    active.last_activity = now_instant;
                    active.last_timeout_bump = Some(now_instant);
                }
                self.sessions.stopping.remove(agent);
                self.publish(
                    "agent_stream",
                    json!({"agentId":agent,"event":{"type":"turn_started"}}),
                );
            }
            Event::Session(session) if session.is_empty() => {
                clear_context_usage(record);
                record["persistence"] = Value::Null;
                record["readTo"] = Value::Null;
            }
            Event::Session(session) => {
                if record.pointer("/persistence/sessionId") != Some(&json!(session)) {
                    clear_context_usage(record);
                    record["readTo"] = Value::Null;
                }
                record["persistence"] = json!({"sessionId":session});
                if let Some(obj) = record.as_object_mut() {
                    obj.remove("forkFrom");
                    obj.remove("forkFallbackContext");
                }
            }
            Event::ContextMode(mode) => {
                if record["lineage"].is_object() {
                    record["lineage"]["contextMode"] = json!(mode);
                }
                if let Some(obj) = record.as_object_mut() {
                    obj.remove("forkFrom");
                    obj.remove("forkFallbackContext");
                }
            }
            Event::Mode(mode) => {
                if record["currentModeId"].as_str() == Some(mode.as_str()) {
                    return;
                }
                record["currentModeId"] = json!(mode);
            }
            Event::Model(_) | Event::Thinking(_) if self.sessions.behind.contains(agent) => return,
            Event::Model(model) => {
                if record["model"].as_str() == Some(model.as_str()) {
                    return;
                }
                record["model"] = json!(model);
            }
            Event::Thinking(thinking) => {
                if record["thinkingOptionId"].as_str() == Some(thinking.as_str()) {
                    return;
                }
                record["thinkingOptionId"] = json!(thinking);
            }
            Event::Peer(told) => {
                let Some(host) = record["agentHost"].as_object_mut() else {
                    return;
                };
                for (key, value) in told.as_object().into_iter().flatten() {
                    host.insert(key.clone(), value.clone());
                }
            }
            Event::Title(title) => {
                let segment = record["segments"].as_array().map_or(0, Vec::len) as u64;
                if record["titleCustom"] == true
                    || record["titleSegment"]
                        .as_u64()
                        .is_some_and(|named| named < segment)
                    || record["title"].as_str() == Some(title.as_str())
                {
                    return;
                }
                record["title"] = json!(title);
                record["titleSegment"] = json!(segment);
            }
            Event::Usage(usage) => {
                let mut changed = false;
                for (key, value) in usage
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, value)| !value.is_null())
                {
                    if record["lastUsage"][key] != *value {
                        record["lastUsage"][key] = value.clone();
                        changed = true;
                    }
                }
                if changed {
                    self.update_agent_usage(agent);
                }
                return;
            }
            Event::Asked(mut request) => {
                if request["detail"].is_object() {
                    let detail = request["detail"].take();
                    request["detail"] = crate::provider::diff::normalize_tool_detail(detail);
                }
                let _ = crate::habits::clear_for_agent(&self.home, agent, record);
                match record["pendingPermissions"].as_array_mut() {
                    Some(asked) => asked.push(request.clone()),
                    None => record["pendingPermissions"] = json!([request]),
                }
                record["requiresAttention"] = json!(true);
                record["attentionReason"] = json!("permission");
                self.publish(
                    "agent_stream",
                    json!({"agentId":agent,"event":{"type":"permission_requested","request":request}}),
                );
                let (kind, words) = crate::push::asked_words(&request);
                let quiet = self
                    .state
                    .agents
                    .get(agent)
                    .is_none_or(|record| crate::push::quiet(record, kind));
                let id = request["id"].as_str().map(str::to_owned);
                if !quiet
                    && let Some(note) = crate::push::note_of(&self.state, agent, kind, words, id)
                {
                    self.push.note(note);
                }
            }
            Event::Settled(permission) => {
                let Some(asked) = record["pendingPermissions"].as_array_mut() else {
                    return;
                };
                asked.retain(|request| request["id"] != permission.as_str());
                let empty = asked.is_empty();
                if empty && record["attentionReason"] == "permission" {
                    record["requiresAttention"] = json!(false);
                }
                if empty && matches!(record["status"].as_str(), Some("running" | "initializing")) {
                    record["timeoutBaseAt"] = now();
                    if let Some(active) = self.sessions.active_turns.get_mut(agent) {
                        let now_instant = Instant::now();
                        active.last_activity = now_instant;
                        active.last_timeout_bump = Some(now_instant);
                    }
                }
                self.publish(
                    "agent_stream",
                    json!({"agentId":agent,"event":{"type":"permission_resolved","requestId":permission}}),
                );
            }
        }
        if let Err(error) = self.persist_coalesced() {
            eprintln!("Saving an agent: {error}");
        }
        self.update_agent(agent);
    }
}

fn clear_context_usage(record: &mut Value) {
    if let Some(usage) = record["lastUsage"].as_object_mut() {
        usage.remove("contextWindowUsedTokens");
        usage.remove("contextWindowMaxTokens");
    }
}

fn is_live_activity_item(item: &Value) -> bool {
    item["type"] == "tool_call"
        || item["type"] == "todo"
        || item["type"] == "compaction"
        || (matches!(
            item["type"].as_str(),
            Some("assistant_message" | "reasoning")
        ) && !item["text"].as_str().unwrap_or_default().trim().is_empty())
}

pub(super) fn handle_event(shared: &Shared, agent: &str, generation: u64, event: Event) {
    if shared
        .borrow()
        .sessions
        .live
        .get(agent)
        .is_none_or(|live| live.generation != generation)
    {
        return;
    }
    match event {
        Event::Asked(request) => {
            let auto = {
                let host = shared.borrow();
                crate::orchestration::auto_answer_permission(&host, agent, &request).and_then(
                    |response| {
                        host.sessions
                            .live
                            .get(agent)
                            .filter(|live| live.generation == generation)
                            .map(|live| (live.commands.clone(), response))
                    },
                )
            };
            if let Some((commands, response)) = auto {
                if response["behavior"] == "deny" {
                    shared.borrow_mut().heard(
                        agent,
                        Event::PolicyDenied {
                            tool: request["name"].as_str().unwrap_or("unknown").to_owned(),
                            reason: "policy_denied".to_owned(),
                            message: response["message"]
                                .as_str()
                                .unwrap_or("The execution policy denied this tool request")
                                .to_owned(),
                        },
                    );
                }
                let id = request["id"].as_str().unwrap_or_default().to_owned();
                if commands.send(Command::Answer { id, response }).is_ok() {
                    return;
                }
            }
            let due = request["autoResolveAt"].as_i64();
            let id = request["id"].as_str().unwrap_or_default().to_owned();
            shared.borrow_mut().heard(agent, Event::Asked(request));
            crate::orchestration::on_permission_asked(shared, agent);
            if let Some(due) = due {
                let_go_unanswered(shared, agent, generation, id, due);
            }
        }
        Event::Idle(outcome) => {
            if schedule_recovery(shared, agent, &outcome) {
                return;
            }
            let reply = shared.borrow_mut().finished(agent, &outcome);
            if let Some(reply) = reply {
                crate::orchestration::on_finished(shared, agent, &outcome, reply.as_deref());
                if matches!(outcome, Outcome::Completed) {
                    crate::habits::on_turn_idle(shared, agent);
                }
            }
        }
        Event::Settled(permission) => {
            shared.borrow_mut().heard(agent, Event::Settled(permission));
            crate::orchestration::on_permission_settled(shared, agent);
        }
        other => {
            shared.borrow_mut().heard(agent, other);
        }
    }
}

fn let_go_unanswered(shared: &Shared, agent: &str, generation: u64, id: String, due: i64) {
    let shared = shared.clone();
    let agent = agent.to_owned();
    tokio::task::spawn_local(async move {
        let wait = due - chrono::Utc::now().timestamp_millis();
        tokio::time::sleep(Duration::from_millis(wait.max(0) as u64)).await;
        let host = shared.borrow();
        let still = host.state.agents.get(&agent).is_some_and(|record| {
            record["pendingPermissions"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|asked| asked["id"] == id.as_str() && asked["autoResolveAt"].is_i64())
        });
        let Some(live) = host
            .sessions
            .live
            .get(&agent)
            .filter(|live| still && live.generation == generation)
        else {
            return;
        };
        let response =
            json!({"behavior":"deny","message":provider::UNANSWERED,"autoResolved":true});
        let _ = live.commands.send(Command::Answer { id, response });
    });
}
