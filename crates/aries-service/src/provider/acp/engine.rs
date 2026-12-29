use super::super::{
    AccessPolicy, Command, Emit, Event, FailureKind, IDLE, Outcome, Process, Start, compaction,
    runtime::{
        rpc::{JsonRpc, RpcError},
        turn::{SessionCore, emit_policy_denied},
    },
};
use super::wire;
use serde_json::{Value, json};
use std::{collections::HashMap, io};
use tokio::sync::mpsc::UnboundedReceiver;

pub(crate) enum Sent {
    Prompt,
    Suggestion(u64),
    Other,
}

pub(crate) enum AcpAsk<E> {
    Permission { request: Value, options: Value },
    Custom { request: Value, extra: E },
}

pub(crate) enum ToolAction {
    Skip,
    Emit(Value),
    Row(Value),
}

pub(crate) struct AcpCtx<'a> {
    pub(crate) start: &'a mut Start,
    pub(crate) experiments: &'a crate::experiments::LiveExperiments,
    pub(crate) outdated: &'a crate::models::watch::Outdated,
    pub(crate) emit: &'a mut Emit,
    pub(crate) rpc: &'a mut JsonRpc<Sent>,
    pub(crate) core: &'a mut SessionCore,
    pub(crate) session: &'a mut Option<String>,
    pub(crate) modes: &'a mut Vec<String>,
    pub(crate) images: &'a mut bool,
    pub(crate) pending_context_prefix: &'a mut Option<String>,
    pub(crate) compaction: &'a mut compaction::AcpCommands,
}

impl AcpCtx<'_> {
    pub(crate) async fn call_acp(
        &mut self,
        method: &str,
        params: Value,
        cli_name: &str,
    ) -> io::Result<Result<Value, RpcError>> {
        if matches!(
            method,
            "session/load" | "session/new" | "session/fork" | "session/resume"
        ) {
            self.compaction.reset(self.emit);
        }
        let compaction = &mut *self.compaction;
        let emit = &mut *self.emit;
        self.rpc
            .call_with(method, params, cli_name, |message| {
                if message["method"] == "session/update" {
                    let update = &message["params"]["update"];
                    if update["sessionUpdate"] == "available_commands_update"
                        && let Some(list) = wire::normalize_commands(update, &[])
                    {
                        compaction.set(&list);
                        emit(Event::SessionCommands(Some(list)));
                    }
                }
            })
            .await
    }

    pub(crate) async fn set_mode_if_supported(&mut self, mode: &str) -> io::Result<()> {
        if self.session.is_none() || !self.modes.iter().any(|available| available == mode) {
            return Ok(());
        }
        let params = json!({"sessionId": self.session, "modeId": mode});
        self.rpc
            .request("session/set_mode", params, Sent::Other)
            .await
            .map(drop)
    }

    pub(crate) fn finalize_session(
        &mut self,
        session: String,
        context_mode: Option<&str>,
        pending_prefix: Option<String>,
        modes: Vec<String>,
    ) {
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        *self.pending_context_prefix = pending_prefix;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        *self.modes = modes;
        if self.start.session.as_deref() != Some(session.as_str()) {
            self.start.session = Some(session.clone());
            (self.emit)(Event::Session(session.clone()));
        }
        *self.session = Some(session);
    }

    pub(crate) fn publish_models(&mut self, remember: impl FnOnce(&Value) -> bool) {
        if !self.outdated.get()
            && self.rpc.process().is_some_and(Process::current)
            && remember(&self.start.settings)
        {
            (self.emit)(Event::ProviderModels);
        }
    }
}

pub(crate) trait AcpHooks {
    type AskExtra;
    const CLI_NAME: &'static str;

