use super::super::{
    AccessPolicy, Command, Emit, Event, FailureKind, IDLE, Outcome, Piece, Process, Start,
    auto_resolve_at, compaction, diff::clip, earlier_conversation_handoff, elicitation,
    emit_policy_denied, evaluate_asked, image, line, pieces, retry_item,
    runtime::turn::SessionCore, send, tool,
};
use super::cli::{build_cli_args, claude_isolated_ro_guarded, effective_cli_mode};
use super::protocol::{
    EARLY_CALLS, answered_named, answers, detail, elicitation_params, granted_key, said,
};
use super::tasks::TaskTracker;
use super::with_skills_marked;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io,
    time::Duration,
};
use tokio::sync::mpsc::UnboundedReceiver;

const UNHEARD_WAIT: Duration = Duration::from_secs(2);

struct Ask {
    request: String,
    tool: String,
    input: Value,
    suggestions: Value,
    elicitation: Option<Value>,
}

struct Call {
    name: String,
    input: Value,
    within: Option<String>,
}

struct Claude {
    experiments: crate::experiments::LiveExperiments,
    start: Start,
    emit: Emit,
    process: Option<Process>,
    core: SessionCore,
    tasks: TaskTracker,
    states: bool,
    unheard: Vec<(String, Value)>,
    recheck: Option<tokio::time::Instant>,
    calls: HashMap<String, Call>,
    wordy: HashSet<String>,
    rewinding: Option<(String, String, bool)>,
    introduced: Option<String>,
    titling: Option<String>,
    titled: bool,
    streamed: HashSet<String>,
    asks: HashMap<String, Ask>,
    granted: HashSet<(String, String)>,
    sent: Option<Value>,
    renewed: bool,
    limited: Option<i64>,
    compacting: bool,
    requests: u64,
    model: String,
    context: u64,
    spent: f64,
}

pub async fn run(
    start: Start,
    experiments: crate::experiments::LiveExperiments,
    mut inbox: UnboundedReceiver<Command>,
    emit: Emit,
) {
    let mut claude = Claude {
        experiments,
        start,
        emit,
        process: None,
        core: SessionCore::new(),
        tasks: TaskTracker::new(),
        states: false,
        unheard: Vec::new(),
        recheck: None,
        calls: HashMap::new(),
        wordy: HashSet::new(),
        introduced: None,
        titling: None,
        titled: false,
        rewinding: None,
        streamed: HashSet::new(),
        asks: HashMap::new(),
        granted: HashSet::new(),
        sent: None,
        renewed: false,
        limited: None,
        compacting: false,
        requests: 0,
        model: String::new(),
        context: 0,
        spent: 0.0,
    };
    loop {
        tokio::select! {
            command = inbox.recv() => {
                let Some(command) = command else { break };
                match claude.command(command).await {
                    Err(error) if error.kind() == io::ErrorKind::BrokenPipe && claude.process.is_some() => {
                        claude.core.busy = true;
                        claude.stopped().await;
                    }
                    Err(error) => claude.fail(error.to_string()),
                    Ok(()) => {}
                }
            }
            raw = line(&mut claude.process) => match raw {
                Some(raw) => {
                    if let Err(error) = claude.read(&raw).await {
                        claude.fail(error.to_string());
                    }
                }
                None => claude.stopped().await,
            },
            _ = tokio::time::sleep_until(claude.recheck.unwrap_or_else(tokio::time::Instant::now)), if claude.recheck.is_some() => {
                if let Err(error) = claude.send_unheard().await {
                    claude.fail(error.to_string());
                }
            }
            _ = tokio::time::sleep(IDLE), if claude.process.is_some()
                && !claude.core.busy
                && claude.recheck.is_none()
                && !claude.tasks.has_background() => claude.close(),
        }
    }
}

impl Claude {
    fn item(&mut self, item: Value) {
        self.core.item(&mut self.emit, item);
    }

    fn reply(&mut self, text: &str) {
        self.core.reply(&mut self.emit, text);
    }

    async fn send(&mut self, message: Value) -> io::Result<()> {
        send(&mut self.process, &message).await
    }

