use super::super::{
    AccessPolicy, Command, Emit, Event, FailureKind, IDLE, Outcome, Process, Start, UNANSWERED,
    acp::{
        evaluate_acp, merge_call_update,
        open::{AcpCapabilities, available_modes},
        row,
        wire::{
            build_prompt_blocks, initialize_params, permission_actions, pick_permission_option,
        },
    },
    auto_resolve_at, compaction, earlier_conversation_handoff, emit_policy_denied,
    join_instructions, resolved_extra_dirs, synthetic_network_warning, tool,
};
use super::asks::{
    Ask, PendingAsks, ask_question_items, build_cancel_payload, build_elicitation_card,
    build_permission_response, elicitation_content, format_question_reply, is_ask_question,
};
use super::catalog::{
    Choice, acp_commands, offered_models, offered_models_from_choices, save_models, save_plan,
};
use super::mcp::session_mcp_servers_for;
use super::profile::{
    APP_DATA, DETACHED_QUIET, DETACHED_SETTLE, DETACHED_TOOL_WAIT, LINK_MARK, NOT_SIGNED_IN,
    REMOVED, RunDir, STOP_WAIT, SUBAGENT_POLL, environment, forget_account, home, method,
    needs_sign_in, prepare, private, sanitized_settings, save_auth_state, supported,
};
use super::subagents::{
    SubagentTracker, forwarded_child_tool_session_id, is_invoke_subagent_call,
    is_manage_subagents_call, is_send_message_call,
};
use super::swarm::{
    is_post_message_call, is_read_board_call, is_run_workflow_call, is_swarm_call,
    is_swarm_wait_call,
};
use super::tools::{
    ToolTracker, call_mentions_background_task, handle_run_workflow, is_daemon_execute,
    is_schedule_call, is_terminal_call_status, todo_item,
};
use super::turn::{
    SessionChoices, TurnState, agent_mode, fallback_prompt_prefix, host_mode_for_agent_update,
    resume_fallback_prompt_prefix, session_open_params,
};
use serde_json::{Value, json};
use std::{collections::HashMap, io, path::Path, time::Duration};
use tokio::{sync::mpsc::UnboundedReceiver, time::Instant};

pub(super) enum Sent {
    Prompt,
    Other,
}

pub(super) struct AcpTransport {
    pub(super) process: Option<Process>,
    pub(super) run: Option<RunDir>,
    pub(super) session: Option<String>,
    pub(super) next: u64,
    pub(super) sent: HashMap<u64, Sent>,
}

impl AcpTransport {
    pub(super) fn new(session: Option<String>) -> Self {
        Self {
            process: None,
            run: None,
            session,
            next: 0,
            sent: HashMap::new(),
        }
    }

    pub(super) async fn send(&mut self, message: Value) -> io::Result<()> {
        match self.process.as_mut() {
            Some(process) => process.send(&message).await,
            None => Err(io::Error::other("Antigravity is not running")),
        }
    }

    pub(super) async fn request(
        &mut self,
        method: &str,
        params: Value,
        sent: Sent,
    ) -> io::Result<u64> {
        self.next += 1;
        let id = self.next;
        self.sent.insert(id, sent);
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        Ok(id)
    }

    pub(super) fn close(&mut self) {
        self.process = None;
        self.sent.clear();
        self.run = None;
    }
}

pub(super) struct Antigravity {
    pub(super) start: Start,
    pub(super) outdated: crate::models::watch::Outdated,
    pub(super) emit: Emit,
    pub(super) compaction: compaction::AcpCommands,
    pub(super) transport: AcpTransport,
    pub(super) turn: TurnState,
    pub(super) choices: SessionChoices,
    pub(super) tools: ToolTracker,
    pub(super) subagents: SubagentTracker,
    pub(super) asks: PendingAsks,
}

pub async fn run(
    start: Start,
    mut inbox: UnboundedReceiver<Command>,
    emit: Emit,
    outdated: crate::models::watch::Outdated,
) {
    let session = start.session.clone();
    let mut agent = Antigravity {
        start,
        outdated,
        emit,
        compaction: Default::default(),
        transport: AcpTransport::new(session),
        turn: TurnState::new(),
        choices: SessionChoices::new(),
        tools: ToolTracker::new(),
        subagents: SubagentTracker::new(),
        asks: PendingAsks::new(),
    };
    loop {
        let stop_by = agent.turn.stop_by;
        let detached_idle = agent.turn.detached_idle;
        let poll_subs = agent.transport.process.is_some() && agent.has_pollable_subagent();
        tokio::select! {
            command = inbox.recv() => {
                let Some(command) = command else { break };
                if let Err(error) = agent.command(command).await {
                    agent.fail(error.to_string());
                }
            }
            line = super::super::line(&mut agent.transport.process) => match line {
                Some(line) => {
                    if let Err(error) = agent.read(&line).await {
                        agent.fail(error.to_string());
                    }
                }
                None => agent.stopped().await,
            },
            _ = async { tokio::time::sleep_until(stop_by.unwrap()).await }, if stop_by.is_some() => {
                agent.close();
                agent.turn.busy = true;
                agent.turn.outcome = Outcome::Canceled;
                agent.idle();
            }
            _ = async { tokio::time::sleep_until(detached_idle.unwrap()).await }, if detached_idle.is_some() => {
                agent.turn.detached_idle = None;
                if agent.turn.detached
                    && agent.turn.busy
                    && agent.turn.prompts == 0
                    && agent.asks.is_empty()
                    && !agent.tools.has_foreground_active_call()
                {
                    agent.idle();
                }
            }
            _ = tokio::time::sleep(SUBAGENT_POLL), if poll_subs => {
                agent.poll_subagents();
            }
            _ = tokio::time::sleep(IDLE), if agent.transport.process.is_some()
                && !agent.turn.busy
                && !agent.tools.has_background()
                && !agent.subagents.has_running() => agent.close(),
        }
    }
    agent.close();
}