    async fn open(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()>;

    fn on_close(&mut self) {}

    async fn before_prompt(&mut self, _ctx: &mut AcpCtx<'_>) -> io::Result<()> {
        Ok(())
    }

    async fn on_mode(&mut self, _mode: &str, _ctx: &mut AcpCtx<'_>) -> io::Result<bool> {
        Ok(false)
    }

    fn restart_on_model_change(&self) -> bool {
        false
    }

    async fn on_server_request(
        &mut self,
        _method: &str,
        _request: &Value,
        _params: &Value,
        _ctx: &mut AcpCtx<'_>,
        _asks: &mut HashMap<String, AcpAsk<Self::AskExtra>>,
    ) -> io::Result<bool> {
        Ok(false)
    }

    async fn on_answer_custom(
        &mut self,
        _id: String,
        _request: Value,
        _extra: Self::AskExtra,
        _response: &Value,
        _ctx: &mut AcpCtx<'_>,
    ) -> io::Result<()> {
        Ok(())
    }

    fn cancel_custom_result(_extra: &Self::AskExtra) -> Value {
        json!({"outcome": "cancelled"})
    }

    fn tidy_permission_call(&self, call: Value) -> Value {
        call
    }

    fn handle_tool_update(
        &mut self,
        _kind: &str,
        _id: &str,
        call: &Value,
        _ctx: &mut AcpCtx<'_>,
    ) -> ToolAction {
        ToolAction::Row(call.clone())
    }

    fn on_thought(&mut self, _text: &str, _ctx: &mut AcpCtx<'_>) -> bool {
        false
    }

    fn on_update(&mut self, _kind: &str, _update: &Value, _ctx: &mut AcpCtx<'_>) -> bool {
        false
    }

    fn classify_prompt_error(&self, _code: i64, error: &str) -> Outcome {
        Outcome::failed(error)
    }

    fn on_prompt_result(&mut self, _message: &Value, _ctx: &mut AcpCtx<'_>) {}

    async fn on_prompt_finished(
        &mut self,
        _message: &Value,
        _can_suggest: bool,
        _ctx: &mut AcpCtx<'_>,
    ) -> io::Result<()> {
        Ok(())
    }
}

struct EngineState {
    experiments: crate::experiments::LiveExperiments,
    start: Start,
    outdated: crate::models::watch::Outdated,
    emit: Emit,
    rpc: JsonRpc<Sent>,
    core: SessionCore,
    session: Option<String>,
    modes: Vec<String>,
    images: bool,
    pending_context_prefix: Option<String>,
    compaction: compaction::AcpCommands,
}

impl EngineState {
    fn ctx(&mut self) -> AcpCtx<'_> {
        AcpCtx {
            start: &mut self.start,
            experiments: &self.experiments,
            outdated: &self.outdated,
            emit: &mut self.emit,
            rpc: &mut self.rpc,
            core: &mut self.core,
            session: &mut self.session,
            modes: &mut self.modes,
            images: &mut self.images,
            pending_context_prefix: &mut self.pending_context_prefix,
            compaction: &mut self.compaction,
        }
    }
}

pub(crate) struct AcpEngine<H: AcpHooks> {
    hooks: H,
    state: EngineState,
    held: Vec<Value>,
    asks: HashMap<String, AcpAsk<H::AskExtra>>,
    calls: HashMap<String, Value>,
    message: Option<String>,
}

impl<H: AcpHooks> AcpEngine<H> {
    pub(crate) async fn run(
        start: Start,
        experiments: crate::experiments::LiveExperiments,
        mut inbox: UnboundedReceiver<Command>,
        emit: Emit,
        outdated: crate::models::watch::Outdated,
        hooks: H,
    ) {
        let session = start.session.clone();
        let mut engine = Self {
            hooks,
            state: EngineState {
                experiments,
                start,
                outdated,
                emit,
                rpc: JsonRpc::new(),
                core: SessionCore::new(),
                session,
                modes: Vec::new(),
                images: true,
                pending_context_prefix: None,
                compaction: Default::default(),
            },
            held: Vec::new(),
            asks: HashMap::new(),
            calls: HashMap::new(),
            message: None,
        };
        loop {
            tokio::select! {
                command = inbox.recv() => {
                    let Some(command) = command else { break };
                    if let Err(error) = engine.command(command).await {
                        engine.handle_error(error).await;
                    }
                }
                line = engine.state.rpc.next_line() => match line {
                    Some(line) => {
                        if let Err(error) = engine.read(&line).await {
                            engine.handle_error(error).await;
                        }
                    }
                    None => engine.stopped().await,
                },
                _ = tokio::time::sleep(IDLE), if engine.state.rpc.is_alive() && !engine.state.core.busy => engine.close(),
            }
        }
    }

    async fn handle_error(&mut self, error: io::Error) {
        if error.kind() == io::ErrorKind::BrokenPipe && self.state.rpc.is_alive() {
            if self.state.core.busy {
                self.stopped().await;
            } else if let Some(process) = self.state.rpc.take_process() {
                let why = process.ended().await;
                self.fail(format!("{} stopped ({why})", H::CLI_NAME));
            } else {
                self.fail(error.to_string());
            }
        } else {
            self.fail(error.to_string());
        }
    }

