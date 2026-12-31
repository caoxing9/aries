use super::{
    Host, Shared, now,
    recovery::LAST_ERROR,
    sessions::{clear_prediction, session},
    storage::save_timeline_with,
    text,
};
use crate::{
    provider::{self, Command, FailureKind, Outcome},
    state::id,
};
use serde_json::{Value, json};
use std::{
    path::Path,
    rc::Rc,
    time::{Duration, Instant},
};
use tokio::sync::Notify;

pub(super) const AUTOMATION_OUTPUT_LIMIT: usize = 4000;
pub(super) const SETTLES: Duration = Duration::from_secs(5);

pub(super) struct ActiveTurn {
    pub(super) message_id: String,
    pub(super) provider_prompt: String,
    pub(super) images: Vec<Value>,
    pub(super) progressed: bool,
    pub(super) recovery_attempts: u32,
    pub(super) recovery_started: Option<Instant>,
    pub(super) recovery_gen: u64,
    pub(super) recovering: bool,
    pub(super) wake: Option<Rc<Notify>>,
    pub(super) last_activity: Instant,
    pub(super) last_timeout_bump: Option<Instant>,
}

impl Host {
    pub(crate) fn finished(&mut self, agent: &str, outcome: &Outcome) -> Option<Option<String>> {
        if self.state.agents.get(agent).is_none_or(|record| {
            !matches!(record["status"].as_str(), Some("running" | "initializing"))
        }) {
            return None;
        }
        self.sessions.stopping.remove(agent);
        let progressed = self
            .sessions
            .active_turns
            .remove(agent)
            .is_some_and(|turn| turn.progressed);
        let (event, ended) = match outcome {
            Outcome::Completed => ("turn_completed", "completed"),
            Outcome::Canceled => ("turn_canceled", "canceled"),
            Outcome::Failed { .. } => ("turn_failed", "failed"),
        };
        let mut left = Vec::new();
        if let Ok(timeline) = self.timeline(agent)
            && ended != "completed"
        {
            left = timeline.unfinished(ended);
        }
        if let Some(message) = outcome.failure_message() {
            left.push(json!({"type":"error","message":message}));
        }
        let started: Vec<String> = self
            .state
            .subagents
            .get(agent)
            .into_iter()
            .flatten()
            .filter_map(|record| record["id"].as_str().map(str::to_owned))
            .collect();
        for id in started {
            let running = self.state.subagents[agent]
                .iter()
                .any(|record| record["id"] == id.as_str() && record["status"] == "running");
            if running && ended != "completed" {
                self.subagent(agent, &json!({"id":id,"status":ended}));
            }
            let sub_key = format!("{agent}/{id}");
            if let Some(timeline) = self.storage.timelines.get_mut(&sub_key) {
                match save_timeline_with(
                    &self.storage.io_lock,
                    &self.storage.timeline_io_gen,
                    timeline,
                ) {
                    Ok(()) => {
                        self.storage.dirty_timelines.remove(&sub_key);
                    }
                    Err(error) => {
                        eprintln!("Saving sub-agent timeline {sub_key}: {error}");
                        self.storage.dirty_timelines.insert(sub_key);
                        if self.storage.io_background_active.get() {
                            self.storage.io_notify.notify_one();
                        }
                    }
                }
            } else {
                self.storage.dirty_timelines.remove(&sub_key);
            }
        }
        for item in left {
            if let Err(error) = self.append(agent, item) {
                eprintln!("Saving the end of a turn: {error}");
            }
        }
        let reply = if self.timeline(agent).is_ok() {
            let timeline = self.storage.timelines.get_mut(agent).unwrap();
            let saved = save_timeline_with(
                &self.storage.io_lock,
                &self.storage.timeline_io_gen,
                timeline,
            );
            let reply = timeline.last_turn_reply();
            match saved {
                Ok(()) => {
                    self.storage.dirty_timelines.remove(agent);
                }
                Err(error) => {
                    eprintln!("Saving timeline {agent}: {error}");
                    self.storage.dirty_timelines.insert(agent.to_owned());
                    if self.storage.io_background_active.get() {
                        self.storage.io_notify.notify_one();
                    }
                }
            }
            reply
        } else {
            self.storage.dirty_timelines.remove(agent);
            None
        };
        let waiting_workers = ended == "completed"
            && crate::orchestration::has_active_notifying_subtree(&self.state, agent);
        if let Some(live) = self.sessions.live.get(agent) {
            live.experiments
                .awaiting_user
                .set(ended == "completed" && !waiting_workers);
        }
        let record = self.state.agents.get_mut(agent).unwrap();
        if waiting_workers {
            crate::orchestration::execution::mark_waiting(record);
        } else {
            crate::orchestration::execution::finish_turn(record, outcome, None);
        }
        let quiet_worker_done = crate::orchestration::is_notifying_worker(record);
        if let Some(started) = record["turnStartedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            let elapsed_ms = (chrono::Utc::now() - started.to_utc())
                .num_milliseconds()
                .max(0) as u64;
            let prev = record["totalDurationMs"].as_u64().unwrap_or(0);
            record["totalDurationMs"] = json!(prev.saturating_add(elapsed_ms));
        }
        if let Some(obj) = record.as_object_mut() {
            obj.remove("turnStartedAt");
            obj.remove("timeoutBaseAt");
            obj.remove("lastError");
        }
        if let Some(message) = outcome.failure_message() {
            record["lastError"] = json!(aries_push::clip(message, LAST_ERROR));
        }
        record["status"] = json!(if ended == "failed" { "error" } else { "idle" });
        record["pendingPermissions"] = json!([]);
        record["updatedAt"] = now();
        let goes_on = matches!(
            outcome,
            Outcome::Failed {
                kind: FailureKind::UsageLimit { .. },
                ..
            }
        ) && crate::config::read(&self.home)
            .is_ok_and(|config| crate::limits::enabled(&config));
        crate::limits::ended(
            record,
            outcome,
            progressed,
            goes_on,
            chrono::Utc::now().timestamp(),
        );
        if ended != "canceled" && !waiting_workers {
            record["requiresAttention"] = json!(true);
            record["attentionReason"] = json!(if ended == "failed" {
                "error"
            } else {
                "finished"
            });
        }
        let told = match outcome {
            Outcome::Completed if !quiet_worker_done && !waiting_workers => Some((
                aries_push::Kind::Finished,
                aries_push::excerpt(reply.as_deref().unwrap_or_default()),
            )),
            Outcome::Failed { message, .. } if !quiet_worker_done => Some((
                if record["continueAt"].is_string() {
                    aries_push::Kind::Limited
                } else {
                    aries_push::Kind::Failed
                },
                message.clone(),
            )),
            _ => None,
        };
        if let Some((kind, words)) = told
            && !crate::push::quiet(record, kind)
            && let Some(note) = crate::push::note_of(&self.state, agent, kind, words, None)
        {
            self.push.note(note);
        }
        let record = self.state.agents.get_mut(agent).unwrap();
        let mut closed = None;
        let is_scheduled_root = record
            .pointer("/labels/aries.schedule-id")
            .and_then(Value::as_str)
            .is_some();
        let run_id_label = record
            .pointer("/labels/aries.run-id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if !waiting_workers
            && let Some(schedule) = record
                .pointer("/labels/aries.schedule-id")
                .and_then(Value::as_str)
                .map(str::to_owned)
            && let Some(run) = self.state.runs.get_mut(&schedule).and_then(|runs| {
                let idx = run_id_label
                    .as_deref()
                    .and_then(|rid| runs.iter().rposition(|run| run["id"] == rid))
                    .or_else(|| runs.iter().rposition(|run| run["agentId"] == agent))?;
                runs.get_mut(idx)
            })
        {
            if run["agentId"].is_null() {
                run["agentId"] = json!(agent);
            }
            if run["status"] == "running" {
                let raw_output = reply.as_deref().unwrap_or_default();
                let clipped_output = match raw_output.char_indices().nth(AUTOMATION_OUTPUT_LIMIT) {
                    Some((at, _)) => format!("{}…", &raw_output[..at]),
                    None => raw_output.to_owned(),
                };
                run["endedAt"] = now();
                run["status"] = json!(ended);
                run["output"] = json!(clipped_output);
                if let Some(message) = outcome.failure_message() {
                    run["error"] = json!(message);
                }
                closed = Some((schedule, run.clone()));
            }
        }
        if let Some((schedule, run)) = closed {
            crate::schedule::ended(self, &schedule, &run);
        }
        if is_scheduled_root && !waiting_workers {
            let _ = crate::orchestration::teardown_automation_children(
                self,
                agent,
                ended != "completed",
            );
        }
        if let Err(error) = self.persist() {
            eprintln!("Saving a turn: {error}");
        }
        self.update_agent(agent);
        self.publish(
            "agent_stream",
            json!({"agentId":agent,"event":{"type":event}}),
        );
        self.notify_worker_waiters();
        Some(reply)
    }

    pub(crate) fn last_activity(&self, agent: &str) -> Option<Instant> {
        self.sessions
            .active_turns
            .get(agent)
            .map(|active| active.last_activity)
    }

    pub(crate) fn is_recovering(&self, agent: &str) -> bool {
        self.sessions
            .active_turns
            .get(agent)
            .is_some_and(|active| active.recovering)
    }

    pub(super) fn touch_timeout_base(&mut self, agent: &str) {
        let now_instant = Instant::now();
        let should_format = match self.sessions.active_turns.get_mut(agent) {
            Some(active) => {
                if active.recovering {
                    return;
                }
                active.last_activity = now_instant;
                let due = active
                    .last_timeout_bump
                    .is_none_or(|t| now_instant.duration_since(t) >= Duration::from_millis(250));
                if due {
                    active.last_timeout_bump = Some(now_instant);
                }
                due
            }
            None => true,
        };
        if should_format
            && let Some(record) = self.state.agents.get_mut(agent)
            && matches!(record["status"].as_str(), Some("running" | "initializing"))
        {
            record["timeoutBaseAt"] = now();
        }
    }
}

pub(super) fn turn(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
    prompt: &str,
    message: &Value,
    input: &Value,
) -> Result<Value, String> {
    send_turn(shared, host, agent_id, prompt, None, None, message, input)
}

pub(crate) async fn send_message(shared: &Shared, request: &Value) -> Result<Value, String> {
    check_input(request)?;
    let agent = text(request, "agentId")?;
    let prompt = text(request, "text")?;
    super::timeline_load::warm(shared, agent, false).await?;
    let already_sent = request["messageId"].as_str().is_some_and(|id| {
        shared
            .borrow()
            .storage
            .timelines
            .get(agent)
            .is_some_and(|timeline| timeline.sent(id.trim()).is_some())
    });
    if !already_sent
        && let Err(error) = super::history_sync::follow_updates(shared, agent, true).await
    {
        eprintln!("Reading what was said outside Aries: {error}");
    }
    deliver_turn(
        shared,
        &mut shared.borrow_mut(),
        agent,
        prompt,
        None,
        None,
        &request["messageId"],
        request,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn send_turn(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
    prompt: &str,
    provider_prompt_override: Option<String>,
    source: Option<&str>,
    message: &Value,
    input: &Value,
) -> Result<Value, String> {
    deliver_turn(
        shared,
        host,
        agent_id,
        prompt,
        provider_prompt_override,
        source,
        message,
        input,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn deliver_turn(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
    prompt: &str,
    provider_prompt_override: Option<String>,
    source: Option<&str>,
    message: &Value,
    input: &Value,
    catch_up: bool,
) -> Result<Value, String> {
    let message_id = message
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(id);
    let receipt = |seq: u64| json!({"agentId":agent_id,"messageId":message_id,"seq":seq});
    if let Some(worker) = host.state.agents.get(agent_id)
        && let Some(lineage) = worker["lineage"].as_object()
    {
        if lineage.get("cleaning").and_then(Value::as_bool) == Some(true) {
            return Err("Worker is currently being cleaned up".into());
        }
        if lineage.get("worktreeRemoved").and_then(Value::as_bool) == Some(true)
            && matches!(
                lineage.get("isolation").and_then(Value::as_str),
                Some("worktree" | "isolated-dir")
            )
        {
            return Err("Worker workspace was already cleaned up".into());
        }
    }
    if let Some(seq) = host.timeline(agent_id)?.sent(&message_id) {
        return Ok(receipt(seq));
    }
    if catch_up && let Err(error) = host.catch_up(agent_id) {
        eprintln!("Reading what was said outside Aries: {error}");
    }
    let pending_handoff = if source.is_none() {
        crate::orchestration::on_human_message(host, agent_id)
    } else {
        None
    };
    let mut provider_prompt = match (provider_prompt_override, pending_handoff) {
        (Some(explicit), _) => explicit,
        (None, Some(handoff)) => format!("{handoff}\n\n{prompt}"),
        (None, None) => prompt.to_owned(),
    };
    let is_compact_cmd =
        prompt.trim_start().starts_with("/compact") || prompt.trim_start().starts_with("/compress");
    if !is_compact_cmd
        && host.sessions.compacted_agents.remove(agent_id)
        && let Some(subagents) =
            crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
    {
        provider_prompt = format!("{subagents}\n\n{provider_prompt}");
    }
    for attachment in input["attachments"].as_array().into_iter().flatten() {
        let path =
            std::fs::canonicalize(text(attachment, "path")?).map_err(|error| error.to_string())?;
        let root =
            std::fs::canonicalize(host.home.join("uploads")).map_err(|error| error.to_string())?;
        if path.parent() != Some(root.as_path()) || !path.is_file() {
            return Err("Unknown uploaded file".into());
        }
        provider_prompt.push_str(&format!(
            "\n\nAttached file {}: {}",
            text(attachment, "fileName")?,
            path.display()
        ));
    }
    let commands = session(shared, host, agent_id)?;
    let running = host.state.agents[agent_id]["status"] == "running";
    if running && input["activeTurnBehavior"] == "interrupt" {
        let _ = commands.send(Command::Interrupt);
    }
    let images = input["images"].as_array().cloned().unwrap_or_default();
    let pictures = crate::pictures::keep(&host.home, agent_id, &message_id, &images);
    let mut said = json!({"type":"user_message","text":prompt,"messageId":message_id,"at":now()});
    if let Some(src) = source {
        said["source"] = json!(src);
    }
    if input["orchestration"].is_object() {
        said["orchestration"] = input["orchestration"].clone();
    }
    if input["from"].is_object() {
        said["from"] = input["from"].clone();
    }
    if !pictures.is_empty() {
        said["images"] = json!(pictures);
    }
    let seq = host.append(agent_id, said)?;
    host.sessions.stopping.remove(agent_id);
    let (prev_gen, prev_progressed, was_recovering) =
        match host.sessions.active_turns.remove(agent_id) {
            Some(prev) => {
                if let Some(wake) = prev.wake {
                    wake.notify_one();
                }
                (prev.recovery_gen, prev.progressed, prev.recovering)
            }
            None => (0, false, false),
        };
    host.sessions.active_turns.insert(
        agent_id.to_owned(),
        ActiveTurn {
            message_id: message_id.clone(),
            provider_prompt: provider_prompt.clone(),
            images: images.clone(),
            progressed: running && !was_recovering && prev_progressed,
            recovery_attempts: 0,
            recovery_started: None,
            recovery_gen: prev_gen.wrapping_add(1),
            recovering: false,
            wake: None,
            last_activity: Instant::now(),
            last_timeout_bump: None,
        },
    );
    host.push.began(agent_id);
    let record = host.state.agents.get_mut(agent_id).unwrap();
    crate::orchestration::execution::begin_turn(record);
    if record["title"].as_str().is_none_or(str::is_empty) {
        record["title"] = json!(prompt.chars().take(72).collect::<String>());
    }
    let ts = now();
    record["status"] = json!("running");
    clear_prediction(record, host.sessions.live.get(agent_id));
    let _ = crate::habits::clear_for_agent(&host.home, agent_id, record);
    if !running || record["turnStartedAt"].is_null() {
        record["turnStartedAt"] = ts.clone();
        record["timeoutBaseAt"] = ts.clone();
    }
    record["readTo"] = Value::Null;
    record["requiresAttention"] = json!(false);
    crate::limits::began(record, source);
    record["lastUserMessageAt"] = ts.clone();
    record["updatedAt"] = ts;
    host.persist().map_err(|error| error.to_string())?;
    host.update_agent(agent_id);
    if !running {
        crate::orchestration::refresh_unapplied_direct_workers(host, agent_id);
        host.publish(
            "agent_stream",
            json!({"agentId":agent_id,"event":{"type":"turn_started"}}),
        );
    }
    let cmd = Command::Prompt {
        id: message_id.clone(),
        text: provider_prompt,
        images,
    };
    if let Err(err) = commands.send(cmd) {
        host.sessions.live.remove(agent_id);
        let resent = session(shared, host, agent_id)
            .ok()
            .is_some_and(|fresh| fresh.send(err.0).is_ok());
        if !resent {
            host.finished(agent_id, &Outcome::failed("The agent's session ended"));
            return Err("The agent's session ended".into());
        }
    }
    Ok(receipt(seq))
}

pub(crate) fn check_input(input: &Value) -> Result<(), String> {
    if input["images"]
        .as_array()
        .is_some_and(|images| images.len() > 16)
        || input["attachments"]
            .as_array()
            .is_some_and(|files| files.len() > 64)
    {
        return Err("Too many attachments".into());
    }
    Ok(())
}

pub(super) struct AgentSetup {
    pub family: &'static str,
    pub role: Option<crate::roles::AgentRole>,
}

pub(super) fn agent_setup(home: &Path, input: &Value) -> Result<AgentSetup, String> {
    check_input(input)?;
    let provider = text(&input["config"], "provider")?;
    let settings = crate::config::read(home).map_err(|error| error.to_string())?;
    let role = crate::roles::resolve(
        &settings,
        input["config"]["agentRoleId"].as_str(),
        Some(provider),
    )?;
    let entry = &settings["providers"][provider];
    let family = provider::family(provider, entry)
        .filter(|_| entry["enabled"] != false)
        .ok_or("Unknown provider")?;
    Ok(AgentSetup { family, role })
}