impl Antigravity {
    pub(super) fn has_pollable_subagent(&self) -> bool {
        self.subagents.has_pollable()
    }

    pub(super) fn poll_subagents(&mut self) {
        self.subagents.poll(
            !self.turn.busy,
            &self.start.settings,
            self.transport.session.as_deref(),
            &mut self.emit,
        );
    }

    fn wake_if_detached(&mut self) {
        if self.choices.ready && !self.turn.busy && self.turn.prompts == 0 {
            self.tools.pending_question_call = None;
        }
        self.turn
            .wake_if_detached(self.choices.ready, &mut self.emit);
    }

    fn schedule_detached_idle(&mut self, wait: Duration) {
        self.turn.schedule_detached_idle(
            self.asks.is_empty(),
            self.tools.has_foreground_active_call(),
            wait,
        );
    }

    async fn call(
        &mut self,
        method: &str,
        params: Value,
    ) -> io::Result<Result<Value, (i64, String)>> {
        if matches!(method, "session/resume" | "session/new" | "session/fork") {
            self.compaction.reset(&mut self.emit);
        }
        let id = self.transport.request(method, params, Sent::Other).await?;
        loop {
            let Some(line) = super::super::line(&mut self.transport.process).await else {
                let why = match self.transport.process.take() {
                    Some(process) => process.ended().await,
                    None => String::new(),
                };
                if why.contains(LINK_MARK) {
                    return Err(io::Error::other(NOT_SIGNED_IN));
                }
                return Err(io::Error::other(format!("Antigravity stopped ({why})")));
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                if line.contains("https://accounts.google.com/") {
                    return Err(io::Error::other(NOT_SIGNED_IN));
                }
                continue;
            };
            if message["id"].as_u64() == Some(id) && message["method"].is_null() {
                self.transport.sent.remove(&id);
                return Ok(match message.get("error") {
                    Some(error) if !error.is_null() => Err((
                        error["code"].as_i64().unwrap_or_default(),
                        error["message"].as_str().unwrap_or("failed").to_owned(),
                    )),
                    _ => Ok(message["result"].clone()),
                });
            }
            self.read(&line).await?;
        }
    }

    pub(super) fn close(&mut self) {
        self.compaction.reset(&mut self.emit);
        self.transport.close();
        self.choices.reset_on_close();
        self.turn.reset_on_close();
        self.tools.clear_on_close(&mut self.emit);
        self.subagents.settle(
            "canceled",
            &self.start.settings,
            self.transport.session.as_deref(),
            &mut self.emit,
        );
        self.subagents.clear_on_close();
    }