    fn close(&mut self) {
        self.state.rpc.reset();
        self.calls.clear();
        self.state.core.restart = false;
        self.hooks.on_close();
        self.state.compaction.reset(&mut self.state.emit);
    }

    fn begin(&mut self) {
        self.state
            .rpc
            .retain_sent(|_, sent| !matches!(sent, Sent::Suggestion(_)));
        self.state.core.begin(&mut self.state.emit);
        self.message = None;
    }

    fn idle(&mut self) {
        if !self
            .state
            .core
            .finish_idle(&mut self.state.emit, &mut self.asks)
        {
            return;
        }
        self.calls.clear();
        if self.state.core.restart {
            self.close();
        }
    }

    fn fail(&mut self, error: String) {
        self.close();
        self.held.clear();
        self.state.core.busy = true;
        self.state.core.outcome = Outcome::failed(error);
        self.idle();
    }

    async fn stopped(&mut self) {
        let Some(process) = self.state.rpc.take_process() else {
            return;
        };
        let why = process.ended().await;
        self.close();
        if self.state.core.busy {
            self.held.clear();
            self.state.core.outcome = self.state.core.outcome_on_stop(H::CLI_NAME, &why);
            self.idle();
        }
    }

    async fn prompt(&mut self, mut prompt: Value) -> io::Result<()> {
        if !self.state.rpc.is_alive() {
            let mut ctx = self.state.ctx();
            self.hooks.open(&mut ctx).await?;
        }
        if let Some(prefix) = self.state.pending_context_prefix.take()
            && let Some(parts) = prompt.as_array_mut()
        {
            parts.insert(0, json!({"type": "text", "text": prefix}));
        }
        {
            let mut ctx = self.state.ctx();
            self.hooks.before_prompt(&mut ctx).await?;
        }
        if !self.state.images
            && let Some(parts) = prompt.as_array_mut()
        {
            for part in parts.iter_mut().filter(|part| part["type"] == "image") {
                *part = json!({
                    "type": "text",
                    "text": "[A picture was attached here, but the model this session is on does not take pictures: say so if it matters.]",
                });
            }
        }
        self.begin();
        if self.state.compaction.requested(&prompt) {
            self.state
                .core
                .item(&mut self.state.emit, compaction::manual());
        }
        let params = json!({"sessionId": self.state.session, "prompt": prompt});
        self.state
            .rpc
            .request("session/prompt", params, Sent::Prompt)
            .await
            .map(drop)
    }

    async fn command(&mut self, command: Command) -> io::Result<()> {
        match command {
            Command::KeepAlive => Ok(()),
            Command::Prompt { text, images, .. } => {
                let prompt = wire::build_prompt_blocks(&text, &images)?;
                if self.state.core.busy {
                    self.held.push(prompt);
                    return Ok(());
                }
                self.prompt(prompt).await
            }
            Command::Interrupt => {
                if !self.state.core.busy {
                    return Ok(());
                }
                self.state.core.stopping = true;
                self.held.clear();
                for (id, ask) in std::mem::take(&mut self.asks) {
                    (self.state.emit)(Event::Settled(id));
                    let (request, result) = match ask {
                        AcpAsk::Permission { request, .. } => {
                            (request, json!({"outcome": {"outcome": "cancelled"}}))
                        }
                        AcpAsk::Custom { request, extra } => {
                            (request, H::cancel_custom_result(&extra))
                        }
                    };
                    self.state.rpc.respond(&request, result).await?;
                }
                let session = self.state.session.clone();
                self.state
                    .rpc
                    .notify("session/cancel", json!({"sessionId": session}))
                    .await
            }
            Command::Answer { id, response } => {
                let Some(ask) = self.asks.remove(&id) else {
                    return Ok(());
                };
                match ask {
                    AcpAsk::Custom { request, extra } => {
                        let mut ctx = self.state.ctx();
                        self.hooks
                            .on_answer_custom(id, request, extra, &response, &mut ctx)
                            .await
                    }
                    AcpAsk::Permission { request, options } => {
                        let allowed = response["behavior"] == "allow";
                        let outcome = wire::pick_permission_option(
                            &options,
                            allowed,
                            response["selectedActionId"].as_str(),
                        );
                        (self.state.emit)(Event::Settled(id));
                        self.state
                            .rpc
                            .respond(&request, json!({"outcome": outcome}))
                            .await
                    }
                }
            }
            Command::Mode(mode) => {
                self.state.start.sync_mode(&mode);
                (self.state.emit)(Event::Mode(mode.clone()));
                if self.state.rpc.is_alive() {
                    let handled = {
                        let mut ctx = self.state.ctx();
                        self.hooks.on_mode(&mode, &mut ctx).await?
                    };
                    if !handled {
                        let mut ctx = self.state.ctx();
                        ctx.set_mode_if_supported(&mode).await?;
                    }
                    if self.state.core.restart && !self.state.core.busy {
                        self.close();
                    }
                }
                Ok(())
            }
            Command::Model(model) => {
                self.state.start.model = model;
                if !self.hooks.restart_on_model_change() {
                    return Ok(());
                }
                if self.state.core.busy {
                    self.state.core.restart = true;
                } else {
                    self.close();
                }
                Ok(())
            }
            Command::Thinking(thinking) => {
                self.state.start.thinking = thinking;
                Ok(())
            }
            Command::StopTask(_) => Ok(()),
            Command::Rewind { .. } => {
                let message = format!("{} cannot go back in a conversation from here", H::CLI_NAME);
                (self.state.emit)(Event::Rewound(Err(message)));
                Ok(())
            }
        }
    }