    async fn control(&mut self, request: Value) -> io::Result<()> {
        self.requests += 1;
        let id = format!("aries-{}", self.requests);
        self.send(json!({"type":"control_request","request_id":id,"request":request}))
            .await
    }

    fn cut(&mut self, message: &str) -> Result<(), String> {
        let session = self
            .start
            .session
            .clone()
            .ok_or("This conversation has not started")?;
        self.close();
        let fresh = crate::history::cut(&self.start.settings, &session, message)?;
        self.context = 0;
        self.start.session = fresh.clone();
        (self.emit)(Event::Session(fresh.unwrap_or_default()));
        Ok(())
    }

    fn lost(&self, event: &Value) -> bool {
        let said = event["result"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| event["errors"].to_string());
        event["is_error"] == true
            && !self.renewed
            && self.sent.is_some()
            && said.contains("No conversation found with session ID")
    }

    async fn renew(&mut self) -> io::Result<()> {
        let was_fork = self.start.fork_from.take().is_some();
        self.renewed = true;
        self.close();
        self.context = 0;
        self.start.session = None;
        (self.emit)(Event::Session(String::new()));
        let Some(mut message) = self.sent.clone() else {
            return Ok(());
        };
        if was_fork {
            message["session_id"] = json!("");
            self.open().await?;
            return self.send(message).await;
        }
        let earlier = earlier_conversation_handoff(self.start.record.as_deref(), 60_000);
        self.item(json!({"type":"notification","message": if earlier.is_some() {
            "Claude Code no longer has this conversation's record: it goes on in a new session, told what was said before."
        } else {
            "Claude Code no longer has this conversation's record: it goes on in a new session, without what was said before."
        }}));
        if let Some(earlier) = earlier {
            let content = &mut message["message"]["content"];
            if let Some(text) = content.as_str() {
                *content = json!([{"type":"text","text":text}]);
            }
            if let Some(content) = content.as_array_mut() {
                content.insert(0, json!({"type":"text","text":earlier}));
            }
        }
        message["session_id"] = json!("");
        self.open().await?;
        self.send(message).await
    }

    fn close(&mut self) {
        self.process = None;
        self.start.cost += self.spent;
        self.spent = 0.0;
        self.calls.clear();
        self.tasks.clear_on_close(&mut self.emit);
        self.wordy.clear();
        self.streamed.clear();
        self.core.restart = false;
    }