    async fn open(&mut self) -> io::Result<()> {
        if self.transport.process.is_some() {
            return Ok(());
        }
        let settings = self.start.settings.clone();
        let home = home(&settings).ok_or_else(|| io::Error::other("No folder for Antigravity"))?;
        let method = method(&settings);
        let browser = prepare(&home, &settings, method)?;
        let run = home.join("runs").join(crate::state::id());
        std::fs::create_dir_all(&run)?;
        private(&run, 0o700)?;
        let run_guard = RunDir(Some(run.clone()));
        let given = environment(&home, &run, &browser, method);
        let env: Vec<(&str, &str)> = given
            .iter()
            .chain(self.start.env.iter())
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        let mut args: Vec<String> = vec![
            "acp".to_owned(),
            "--gemini-dir".to_owned(),
            home.display().to_string(),
            "--app-data-dir".to_owned(),
            APP_DATA.to_owned(),
        ];
        if self.start.features["sandbox"] == true {
            args.push("--sandbox".to_owned());
        }
        if let Some(agent_name) = self.start.features["agent"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "default")
        {
            args.push("--agent".to_owned());
            args.push(agent_name.to_owned());
        }
        let extra_dirs_all = resolved_extra_dirs(&self.start);
        for dir in &extra_dirs_all {
            args.push("--add-dir".to_owned());
            args.push(dir.clone());
        }
        let clean = sanitized_settings(&settings, method);
        self.transport.process = Some(Process::spawn_without(
            "antigravity",
            &clean,
            &self.start.cwd,
            &args,
            &env,
            REMOVED,
        )?);
        self.transport.run = Some(run_guard);
        let cwd = self.start.cwd.clone();
        let wanted = self.transport.session.clone();
        let opening = async {
            let started = self
                .call(
                    "initialize",
                    initialize_params(Some(json!({"elicitation": {"form": {}, "url": {}}}))),
                )
                .await?
                .map_err(|(_, said)| io::Error::other(said))?;
            let version = started["agentInfo"]["version"].as_str().unwrap_or_default();
            if !supported(version) {
                return Err(io::Error::other(format!(
                    "Antigravity CLI {version} is not one Aries runs: update it to 1.5.1 or later (brew upgrade --cask antigravity-cli, or agy update)"
                )));
            }
            let caps = AcpCapabilities::from_initialize(&started);
            let supports_http = started.pointer("/agentCapabilities/mcpCapabilities/http")
                == Some(&Value::Bool(true));
            let supports_sse = started.pointer("/agentCapabilities/mcpCapabilities/sse")
                == Some(&Value::Bool(true));
            let mcp_servers = session_mcp_servers_for(&self.start, supports_http, supports_sse);
            let supports_append_prompt = started
                .pointer("/agentCapabilities/_meta/antigravity/systemPrompt/append")
                == Some(&Value::Bool(true));
            let append_prompt = supports_append_prompt
                .then(|| self.start.append_system_prompt.clone())
                .flatten();
            let fallback_context = self.start.fork_fallback_context.clone();
            let fallback_append = if supports_append_prompt {
                join_instructions(append_prompt.as_deref(), fallback_context.as_deref())
            } else {
                append_prompt.clone()
            };
            let fallback_prefix = fallback_prompt_prefix(
                supports_append_prompt,
                self.start.append_system_prompt.as_deref(),
                fallback_context.as_deref(),
            );
            let extra_dirs = if caps.additional_dirs {
                extra_dirs_all.clone()
            } else {
                Vec::new()
            };
            if let Err((code, said)) = self
                .call("authenticate", json!({"methodId":method}))
                .await?
            {
                return Err(io::Error::other(if needs_sign_in(code, &said) {
                    self.signed_out(&home, method);
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                }));
            }
            let fresh_with_fallback = session_open_params(
                json!({"cwd":cwd,"mcpServers":mcp_servers}),
                fallback_append.as_deref(),
                &extra_dirs,
            );
            let fresh_plain = session_open_params(
                json!({"cwd":cwd,"mcpServers":mcp_servers}),
                append_prompt.as_deref(),
                &extra_dirs,
            );
            let opened = match wanted.as_deref().filter(|_| caps.resume) {
                Some(session) => {
                    let resumed = self
                        .call(
                            "session/resume",
                            session_open_params(
                                json!({"sessionId":session,"cwd":cwd,"mcpServers":mcp_servers}),
                                append_prompt.as_deref(),
                                &extra_dirs,
                            ),
                        )
                        .await?;
                    match resumed {
                        Ok(result) => Ok((session.to_owned(), result, true, None, None)),
                        Err((code, said)) if !needs_sign_in(code, &said) => {
                            eprintln!(
                                "antigravity: session {session} could not be resumed ({said}): a new one"
                            );
                            let earlier =
                                earlier_conversation_handoff(self.start.record.as_deref(), 60_000);
                            let resume_prefix = resume_fallback_prompt_prefix(
                                supports_append_prompt,
                                self.start.append_system_prompt.as_deref(),
                                earlier.as_deref(),
                            );
                            self.call("session/new", fresh_plain).await?.map(|result| {
                                (
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    false,
                                    None,
                                    resume_prefix,
                                )
                            })
                        }
                        Err(error) => Err(error),
                    }
                }
                None => {
                    if let Some(parent) = self.start.fork_from.clone().filter(|_| caps.fork) {
                        let forked = self
                            .call(
                                "session/fork",
                                session_open_params(
                                    json!({"sessionId":parent,"cwd":cwd,"mcpServers":mcp_servers}),
                                    append_prompt.as_deref(),
                                    &extra_dirs,
                                ),
                            )
                            .await?;
                        match forked {
                            Ok(result) => Ok((
                                result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                result,
                                false,
                                Some("fork"),
                                None,
                            )),
                            Err((code, said)) if !needs_sign_in(code, &said) => {
                                eprintln!(
                                    "antigravity: session/fork from {parent} failed ({said}); falling back to portable context"
                                );
                                let mode = fallback_context.is_some().then_some("brief");
                                self.call("session/new", fresh_with_fallback)
                                    .await?
                                    .map(|result| {
                                        (
                                            result["sessionId"]
                                                .as_str()
                                                .unwrap_or_default()
                                                .to_owned(),
                                            result,
                                            false,
                                            mode,
                                            fallback_prefix,
                                        )
                                    })
                            }
                            Err(error) => Err(error),
                        }
                    } else {
                        let mode = fallback_context.is_some().then_some("brief");
                        self.call("session/new", fresh_with_fallback)
                            .await?
                            .map(|result| {
                                (
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    false,
                                    mode,
                                    fallback_prefix,
                                )
                            })
                    }
                }
            };
            opened.map_err(|(code, said)| {
                io::Error::other(if needs_sign_in(code, &said) {
                    self.signed_out(&home, method);
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                })
            })
        };
        let (session, opened, resumed_existing, context_mode, pending_prefix) =
            tokio::time::timeout(Duration::from_secs(120), opening)
                .await
                .map_err(|_| io::Error::other("Antigravity did not start in time"))??;
        if session.is_empty() {
            return Err(io::Error::other("Antigravity opened no session"));
        }
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        self.choices.pending_context_prefix = pending_prefix;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        if self.start.session.as_deref() != Some(session.as_str()) {
            self.start.session = Some(session.clone());
            (self.emit)(Event::Session(session.clone()));
        }
        self.transport.session = Some(session);
        self.choices.modes = available_modes(&opened);
        self.choices.agent_mode = opened["modes"]["currentModeId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        self.choices.model = Choice::of(&opened, "model");
        self.choices.thinking = Choice::of(&opened, "thought_level");
        self.choices.mode = Choice::of(&opened, "mode");
        if let Some(mode) = &self.choices.mode {
            self.choices.modes = mode.values.iter().map(|(id, _)| id.clone()).collect();
            self.choices.agent_mode = mode.current.clone();
        }
        if !self.outdated.get() {
            let models = offered_models(&opened);
            let models_changed = save_models(
                &home,
                models,
                resumed_existing,
                self.transport.process.as_ref(),
            );
            let plan_changed = save_plan(&home, &opened, false, self.transport.process.as_ref());
            save_auth_state(&home, method, "authenticated");
            if matches!(models_changed, Ok(true)) || plan_changed {
                (self.emit)(Event::ProviderModels);
            }
        }
        self.choose().await?;
        self.choices.ready = true;
        if resumed_existing {
            self.poll_subagents();
        }
        Ok(())
    }

    fn signed_out(&mut self, home: &Path, method: &str) {
        if !self.outdated.get()
            && self
                .transport
                .process
                .as_ref()
                .is_some_and(Process::current)
        {
            forget_account(home);
            save_auth_state(home, method, "unauthenticated");
            (self.emit)(Event::ProviderModels);
        }
    }

    fn apply_choices(&mut self, model: Option<Choice>, thinking: Option<Choice>) {
        if model.is_none() && thinking.is_none() {
            return;
        }
        if let Some(model) = model {
            if self
                .choices
                .model
                .as_ref()
                .is_none_or(|old| old.current != model.current)
            {
                self.choices.thinking = None;
            }
            self.choices.model = Some(model);
        }
        if !self.outdated.get()
            && let Some(model) = &self.choices.model
            && let Some(home) = home(&self.start.settings)
        {
            let offered =
                offered_models_from_choices(&model.values, &model.current, thinking.as_ref());
            if matches!(
                save_models(&home, offered, true, self.transport.process.as_ref()),
                Ok(true)
            ) {
                (self.emit)(Event::ProviderModels);
            }
        }
        if thinking.is_some() {
            self.choices.thinking = thinking;
        }
    }

    fn report_choices(&mut self, model: bool, thinking: bool) {
        for (choice, field, event) in [
            (
                self.choices.model.as_ref().filter(|_| model),
                &mut self.start.model,
                Event::Model as fn(String) -> Event,
            ),
            (
                self.choices.thinking.as_ref().filter(|_| thinking),
                &mut self.start.thinking,
                Event::Thinking,
            ),
        ] {
            if let Some(choice) = choice
                && !choice.current.is_empty()
                && field.as_deref() != Some(&choice.current)
            {
                *field = Some(choice.current.clone());
                (self.emit)(event(choice.current.clone()));
            }
        }
    }

    async fn wait_for_levels(&mut self) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(1);
        while self.choices.thinking.is_none() {
            let Ok(line) =
                tokio::time::timeout_at(deadline, super::super::line(&mut self.transport.process))
                    .await
            else {
                break;
            };
            let line =
                line.ok_or_else(|| io::Error::other("Antigravity stopped while switching models"))?;
            self.read(&line).await?;
        }
        Ok(())
    }