    async fn read(&mut self, line: &str) -> io::Result<()> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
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
                    .and_then(|id| self.state.rpc.take_sent(id))
                else {
                    return Ok(());
                };
                if let Sent::Suggestion(generation) = sent {
                    let result = &message["result"];
                    if !self.state.core.busy
                        && self.state.experiments.should_predict()
                        && result["generation"] == generation
                        && let Some(text) = crate::experiments::draft(&result["suggestion"])
                    {
                        (self.state.emit)(Event::Suggestion(text));
                    }
                    return Ok(());
                }
                let Sent::Prompt = sent else { return Ok(()) };
                {
                    let mut ctx = self.state.ctx();
                    self.hooks.on_prompt_result(&message, &mut ctx);
                }
                let error = message["error"]["data"]
                    .as_str()
                    .filter(|said| !said.trim().is_empty())
                    .or_else(|| message["error"]["message"].as_str());
                let code = message["error"]["code"].as_i64().unwrap_or_default();
                self.state.core.outcome = match (error, message["result"]["stopReason"].as_str()) {
                    (Some(error), _) => self.hooks.classify_prompt_error(code, error),
                    (None, Some("cancelled")) => Outcome::Canceled,
                    (None, Some("refusal")) => Outcome::failed_with(
                        FailureKind::RateLimited,
                        format!("{} refused to go on", H::CLI_NAME),
                    ),
                    _ if self.state.core.stopping => Outcome::Canceled,
                    _ => std::mem::replace(&mut self.state.core.outcome, Outcome::Completed),
                };
                let can_suggest = self.state.core.busy
                    && self.state.core.spoke
                    && !self.state.core.restart
                    && !self.state.core.stopping
                    && self.held.is_empty()
                    && matches!(self.state.core.outcome, Outcome::Completed)
                    && message["result"]["stopReason"] == "end_turn";
                self.idle();
                {
                    let mut ctx = self.state.ctx();
                    self.hooks
                        .on_prompt_finished(&message, can_suggest, &mut ctx)
                        .await?;
                }
                if !self.held.is_empty() {
                    let next = self.held.remove(0);
                    self.prompt(next).await?;
                }
                Ok(())
            }
        }
    }

    async fn asked(&mut self, method: &str, request: &Value, params: &Value) -> io::Result<()> {
        let handled = {
            let mut ctx = self.state.ctx();
            self.hooks
                .on_server_request(method, request, params, &mut ctx, &mut self.asks)
                .await?
        };
        if handled {
            return Ok(());
        }
        if method != "session/request_permission" {
            return self
                .state
                .rpc
                .refuse_unsupported(request, "Not supported by this host")
                .await;
        }
        let call = &params["toolCall"];
        let id = call["toolCallId"].as_str().unwrap_or_default();
        let mut known = self.calls.get(id).cloned().unwrap_or_else(|| json!({}));
        wire::merge_call_update(&mut known, call);
        let known = self.hooks.tidy_permission_call(known);
        let shown = wire::row(id, &known);
        match wire::evaluate_acp(&self.state.start, &known, &shown, false) {
            crate::policy::Decision::Allow => {
                let outcome = wire::pick_permission_option(&params["options"], true, None);
                return self
                    .state
                    .rpc
                    .respond(request, json!({"outcome": outcome}))
                    .await;
            }
            crate::policy::Decision::Deny { message } => {
                let tool = shown["name"]
                    .as_str()
                    .or_else(|| known["title"].as_str())
                    .unwrap_or("unknown");
                emit_policy_denied(&mut self.state.emit, tool, message);
                let outcome = wire::pick_permission_option(&params["options"], false, None);
                return self
                    .state
                    .rpc
                    .respond(request, json!({"outcome": outcome}))
                    .await;
            }
            crate::policy::Decision::Ask => {}
        }
        let input = &known["rawInput"];
        let asked = crate::state::id();
        let actions = wire::permission_actions(&params["options"]);
        (self.state.emit)(Event::Asked(json!({
            "id": asked,
            "provider": self.state.start.family,
            "name": shown["name"],
            "kind": "tool",
            "input": if input.is_object() {
                input.clone()
            } else {
                json!({"description": known["title"]})
            },
            "detail": shown["detail"],
            "actions": actions,
        })));
        self.asks.insert(
            asked,
            AcpAsk::Permission {
                request: request.clone(),
                options: params["options"].clone(),
            },
        );
        Ok(())
    }

    fn update(&mut self, update: &Value) {
        let Some(kind) = update["sessionUpdate"].as_str() else {
            return;
        };
        {
            let mut ctx = self.state.ctx();
            if self.hooks.on_update(kind, update, &mut ctx) {
                return;
            }
        }
        match kind {
            "agent_message_chunk" => {
                let message = update["messageId"].as_str().map(str::to_owned);
                if message.is_some() && message != self.message {
                    self.state.core.fresh = true;
                    self.message = message;
                }
                if let Some(text) = update["content"]["text"].as_str() {
                    self.state.core.reply(&mut self.state.emit, text);
                }
            }
            "agent_thought_chunk" => {
                let Some(text) = update["content"]["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                else {
                    return;
                };
                let handled = {
                    let mut ctx = self.state.ctx();
                    self.hooks.on_thought(text, &mut ctx)
                };
                if handled {
                    return;
                }
                self.state.core.fresh = true;
                self.state.core.item(
                    &mut self.state.emit,
                    json!({"type": "reasoning", "text": text}),
                );
            }
            "tool_call" | "tool_call_update" => {
                let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
                    return;
                };
                let terminal = {
                    let call = self.calls.entry(id.clone()).or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *call = json!({});
                    }
                    wire::merge_call_update(call, update);
                    matches!(
                        call["status"].as_str(),
                        Some("completed" | "failed" | "cancelled" | "canceled")
                    )
                };
                let owned_call = if terminal {
                    self.calls.remove(&id)
                } else {
                    None
                };
                let call = owned_call.as_ref().unwrap_or_else(|| &self.calls[&id]);
                let action = {
                    let mut ctx = self.state.ctx();
                    self.hooks.handle_tool_update(kind, &id, call, &mut ctx)
                };
                match action {
                    ToolAction::Skip => {}
                    ToolAction::Emit(item) => {
                        self.state.core.fresh = true;
                        self.state.core.item(&mut self.state.emit, item);
                    }
                    ToolAction::Row(normalized) => {
                        self.state.core.fresh = true;
                        self.state
                            .core
                            .item(&mut self.state.emit, wire::row(&id, &normalized));
                    }
                }
            }
            "plan" => {
                let items: Vec<_> = update["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| {
                        let status = entry["status"].as_str();
                        json!({
                            "text": entry["content"],
                            "completed": status == Some("completed"),
                            "status": status.unwrap_or("pending"),
                        })
                    })
                    .collect();
                self.state.core.item(
                    &mut self.state.emit,
                    json!({"type": "todo", "items": items, "tasks": true}),
                );
            }
            "available_commands_update" => {
                if let Some(list) = wire::normalize_commands(update, &[]) {
                    self.state.compaction.set(&list);
                    (self.state.emit)(Event::SessionCommands(Some(list)));
                }
            }
            "compaction_update" | "compaction_summary_chunk" => {
                if let Some(item) = self.state.compaction.update(update) {
                    self.state.core.item(&mut self.state.emit, item);
                }
            }
            "current_mode_update" => {
                if self.state.start.access_policy == AccessPolicy::ReadOnly {
                    return;
                }
                if let Some(mode) = update["currentModeId"].as_str() {
                    self.state.start.sync_mode(mode);
                    (self.state.emit)(Event::Mode(mode.to_owned()));
                }
            }
            "usage_update" => {
                (self.state.emit)(Event::Usage(json!({
                    "contextWindowUsedTokens": update["used"],
                    "contextWindowMaxTokens": update["size"],
                })));
            }
            _ => {}
        }
    }
}