    async fn open(&mut self) -> io::Result<()> {
        if self.process.is_some() {
            return Ok(());
        }
        let args = build_cli_args(&self.start);
        let mut env = vec![
            ("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS", "1"),
            ("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "true"),
        ];
        env.extend(
            self.start
                .env
                .iter()
                .map(|(name, value)| (name.as_str(), value.as_str())),
        );
        self.process = Some(Process::spawn(
            "claude",
            &self.start.settings,
            &self.start.cwd,
            &args,
            &env,
        )?);
        self.states = false;
        self.titled = false;
        self.introduced = Some(format!("aries-{}", self.requests + 1));
        let suggestions = self.experiments.settings.get().suggestions;
        self.control(json!({"subtype":"initialize","promptSuggestions":suggestions}))
            .await
    }

    async fn send_unheard(&mut self) -> io::Result<()> {
        self.recheck = None;
        if self.core.busy || self.unheard.is_empty() {
            return Ok(());
        }
        let unheard = std::mem::take(&mut self.unheard);
        self.open().await?;
        self.begin();
        for (_, mut message) in unheard {
            message["session_id"] = json!(self.start.session.clone().unwrap_or_default());
            self.send(message).await?;
        }
        Ok(())
    }

    fn begin(&mut self) {
        self.renewed = false;
        self.core.begin(&mut self.emit);
    }

    fn idle(&mut self) {
        if !self.core.finish_idle(&mut self.emit, &mut self.asks) {
            return;
        }
        self.compacting = false;
        self.streamed.clear();
        self.sent = None;
        if !self.unheard.is_empty() {
            self.recheck = Some(tokio::time::Instant::now() + UNHEARD_WAIT);
        }
        if self.core.restart {
            self.close();
        }
    }

    fn fail(&mut self, error: String) {
        self.close();
        self.core.busy = true;
        self.core.outcome = Outcome::failed(error);
        self.idle();
    }

    async fn stopped(&mut self) {
        let Some(process) = self.process.take() else {
            return;
        };
        let why = process.ended().await;
        if self.core.busy
            && !self.core.stopping
            && !self.renewed
            && !self.core.spoke
            && self.start.fork_from.is_some()
        {
            eprintln!(
                "claude: native --fork-session exited early ({why}), falling back to portable context"
            );
            if let Err(error) = self.renew().await {
                self.core.outcome = Outcome::failed(error.to_string());
                self.idle();
            }
            return;
        }
        self.close();
        if self.core.busy {
            self.core.outcome = self.core.outcome_on_stop("Claude Code", &why);
            self.idle();
        }
    }

    async fn command(&mut self, command: Command) -> io::Result<()> {
        match command {
            Command::Prompt { id, text, images } => {
                let compact =
                    images.is_empty() && text.split_whitespace().next() == Some("/compact");
                let content = if images.is_empty() {
                    json!(text)
                } else {
                    let mut content = Vec::new();
                    for piece in pieces(&text, &images) {
                        content.push(match piece {
                            Piece::Text(words) => json!({"type":"text","text":words}),
                            Piece::Image(img) => {
                                let (mime, _, data) = image(img)?;
                                json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
                            }
                        });
                    }
                    json!(content)
                };
                self.open().await?;
                let steering = self.core.busy;
                if !self.core.busy {
                    self.begin();
                    if compact {
                        self.compacting = true;
                        self.item(compaction::manual());
                    }
                }
                let mut message = json!({
                    "type": "user",
                    "message": {"role": "user", "content": content},
                    "parent_tool_use_id": null,
                    "session_id": self.start.session.clone().unwrap_or_default(),
                });
                if uuid::Uuid::parse_str(&id).is_ok() {
                    message["uuid"] = json!(id);
                }
                self.sent = Some(message.clone());
                if steering && uuid::Uuid::parse_str(&id).is_ok() {
                    self.unheard.push((id, message.clone()));
                }
                self.send(message).await?;
                if !self.titled && text.trim().chars().count() >= 10 {
                    self.titled = true;
                    self.titling = Some(format!("aries-{}", self.requests + 1));
                    let asked = json!({
                        "subtype": "generate_session_title",
                        "description": text,
                        "persist": true,
                    });
                    if self.control(asked).await.is_err() {
                        self.titling = None;
                    }
                }
                Ok(())
            }
            Command::Interrupt => {
                if !self.core.busy {
                    return Ok(());
                }
                self.core.stopping = true;
                self.unheard.clear();
                self.control(json!({"subtype":"interrupt"})).await
            }
            Command::Answer { id, response } => {
                let Some(ask) = self.asks.remove(&id) else {
                    return Ok(());
                };
                if let Some(params) = &ask.elicitation {
                    let grant = elicitation::grant_of(&response);
                    if matches!(
                        grant,
                        Some(elicitation::Grant::Session | elicitation::Grant::Always)
                    ) {
                        self.granted.insert(granted_key(params));
                    }
                    let reply = elicitation::response(params, grant);
                    (self.emit)(Event::Settled(id));
                    return self
                        .send(json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "success",
                                "request_id": ask.request,
                                "response": reply,
                            },
                        }))
                        .await;
                }
                let reply = if response["behavior"] == "allow" {
                    let input = response
                        .get("updatedInput")
                        .filter(|input| input.is_object())
                        .cloned()
                        .unwrap_or(ask.input);
                    let mut reply = json!({
                        "behavior": "allow",
                        "updatedInput": if ask.tool == "AskUserQuestion" {
                            answers(input)
                        } else {
                            input
                        },
                    });
                    if response["selectedActionId"] == "allow_always" {
                        reply["updatedPermissions"] = ask.suggestions;
                    }
                    reply
                } else {
                    json!({
                        "behavior": "deny",
                        "message": response["message"]
                            .as_str()
                            .unwrap_or("The user denied this request."),
                    })
                };
                (self.emit)(Event::Settled(id));
                self.send(json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": ask.request,
                        "response": reply,
                    },
                }))
                .await
            }
            Command::Mode(mode) => {
                self.start.sync_mode(&mode);
                (self.emit)(Event::Mode(mode.clone()));
                let cli_mode = effective_cli_mode(&self.start).to_owned();
                self.control(json!({"subtype":"set_permission_mode","mode":cli_mode}))
                    .await
            }
            Command::Model(model) => {
                self.start.model = model.clone();
                self.control(json!({"subtype":"set_model","model":model}))
                    .await
            }
            Command::StopTask(task) => {
                self.control(json!({"subtype":"stop_task","task_id":task}))
                    .await
            }
            Command::Rewind {
                message,
                files,
                conversation,
                ..
            } => {
                if self.core.busy {
                    (self.emit)(Event::Rewound(Err(
                        "The agent is working: stop it first".into()
                    )));
                    return Ok(());
                }
                if files {
                    self.open().await?;
                    self.rewinding = Some((
                        format!("aries-{}", self.requests + 1),
                        message.clone(),
                        conversation,
                    ));
                    return self
                        .control(json!({"subtype":"rewind_files","user_message_id":message}))
                        .await;
                }
                let cut = self.cut(&message);
                (self.emit)(Event::Rewound(cut));
                Ok(())
            }
            Command::Thinking(thinking) => {
                self.start.thinking = thinking;
                if self.core.busy {
                    self.core.restart = true;
                } else {
                    self.close();
                }
                Ok(())
            }
            Command::KeepAlive => Ok(()),
        }
    }

    fn mode(&mut self, mode: &Value) -> Option<String> {
        let reported = mode.as_str()?;
        if reported == self.start.mode {
            return None;
        }
        if reported == "default" && claude_isolated_ro_guarded(&self.start) {
            return None;
        }
        if reported == "default"
            && self.start.mode == "auto"
            && matches!(
                self.start.access_policy,
                AccessPolicy::IsolatedDir {
                    autonomous: true,
                    ..
                }
            )
        {
            self.start.sync_mode("acceptEdits");
            (self.emit)(Event::Mode("acceptEdits".to_owned()));
            return Some(effective_cli_mode(&self.start).to_owned());
        }
        if self.start.access_policy == AccessPolicy::ReadOnly && reported != "plan" {
            return Some("plan".to_owned());
        }
        self.start.sync_mode(reported);
        (self.emit)(Event::Mode(reported.to_owned()));
        None
    }

    async fn read(&mut self, line: &str) -> io::Result<()> {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return Ok(());
        };
        let within = event["parent_tool_use_id"].as_str().map(str::to_owned);
        let own = within.is_none();
        match event["type"].as_str() {
            Some("system") => {
                if let Some(restore_mode) = self.system(&event) {
                    self.control(json!({"subtype":"set_permission_mode","mode":restore_mode}))
                        .await?;
                }
            }
            Some("stream_event") if own => self.streaming(&event["event"]),
            Some("assistant") => self.said(&event, within),
            Some("user") if event["isReplay"] == true => {
                if let Some(id) = event["uuid"].as_str() {
                    self.unheard.retain(|(sent, _)| sent != id);
                }
            }
            Some("user") => self.returned(&event),
            Some("prompt_suggestion") if own && self.experiments.should_predict() => {
                if let Some(text) = crate::experiments::draft(&event["suggestion"]) {
                    (self.emit)(Event::Suggestion(text));
                }
            }
            Some("rate_limit_event") => {
                let info = &event["rate_limit_info"];
                crate::claude_usage::saw(&self.start.settings, info);
                self.limits(info);
            }
            Some("result") if self.lost(&event) => self.renew().await?,
            Some("result") => {
                if event["is_error"] != true {
                    crate::claude_usage::answered(&self.start.settings);
                }
                self.result(&event);
            }
            Some("control_request") => {
                let id = event["request_id"].as_str().unwrap_or_default().to_owned();
                if event["request"]["subtype"] == "can_use_tool" {
                    self.ask(id, &event["request"]).await?;
                } else if event["request"]["subtype"] == "elicitation" {
                    self.elicited(id, &event["request"]).await?;
                } else {
                    self.send(json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "error",
                            "request_id": id,
                            "error": "Not supported by this host",
                        },
                    }))
                    .await?;
                }
            }
            Some("control_cancel_request") => {
                let asked: Vec<_> = self
                    .asks
                    .iter()
                    .filter(|(_, ask)| event["request_id"] == ask.request.as_str())
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in asked {
                    self.asks.remove(&id);
                    (self.emit)(Event::Settled(id));
                }
            }
            Some("control_response") => {
                let response = &event["response"];
                let ours = response["request_id"].as_str();
                if let Some((_, message, conversation)) = self
                    .rewinding
                    .take_if(|(request, _, _)| Some(request.as_str()) == ours)
                {
                    let done = match response["error"].as_str() {
                        Some(error) => Err(error.to_owned()),
                        None if conversation => self.cut(&message),
                        None => Ok(()),
                    };
                    (self.emit)(Event::Rewound(done));
                } else if self.titling.is_some() && self.titling.as_deref() == ours {
                    self.titling = None;
                    if let Some(title) = response["response"]["title"]
                        .as_str()
                        .map(str::trim)
                        .filter(|title| !title.is_empty())
                    {
                        (self.emit)(Event::Title(title.to_owned()));
                    }
                } else if let Some(error) = response["error"].as_str() {
                    eprintln!("claude: control request refused: {error}");
                } else if self.introduced.as_deref() == response["request_id"].as_str()
                    && response["response"]["commands"].is_array()
                {
                    (self.emit)(Event::Commands(with_skills_marked(
                        response["response"]["commands"].clone(),
                    )));
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn system(&mut self, event: &Value) -> Option<String> {
        match event["subtype"].as_str() {
            Some("init") => {
                if let Some(session) = event["session_id"].as_str()
                    && self.start.session.as_deref() != Some(session)
                {
                    let had_session = self.start.session.is_some();
                    let forked = !had_session && self.start.fork_from.take().is_some();
                    let used_brief = !had_session
                        && !forked
                        && self.start.fork_fallback_context.take().is_some();
                    if forked {
                        self.start.fork_fallback_context = None;
                        (self.emit)(Event::ContextMode("fork".to_owned()));
                    } else if used_brief {
                        (self.emit)(Event::ContextMode("brief".to_owned()));
                    }
                    self.context = 0;
                    self.start.session = Some(session.to_owned());
                    (self.emit)(Event::Session(session.to_owned()));
                }
                return self.mode(&event["permissionMode"]);
            }
            Some("session_title_changed") => {
                if let Some(title) = event["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|title| !title.is_empty())
                {
                    (self.emit)(Event::Title(title.to_owned()));
                }
            }
            Some("status") => {
                let restore = self.mode(&event["permissionMode"]);
                if event["parent_tool_use_id"].is_string() {
                    return restore;
                }
                let compacting = event["status"] == "compacting";
                if event["compact_result"] == "failed" {
                    self.item(json!({
                        "type": "compaction",
                        "status": "failed",
                        "error": event["compact_error"],
                    }));
                } else if event["compact_result"] == "success" && self.compacting {
                    self.item(json!({"type":"compaction","status":"completed"}));
                } else if compacting && !self.compacting {
                    self.item(json!({
                        "type": "compaction",
                        "status": "loading",
                        "beforeTokens": (self.context > 0).then_some(self.context),
                    }));
                }
                self.compacting = compacting;
                return restore;
            }
            Some("task_started") => {
                self.tasks.handle_task_started(event, &mut self.emit);
            }
            Some("task_notification") => {
                self.tasks.handle_task_notification(event, &mut self.emit);
            }
            Some("background_tasks_changed") => {
                let tasks = event["tasks"].as_array().cloned().unwrap_or_default();
                self.tasks.set_listed_background(tasks, &mut self.emit);
            }
            Some("compact_boundary") if !event["parent_tool_use_id"].is_string() => {
                self.compacting = false;
                let item = compaction::claude_boundary(event);
                self.context = item["afterTokens"].as_u64().unwrap_or_default();
                self.item(item);
                if self.context > 0 {
                    (self.emit)(Event::Usage(
                        json!({"contextWindowUsedTokens":self.context}),
                    ));
                }
            }
            Some("session_state_changed") => {
                self.states = true;
                match event["state"].as_str() {
                    Some("running") if !self.core.busy => self.begin(),
                    Some("idle") => self.idle(),
                    _ => {}
                }
            }
            Some("api_retry") => {
                self.core.retries = self.core.retries.saturating_add(1);
                let attempt = event["attempt"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|&n| n > 0)
                    .unwrap_or(self.core.retries);
                let max = event["max_retries"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .unwrap_or(0);
                let status = event["error_status"].as_u64();
                let delay_ms = event["retry_delay_ms"].as_u64().unwrap_or(0);
                let why = event["error"].as_str().unwrap_or("");
                self.item(retry_item(
                    attempt, max, status, why, delay_ms, "claude", false,
                ));
            }
            _ => {}
        }
        None
    }

    fn streaming(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("message_start") => {
                if let Some(id) = event["message"]["id"].as_str() {
                    self.streamed.insert(id.to_owned());
                }
            }
            Some("content_block_start") if event["content_block"]["type"] == "text" => {
                self.core.fresh = true;
            }
            Some("content_block_start") if event["content_block"]["type"] == "tool_use" => {
                let block = &event["content_block"];
                if let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                    && EARLY_CALLS.contains(&name)
                {
                    self.item(tool(id, name, "running", detail(name, &json!({})), None));
                }
            }
            Some("content_block_delta") => match event["delta"]["type"].as_str() {
                Some("text_delta") => {
                    self.reply(event["delta"]["text"].as_str().unwrap_or_default());
                }
                Some("thinking_delta") => {
                    if let Some(text) = event["delta"]["thinking"]
                        .as_str()
                        .filter(|text| !text.is_empty())
                    {
                        self.item(json!({"type":"reasoning","text":text}));
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    fn said(&mut self, event: &Value, within: Option<String>) {
        let message = &event["message"];
        let stand_in = message["model"] == "<synthetic>" || !event["error"].is_null();
        let limits = &event["api_error_params"]["rate_limit_info"];
        if limits.is_object() {
            self.limits(limits);
        }
        let streamed = message["id"]
            .as_str()
            .is_some_and(|id| self.streamed.contains(id));
        if !stand_in && within.is_none() {
            let usage = &message["usage"];
            let tokens: u64 = [
                "input_tokens",
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
                "output_tokens",
            ]
            .iter()
            .filter_map(|key| usage[*key].as_u64())
            .sum();
            if tokens > 0 {
                self.context = tokens;
            }
            if let Some(model) = message["model"].as_str() {
                self.model = model.to_owned();
            }
        }
        for block in message["content"].as_array().into_iter().flatten() {
            let text = |key: &str| block[key].as_str().filter(|text| !text.is_empty());
            match (block["type"].as_str(), &within) {
                (Some("tool_use"), _) => self.called(block, within.clone()),
                (Some("text"), None) if !streamed && !stand_in => {
                    self.core.fresh = true;
                    self.reply(block["text"].as_str().unwrap_or_default());
                }
                (Some("thinking"), None) if !streamed => {
                    if let Some(text) = text("thinking") {
                        self.item(json!({"type":"reasoning","text":text}));
                    }
                }
                (Some("text"), Some(agent)) if !stand_in => {
                    if let Some(text) = text("text") {
                        let text = if self.wordy.contains(agent) {
                            format!("\n\n{text}")
                        } else {
                            text.to_owned()
                        };
                        self.within(
                            Some(agent.clone()),
                            json!({"type":"assistant_message","text":text}),
                        );
                        self.wordy.insert(agent.clone());
                    }
                }
                (Some("thinking"), Some(agent)) => {
                    if let Some(text) = text("thinking") {
                        self.within(Some(agent.clone()), json!({"type":"reasoning","text":text}));
                    }
                }
                _ => {}
            }
        }
    }

    fn within(&mut self, within: Option<String>, item: Value) {
        match within {
            None => self.item(item),
            Some(id) => {
                self.wordy.remove(&id);
                (self.emit)(Event::Sub { id, item });
            }
        }
    }

    fn called(&mut self, block: &Value, within: Option<String>) {
        let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str()) else {
            return;
        };
        let input = &block["input"];
        if name == "TodoWrite" {
            let items: Vec<_> = input["todos"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|todo| {
                    json!({
                        "text": todo["content"],
                        "completed": todo["status"] == "completed",
                        "status": todo["status"],
                        "activeForm": todo["activeForm"],
                    })
                })
                .collect();
            return self.within(within, json!({"type":"todo","items":items,"tasks":true}));
        }
        if within.is_none()
            && matches!(name, "TaskCreate" | "TaskUpdate")
            && let Some(todo) = self.tasks.task_called(id, name, input)
        {
            self.item(todo);
        }
        if matches!(name, "Task" | "Agent") {
            self.tasks.register_agent(id, input, &mut self.emit);
        }
        self.calls.insert(
            id.to_owned(),
            Call {
                name: name.to_owned(),
                input: input.clone(),
                within: within.clone(),
            },
        );
        self.within(within, tool(id, name, "running", detail(name, input), None));
    }

    fn returned(&mut self, event: &Value) {
        for block in event["message"]["content"].as_array().into_iter().flatten() {
            let Some(Call {
                name,
                input,
                within,
            }) = block["tool_use_id"]
                .as_str()
                .and_then(|id| self.calls.remove(id))
            else {
                continue;
            };
            let text = said(&block["content"]);
            let failed = block["is_error"] == true;
            if name == "Bash"
                && input["run_in_background"] == true
                && !failed
                && let Some(command) = input["command"].as_str()
            {
                self.tasks.record_background_command(
                    &text,
                    &event["tool_use_result"],
                    command,
                    &mut self.emit,
                );
            }
            let id = block["tool_use_id"].as_str().unwrap_or_default();
            if name == "TaskCreate" {
                self.tasks.task_created(id, &text, failed);
            }
            let detail = answered_named(
                &name,
                detail(&name, &input),
                &text,
                &event["tool_use_result"],
                failed,
            );
            let item = match (failed, self.core.stopping) {
                (true, true) => tool(id, &name, "canceled", detail, None),
                (true, false) => tool(id, &name, "failed", detail, Some(&clip(&text))),
                _ => tool(id, &name, "completed", detail, None),
            };
            self.tasks
                .finish_agent(id, failed, &item["status"], &mut self.emit);
            self.within(within, item);
        }
    }

    fn limits(&mut self, info: &Value) {
        let reached = info["status"] == "rejected" && info["isUsingOverage"] != true;
        self.limited = info["resetsAt"].as_i64().filter(|_| reached);
    }

    fn result(&mut self, event: &Value) {
        let failed = event["is_error"] == true;
        self.core.outcome = match (failed, self.core.stopping) {
            (true, true) => Outcome::Canceled,
            (true, false) => Outcome::failed(
                event["result"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        let errors: Vec<_> = event["errors"]
                            .as_array()?
                            .iter()
                            .filter_map(Value::as_str)
                            .collect();
                        (!errors.is_empty()).then(|| errors.join("\n"))
                    })
                    .unwrap_or_else(|| "Claude Code could not finish this turn".to_owned()),
            ),
            _ => Outcome::Completed,
        };
        if let Outcome::Failed { kind, message } = &mut self.core.outcome
            && let Some(lifts) = self.limited
            && event["api_error"].as_str().map_or_else(
                || message.contains("limit"),
                |error| error == "usage_limit_reached",
            )
        {
            *kind = FailureKind::UsageLimit { lifts };
        }
        self.core.stopping = false;
        if let Some(cost) = event["total_cost_usd"].as_f64() {
            self.spent = cost;
        }
        let models = event["modelUsage"].as_object();
        let window = models
            .and_then(|models| models.get(&self.model))
            .and_then(|model| model["contextWindow"].as_u64())
            .or_else(|| {
                models?
                    .values()
                    .filter_map(|model| model["contextWindow"].as_u64())
                    .max()
            });
        (self.emit)(Event::Usage(json!({
            "contextWindowUsedTokens": (self.context > 0).then_some(self.context),
            "contextWindowMaxTokens": window,
            "totalCostUsd": self.start.cost + self.spent,
        })));
        if !self.states {
            self.idle();
        }
    }

    async fn ask(&mut self, request: String, asked: &Value) -> io::Result<()> {
        let tool_name = asked["tool_name"].as_str().unwrap_or_default().to_owned();
        let input = asked["input"].clone();
        let suggestions = asked["permission_suggestions"].clone();
        let (kind, title, actions) = match tool_name.as_str() {
            "ExitPlanMode" => (
                "plan",
                json!("Plan"),
                json!([
                    {"id":"reject","label":"Reject","behavior":"deny"},
                    {"id":"implement","label":"Implement","behavior":"allow"},
                ]),
            ),
            "AskUserQuestion" => ("question", Value::Null, json!([])),
            _ if suggestions
                .as_array()
                .is_some_and(|rules| !rules.is_empty()) =>
            {
                (
                    "tool",
                    Value::Null,
                    json!([
                        {"id":"allow","label":"Allow","behavior":"allow"},
                        {"id":"allow_always","label":"Always allow","behavior":"allow"},
                        {"id":"deny","label":"Deny","behavior":"deny"},
                    ]),
                )
            }
            _ => ("tool", Value::Null, json!([])),
        };
        let id = crate::state::id();
        let mut payload = json!({
            "id": id,
            "provider": "claude",
            "name": tool_name,
            "kind": kind,
            "title": title,
            "input": input,
            "detail": detail(&tool_name, &input),
            "actions": actions,
        });
        if tool_name == "AskUserQuestion" && self.start.mode != "plan" {
            payload["autoResolveAt"] = json!(auto_resolve_at());
        }
        match evaluate_asked(&self.start, &payload, false) {
            crate::policy::Decision::Allow => {
                return self
                    .send(json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "success",
                            "request_id": request,
                            "response": {"behavior": "allow", "updatedInput": input},
                        },
                    }))
                    .await;
            }
            crate::policy::Decision::Deny { message } => {
                emit_policy_denied(&mut self.emit, &tool_name, message.clone());
                return self
                    .send(json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "success",
                            "request_id": request,
                            "response": {"behavior": "deny", "message": message},
                        },
                    }))
                    .await;
            }
            crate::policy::Decision::Ask => {}
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            id,
            Ask {
                request,
                tool: tool_name,
                input,
                suggestions,
                elicitation: None,
            },
        );
        Ok(())
    }

    async fn elicited(&mut self, request: String, asked: &Value) -> io::Result<()> {
        let params = elicitation_params(asked);
        let reply = |response: Value| {
            json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": request,
                    "response": response,
                },
            })
        };
        if self.granted.contains(&granted_key(&params)) {
            let response = elicitation::response(&params, Some(elicitation::Grant::Session));
            return self.send(reply(response)).await;
        }
        let server = params["serverName"].as_str().unwrap_or("mcp").to_owned();
        let message = params["message"].as_str().unwrap_or_default().to_owned();
        let id = crate::state::id();
        let payload = json!({
            "id": id,
            "provider": "claude",
            "name": format!("mcp__{server}"),
            "kind": "tool",
            "title": elicitation::subject(&params),
            "input": {"message": message, "server": server},
            "detail": {"type": "plain_text", "text": message},
            "actions": elicitation::actions(&params),
        });
        match evaluate_asked(&self.start, &payload, false) {
            crate::policy::Decision::Allow => {
                let response = elicitation::response(&params, Some(elicitation::Grant::Once));
                return self.send(reply(response)).await;
            }
            crate::policy::Decision::Deny { message } => {
                emit_policy_denied(&mut self.emit, &format!("mcp__{server}"), message);
                return self.send(reply(elicitation::response(&params, None))).await;
            }
            crate::policy::Decision::Ask => {}
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            id,
            Ask {
                request,
                tool: format!("mcp__{server}"),
                input: Value::Null,
                suggestions: Value::Null,
                elicitation: Some(params),
            },
        );
        Ok(())
    }
}