    async fn choose(&mut self) -> io::Result<()> {
        for (kind, wanted) in [
            ("model", self.start.model.clone()),
            ("thought_level", self.start.thinking.clone()),
        ] {
            let choice = if kind == "model" {
                &self.choices.model
            } else {
                &self.choices.thinking
            };
            let (Some(choice), Some(value)) = (choice, wanted.filter(|value| !value.is_empty()))
            else {
                continue;
            };
            if choice.current == value || !choice.values.iter().any(|(id, _)| *id == value) {
                continue;
            }
            let mut selected = choice.clone();
            selected.current = value;
            self.choices.choices_pending = true;
            let set = self
                .call(
                    "session/set_config_option",
                    json!({
                        "sessionId": self.transport.session,
                        "configId": selected.id,
                        "value": selected.current,
                    }),
                )
                .await?;
            match set {
                Ok(result) => {
                    let model = Choice::of(&result, "model");
                    let thinking = Choice::of(&result, "thought_level");
                    if kind == "model" {
                        self.apply_choices(model.or(Some(selected)), thinking);
                        if self.start.thinking.is_some() && self.choices.thinking.is_none() {
                            self.wait_for_levels().await?;
                        }
                    } else {
                        self.apply_choices(model, thinking.or(Some(selected)));
                    }
                }
                Err((_, said)) => self.turn.item(
                    &mut self.emit,
                    json!({
                        "type": "notification",
                        "message": format!("Antigravity kept its choice: {said}"),
                    }),
                ),
            }
        }
        self.choices.choices_pending = false;
        self.report_choices(true, true);
        self.set_mode().await
    }

    async fn set_mode(&mut self) -> io::Result<()> {
        if self.transport.session.is_none() {
            return Ok(());
        }
        let wanted = agent_mode(&self.start.mode, &self.choices.modes);
        if wanted == self.choices.agent_mode || !self.choices.modes.contains(&wanted) {
            return Ok(());
        }
        let params = match &self.choices.mode {
            Some(option) => {
                json!({"sessionId": self.transport.session, "configId": option.id, "value": wanted})
            }
            None => json!({"sessionId": self.transport.session, "modeId": wanted}),
        };
        let method = if self.choices.mode.is_some() {
            "session/set_config_option"
        } else {
            "session/set_mode"
        };
        self.choices.agent_mode = wanted;
        self.transport
            .request(method, params, Sent::Other)
            .await
            .map(drop)
    }

    pub(super) fn begin(&mut self) {
        self.tools.pending_question_call = None;
        self.turn.begin(&mut self.emit);
    }

    pub(super) fn idle(&mut self) {
        if !self.turn.busy {
            return;
        }
        self.turn.resolve_pending_warning(&mut self.emit);
        self.turn.busy = false;
        self.turn.detached = false;
        self.turn.detached_idle = None;
        self.turn.spoke = false;
        self.turn.stop_by = None;
        self.tools.pending_question_call = None;
        self.asks.settle_all(&mut self.emit);
        let outcome = std::mem::replace(&mut self.turn.outcome, Outcome::Completed);
        let ended = match &outcome {
            Outcome::Completed => "completed",
            Outcome::Canceled => "canceled",
            Outcome::Failed { .. } => "failed",
        };
        self.subagents.settle(
            ended,
            &self.start.settings,
            self.transport.session.as_deref(),
            &mut self.emit,
        );
        if !matches!(outcome, Outcome::Completed) {
            self.tools.clear_call_order();
            self.tools.clear_background(&mut self.emit);
        }
        (self.emit)(Event::Idle(outcome));
    }

    fn fail(&mut self, error: String) {
        self.close();
        self.turn.busy = true;
        self.turn.outcome = Outcome::failed(error);
        self.idle();
    }

    async fn stopped(&mut self) {
        let Some(process) = self.transport.process.take() else {
            return;
        };
        let why = process.ended().await;
        self.close();
        if self.turn.busy {
            self.turn.outcome = if self.turn.stopping {
                Outcome::Canceled
            } else if why.contains(LINK_MARK) {
                Outcome::failed_with(FailureKind::Auth, NOT_SIGNED_IN)
            } else {
                Outcome::failed(format!("Antigravity stopped ({why})"))
            };
            self.idle();
        }
    }

    async fn prompt(&mut self, mut prompt: Value) -> io::Result<()> {
        self.open().await?;
        if let Some(prefix) = self.choices.pending_context_prefix.take()
            && let Some(parts) = prompt.as_array_mut()
        {
            parts.insert(0, json!({"type": "text", "text": prefix}));
        }
        self.turn.last_todo = None;
        self.turn.detached = false;
        self.turn.detached_idle = None;
        if !self.turn.busy {
            self.choose().await?;
            self.begin();
        }
        self.turn.prompts += 1;
        if self.compaction.requested(&prompt) {
            self.turn.item(&mut self.emit, compaction::manual());
        }
        let params = json!({"sessionId": self.transport.session, "prompt": prompt});
        self.transport
            .request("session/prompt", params, Sent::Prompt)
            .await
            .map(drop)
    }

    pub(super) async fn command(&mut self, command: Command) -> io::Result<()> {
        match command {
            Command::KeepAlive => Ok(()),
            Command::Prompt { text, images, .. } => {
                self.asks.settle_prompt_questions(&mut self.emit);
                self.tools.pending_question_call = None;
                let prompt = build_prompt_blocks(&text, &images)?;
                self.prompt(prompt).await
            }
            Command::Interrupt => {
                if !self.turn.busy {
                    return Ok(());
                }
                self.turn.stopping = true;
                self.tools.pending_question_call = None;
                for (id, ask) in self.asks.take_all() {
                    (self.emit)(Event::Settled(id));
                    if let Some((request, result)) = build_cancel_payload(&ask) {
                        self.transport
                            .send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                            .await?;
                    }
                }
                if self.turn.prompts == 0 {
                    if self.turn.detached {
                        let session = self.transport.session.clone();
                        let _ = self
                            .transport
                            .send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}}))
                            .await;
                    }
                    self.turn.outcome = Outcome::Canceled;
                    self.idle();
                    return Ok(());
                }
                let session = self.transport.session.clone();
                self.turn.stop_by = Some(Instant::now() + STOP_WAIT);
                self.transport
                    .send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}}))
                    .await
            }
            Command::Answer { id, response } => {
                let Some(ask) = self.asks.remove(&id) else {
                    return Ok(());
                };
                match ask {
                    Ask::Permission { request, options } => {
                        let result = build_permission_response(&options, &response);
                        (self.emit)(Event::Settled(id));
                        self.transport
                            .send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                            .await?;
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                        Ok(())
                    }
                    Ask::Elicitation { request, fields } => {
                        (self.emit)(Event::Settled(id));
                        let result = if response["behavior"] == "allow" {
                            let content = elicitation_content(&fields, &response);
                            json!({"action":"accept","content":content})
                        } else {
                            json!({"action":"cancel"})
                        };
                        self.transport
                            .send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                            .await?;
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                        Ok(())
                    }
                    Ask::UrlElicitation { request } => {
                        (self.emit)(Event::Settled(id));
                        let action = if response["behavior"] == "allow" {
                            "accept"
                        } else if response["selectedActionId"].as_str() == Some("decline") {
                            "decline"
                        } else {
                            "cancel"
                        };
                        self.transport
                            .send(json!({"jsonrpc":"2.0","id":request,"result":{"action":action}}))
                            .await?;
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                        Ok(())
                    }
                    Ask::PromptQuestion { questions } => {
                        (self.emit)(Event::Settled(id));
                        self.tools.pending_question_call = None;
                        if response["autoResolved"] == true {
                            return self
                                .prompt(json!([{"type":"text","text":UNANSWERED}]))
                                .await;
                        }
                        if response["behavior"] != "allow" {
                            self.idle();
                            return Ok(());
                        }
                        let reply = format_question_reply(&questions, &response);
                        if reply.trim().is_empty() {
                            self.idle();
                            return Ok(());
                        }
                        self.prompt(json!([{"type":"text","text":reply}])).await
                    }
                }
            }
            Command::Mode(mode) => {
                self.start.sync_mode(&mode);
                (self.emit)(Event::Mode(mode));
                if self.transport.process.is_some() {
                    self.set_mode().await?;
                }
                Ok(())
            }
            Command::Model(model) => {
                self.start.model = model;
                self.choices.choices_pending = true;
                if self.transport.process.is_some() && !self.turn.busy {
                    self.choose().await?;
                }
                Ok(())
            }
            Command::Thinking(thinking) => {
                self.start.thinking = thinking;
                self.choices.choices_pending = true;
                if self.transport.process.is_some() && !self.turn.busy {
                    self.choose().await?;
                }
                Ok(())
            }
            Command::StopTask(_) => Ok(()),
            Command::Rewind { .. } => {
                (self.emit)(Event::Rewound(Err(
                    "Antigravity cannot go back in a conversation from here".into(),
                )));
                Ok(())
            }
        }
    }

    async fn read(&mut self, line: &str) -> io::Result<()> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            if line.contains("https://accounts.google.com/") {
                return Err(io::Error::other(NOT_SIGNED_IN));
            }
            return Ok(());
        };
        let params = &message["params"];
        match (message["method"].as_str(), message["id"].is_null()) {
            (Some(method), false) => self.asked(method, &message["id"], params).await,
            (Some("session/update"), true) => {
                self.update(&params["update"]);
                Ok(())
            }
            (Some(_), true) => Ok(()),
            (None, _) => {
                let Some(sent) = message["id"]
                    .as_u64()
                    .and_then(|id| self.transport.sent.remove(&id))
                else {
                    return Ok(());
                };
                let Sent::Prompt = sent else { return Ok(()) };
                self.turn.prompts = self.turn.prompts.saturating_sub(1);
                let error = message["error"]["message"].as_str();
                let code = message["error"]["code"].as_i64().unwrap_or_default();
                match (error, message["result"]["stopReason"].as_str()) {
                    (Some(error), _) if needs_sign_in(code, error) => {
                        self.turn.outcome = Outcome::failed_with(FailureKind::Auth, NOT_SIGNED_IN);
                    }
                    (Some(error), _) => self.turn.outcome = Outcome::failed(error),
                    (None, Some("cancelled")) => self.turn.outcome = Outcome::Canceled,
                    (None, Some("refusal")) => {
                        self.turn.outcome = Outcome::failed_with(
                            FailureKind::RateLimited,
                            "Antigravity did not go on: the account's quota may be used up",
                        );
                    }
                    _ if self.turn.stopping => self.turn.outcome = Outcome::Canceled,
                    _ => {}
                }
                if self.turn.prompts == 0 {
                    self.turn.resolve_pending_warning(&mut self.emit);
                    if !self.turn.stopping && matches!(self.turn.outcome, Outcome::Completed) {
                        self.tools.promote_running_background(true, &mut self.emit);
                    }
                    if !self.turn.stopping
                        && matches!(self.turn.outcome, Outcome::Completed)
                        && self.asks.is_empty()
                        && let Some(call_id) = self.tools.pending_question_call.clone()
                        && let Some(call) = self.tools.calls.get(&call_id)
                        && is_ask_question(call)
                    {
                        let (questions, meta) = ask_question_items(call);
                        if !meta.is_empty() {
                            let asked = crate::state::id();
                            let mut payload = json!({
                                "id": asked,
                                "provider": "antigravity",
                                "name": "ask_question",
                                "kind": "question",
                                "title": "Question",
                                "input": {"questions": questions},
                                "detail": Value::Null,
                                "actions": []
                            });
                            if self.start.mode != "plan" {
                                payload["autoResolveAt"] = json!(auto_resolve_at());
                            }
                            (self.emit)(Event::Asked(payload));
                            self.asks
                                .insert(asked, Ask::PromptQuestion { questions: meta });
                            return Ok(());
                        }
                    }
                    self.idle();
                }
                Ok(())
            }
        }
    }

    async fn asked(&mut self, method: &str, request: &Value, params: &Value) -> io::Result<()> {
        if method == "elicitation/create" {
            match build_elicitation_card(request, params, &self.start.mode) {
                Ok((asked, payload, ask)) => {
                    self.wake_if_detached();
                    self.turn.detached_idle = None;
                    (self.emit)(Event::Asked(payload));
                    self.asks.insert(asked, ask);
                    return Ok(());
                }
                Err(message) => {
                    return self
                        .transport
                        .send(json!({
                            "jsonrpc": "2.0",
                            "id": request,
                            "error": {"code": -32602, "message": message},
                        }))
                        .await;
                }
            }
        }
        if method != "session/request_permission" {
            return self
                .transport
                .send(json!({
                    "jsonrpc": "2.0",
                    "id": request,
                    "error": {"code": -32601, "message": "Not supported by this host"},
                }))
                .await;
        }
        self.wake_if_detached();
        let call = &params["toolCall"];
        let id = call["toolCallId"].as_str().unwrap_or_default();
        let child_label = forwarded_child_tool_session_id(id, self.transport.session.as_deref())
            .map(str::to_owned)
            .and_then(|child_cid| {
                self.subagents.note_forwarded_child_activity(
                    &child_cid,
                    !self.turn.busy,
                    &self.start.settings,
                    self.transport.session.as_deref(),
                    &mut self.emit,
                );
                self.subagents.child_label(&child_cid)
            });
        let mut known = self
            .tools
            .calls
            .get(id)
            .or_else(|| self.tools.child_calls.get(id))
            .cloned()
            .unwrap_or_else(|| json!({}));
        merge_call_update(&mut known, call);
        let options = params["options"].clone();
        let question = id.starts_with("interaction_") || is_ask_question(&known);
        let shown = row(id, &known);
        if !question {
            match evaluate_acp(&self.start, &known, &shown, false) {
                crate::policy::Decision::Allow => {
                    let outcome = pick_permission_option(&options, true, None);
                    return self
                        .transport
                        .send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                        .await;
                }
                crate::policy::Decision::Deny { message } => {
                    let tool = shown["name"]
                        .as_str()
                        .or_else(|| known["title"].as_str())
                        .unwrap_or("unknown");
                    emit_policy_denied(&mut self.emit, tool, message);
                    let outcome = pick_permission_option(&options, false, None);
                    return self
                        .transport
                        .send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                        .await;
                }
                crate::policy::Decision::Ask => {}
            }
        }
        self.turn.detached_idle = None;
        let input = &known["rawInput"];
        let asked = crate::state::id();
        let warning = options
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|option| option["_meta"]["agy.security.warning"].as_str())
            .map(str::to_owned);
        let actions: Vec<Value> = if question {
            options
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    let id = option["optionId"].as_str()?;
                    Some(json!({"id":id,"label":option["name"].as_str().unwrap_or(id),"behavior":"allow"}))
                })
                .collect()
        } else {
            permission_actions(&options)
        };
        let mut description = known["title"].as_str().unwrap_or_default().to_owned();
        if let Some(label) = child_label.as_deref().filter(|s| !s.is_empty())
            && !description.starts_with(&format!("[{label}]"))
        {
            description = if description.is_empty() {
                format!("[{label}]")
            } else {
                format!("[{label}] {description}")
            };
        }
        if let Some(warn) = warning.as_deref() {
            description = format!("{description}\n\n⚠ {warn}");
        }
        let mut payload = json!({
            "id": asked,
            "provider": "antigravity",
            "name": shown["name"],
            "kind": if question { "question" } else { "tool" },
            "input": if input.is_object() && !question { input.clone() } else { json!({"description": description}) },
            "detail": shown["detail"],
            "actions": actions,
        });
        if let Some(warn) = warning {
            payload["warning"] = json!(warn);
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            asked,
            Ask::Permission {
                request: request.clone(),
                options,
            },
        );
        Ok(())
    }

    pub(super) fn update(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk") => {
                let message = update["messageId"].as_str().map(str::to_owned);
                if message.is_some() && message != self.turn.message {
                    self.turn.flush_pending_warning(&mut self.emit);
                    self.turn.fresh = true;
                    self.turn.message = message;
                }
                if let Some(text) = update["content"]["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                {
                    self.wake_if_detached();
                    self.tools.promote_running_background(false, &mut self.emit);
                    if let Some(buf) = self.turn.pending_warning.as_mut() {
                        buf.push_str(text);
                        if buf.contains('\n') || buf.chars().count() > 300 {
                            self.turn.flush_pending_warning(&mut self.emit);
                        }
                    } else if ((self.turn.fresh || !self.turn.spoke)
                        && text.trim_start().starts_with('⚠')
                        && !text.contains('\n')
                        && text.chars().count() <= 300)
                        || synthetic_network_warning(text).is_some()
                    {
                        self.turn.pending_warning = Some(text.to_owned());
                    } else {
                        self.turn.reply(&mut self.emit, text);
                    }
                    self.schedule_detached_idle(DETACHED_QUIET);
                }
            }
            Some("agent_thought_chunk") => {
                let Some(text) = update["content"]["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                else {
                    return;
                };
                self.turn.flush_pending_warning(&mut self.emit);
                self.wake_if_detached();
                self.tools.promote_running_background(false, &mut self.emit);
                self.turn.fresh = true;
                self.turn
                    .item(&mut self.emit, json!({"type":"reasoning","text":text}));
                self.schedule_detached_idle(DETACHED_TOOL_WAIT);
            }
            Some(kind @ ("tool_call" | "tool_call_update")) => {
                let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
                    return;
                };
                if let Some(child_cid) =
                    forwarded_child_tool_session_id(&id, self.transport.session.as_deref())
                {
                    let child_cid = child_cid.to_owned();
                    let entry = self
                        .tools
                        .child_calls
                        .entry(id.clone())
                        .or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *entry = json!({});
                    }
                    merge_call_update(entry, update);
                    if is_terminal_call_status(entry["status"].as_str()) {
                        self.tools.child_calls.remove(&id);
                    }
                    self.subagents.note_forwarded_child_activity(
                        &child_cid,
                        !self.turn.busy,
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                    return;
                }
                self.turn.flush_pending_warning(&mut self.emit);
                let is_new = kind == "tool_call" && !self.tools.calls.contains_key(&id);
                if is_new {
                    self.wake_if_detached();
                }
                let done = {
                    let call = self
                        .tools
                        .calls
                        .entry(id.clone())
                        .or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *call = json!({});
                    }
                    merge_call_update(call, update);
                    is_terminal_call_status(call["status"].as_str())
                };
                let call_snapshot = if done {
                    self.tools.calls.remove(&id).unwrap_or(Value::Null)
                } else {
                    self.tools.calls[&id].clone()
                };
                let title = call_snapshot["title"].as_str().unwrap_or_default();
                if done {
                    self.tools.call_order.retain(|existing| existing != &id);
                    self.tools.untrack_background(&id, &mut self.emit);
                } else {
                    if !title.ends_with("update_steps")
                        && !self.tools.call_order.iter().any(|existing| existing == &id)
                    {
                        self.tools.call_order.push(id.clone());
                    }
                    if self.tools.background.iter().any(|existing| existing == &id) {
                        self.tools.emit_background(&mut self.emit);
                    } else if is_daemon_execute(&call_snapshot)
                        || is_schedule_call(&call_snapshot)
                        || call_mentions_background_task(&call_snapshot)
                    {
                        self.tools.track_background(&id, &mut self.emit);
                    }
                }
                if self.turn.detached {
                    if done {
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                    } else if !title.ends_with("update_steps") {
                        self.turn.detached_idle = None;
                    }
                }
                if title.ends_with("update_steps") {
                    if let Some(steps) = call_snapshot["rawInput"]["steps"].as_array() {
                        let items: Vec<_> = steps
                            .iter()
                            .map(|step| todo_item(&step["title"], step["status"].as_str()))
                            .collect();
                        self.turn.todo(&mut self.emit, items);
                    }
                    return;
                }
                if is_ask_question(&call_snapshot) {
                    if done {
                        if self.tools.pending_question_call.as_deref() == Some(id.as_str()) {
                            self.tools.pending_question_call = None;
                        }
                    } else {
                        self.tools.pending_question_call = Some(id.clone());
                    }
                    let summary = call_snapshot["rawInput"]["questions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|q| q["question"].as_str().map(str::trim))
                        .filter(|q| !q.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let status = match call_snapshot["status"].as_str() {
                        Some("completed") => "completed",
                        Some("failed") => "failed",
                        Some("cancelled" | "canceled") => "canceled",
                        _ => "running",
                    };
                    let shown = tool(
                        &id,
                        "Ask question",
                        status,
                        json!({"type":"plain_text","text":summary}),
                        None,
                    );
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_invoke_subagent_call(&call_snapshot) {
                    let shown = self.subagents.handle_invoke_subagent(
                        &id,
                        &call_snapshot,
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_swarm_call(&call_snapshot) {
                    let shown = self.subagents.handle_swarm(
                        &id,
                        &call_snapshot,
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_post_message_call(&call_snapshot) {
                    let shown = self.subagents.handle_swarm_board_tool(
                        &id,
                        &call_snapshot,
                        "post_message",
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_read_board_call(&call_snapshot) {
                    let shown = self.subagents.handle_swarm_board_tool(
                        &id,
                        &call_snapshot,
                        "read_board",
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_swarm_wait_call(&call_snapshot) {
                    let shown = self.subagents.handle_swarm_board_tool(
                        &id,
                        &call_snapshot,
                        "swarm_wait",
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_run_workflow_call(&call_snapshot) {
                    let shown = handle_run_workflow(&id, &call_snapshot);
                    self.turn.fresh = true;
                    self.turn.item(&mut self.emit, shown);
                    return;
                }
                if is_manage_subagents_call(&call_snapshot) {
                    self.subagents.handle_manage_subagents(
                        &call_snapshot,
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                } else if is_send_message_call(&call_snapshot) {
                    self.subagents.handle_send_message(
                        &call_snapshot,
                        &self.start.settings,
                        self.transport.session.as_deref(),
                        &mut self.emit,
                    );
                }
                let shown = row(&id, &call_snapshot);
                self.turn.fresh = true;
                self.turn.item(&mut self.emit, shown);
            }
            Some("available_commands_update") => {
                if let Some(list) = acp_commands(update) {
                    self.compaction.set(&list);
                    (self.emit)(Event::SessionCommands(Some(list)));
                }
            }
            Some("compaction_update" | "compaction_summary_chunk") if self.choices.ready => {
                if let Some(item) = self.compaction.update(update) {
                    self.turn.item(&mut self.emit, item);
                }
            }
            Some("plan") => {
                let items: Vec<_> = update["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| todo_item(&entry["content"], entry["status"].as_str()))
                    .collect();
                self.turn.todo(&mut self.emit, items);
            }
            Some("current_mode_update") => {
                if let Some(mode) = update["currentModeId"].as_str() {
                    self.choices.agent_mode = mode.to_owned();
                    if self.choices.ready
                        && self.start.access_policy != AccessPolicy::ReadOnly
                        && let Some(next) =
                            host_mode_for_agent_update(&self.start.mode, mode, &self.choices.modes)
                    {
                        self.start.sync_mode(&next);
                        (self.emit)(Event::Mode(next));
                    }
                }
            }
            Some("config_option_update") => {
                let model = Choice::of(update, "model");
                let thinking = Choice::of(update, "thought_level");
                if model.is_some() || thinking.is_some() {
                    let changed = (model.is_some(), thinking.is_some());
                    self.apply_choices(model, thinking);
                    if self.choices.ready && !self.choices.choices_pending {
                        self.report_choices(changed.0, changed.1);
                    }
                }
                if let Some(mode) = Choice::of(update, "mode") {
                    self.choices.modes = mode.values.iter().map(|(id, _)| id.clone()).collect();
                    let current = mode.current.clone();
                    self.choices.agent_mode = current.clone();
                    self.choices.mode = Some(mode);
                    if self.choices.ready
                        && self.start.access_policy != AccessPolicy::ReadOnly
                        && let Some(next) = host_mode_for_agent_update(
                            &self.start.mode,
                            &current,
                            &self.choices.modes,
                        )
                    {
                        self.start.sync_mode(&next);
                        (self.emit)(Event::Mode(next));
                    }
                }
            }
            Some("session_info_update") => {
                if let Some(title) = update["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    (self.emit)(Event::Title(title.to_owned()));
                }
            }
            Some("usage_update") => {
                (self.emit)(Event::Usage(json!({
                    "contextWindowUsedTokens": update["used"],
                    "contextWindowMaxTokens": update["size"],
                })));
                self.schedule_detached_idle(DETACHED_SETTLE);
            }
            _ => {}
        }
    }
}
