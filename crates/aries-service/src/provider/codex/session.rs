use super::super::{
    AccessPolicy, Command, Emit, Event, FailureKind, IDLE, Outcome, Piece, Start, auto_resolve_at,
    compaction, elicitation, emit_policy_denied, evaluate_asked, image, join_instructions, pieces,
    retry_item,
    runtime::{
        rpc::{JsonRpc, WireVersion},
        turn::SessionCore,
    },
};
use super::{account, cli, interruption::Interruption, items};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io,
    time::Duration,
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

enum Sent {
    Turn,
    Suggestion(String),
    Steer(Value),
    Other,
    Rollback,
}

struct Ask {
    request: Value,
    questions: Option<Value>,
    elicitation: Option<Value>,
}

struct Codex {
    experiments: crate::experiments::LiveExperiments,
    start: Start,
    emit: Emit,
    rpc: JsonRpc<Sent>,
    core: SessionCore,
    thread: Option<String>,
    turn: Option<String>,
    interruption: Interruption,
    held: Vec<Value>,
    asks: HashMap<String, Ask>,
    streamed: HashSet<String>,
    limited: Option<i64>,
    images: Vec<tempfile::NamedTempFile>,
    skills: HashMap<String, String>,
    model: Option<String>,
    plan: Option<String>,
    plan_ask: Option<String>,
    before_plan: String,
    named: bool,
    preview: Option<String>,
    titles: UnboundedSender<String>,
}

pub async fn run(
    start: Start,
    experiments: crate::experiments::LiveExperiments,
    mut inbox: UnboundedReceiver<Command>,
    emit: Emit,
) {
    let (titled, mut titles) = unbounded_channel();
    let mut codex = Codex {
        experiments,
        start,
        emit,
        rpc: JsonRpc::with_version(WireVersion::Bare),
        core: SessionCore::new(),
        thread: None,
        turn: None,
        interruption: Interruption::default(),
        held: Vec::new(),
        asks: HashMap::new(),
        streamed: HashSet::new(),
        limited: None,
        images: Vec::new(),
        skills: HashMap::new(),
        model: None,
        plan: None,
        plan_ask: None,
        before_plan: String::new(),
        named: false,
        preview: None,
        titles: titled,
    };
    loop {
        tokio::select! {
            command = inbox.recv() => {
                let Some(command) = command else { break };
                if let Err(error) = codex.command(command).await {
                    codex.handle_error(error).await;
                }
            }
            line = codex.rpc.next_line() => match line {
                Some(line) => {
                    if let Err(error) = codex.read(&line).await {
                        codex.handle_error(error).await;
                    }
                }
                None => codex.stopped().await,
            },
            Some(title) = titles.recv() => (codex.emit)(Event::Title(title)),
            _ = tokio::time::sleep(IDLE), if codex.rpc.is_alive() && !codex.core.busy => codex.close(),
        }
    }
}

impl Codex {
    async fn handle_error(&mut self, error: io::Error) {
        if error.kind() == io::ErrorKind::BrokenPipe && self.rpc.is_alive() {
            if self.core.busy {
                self.stopped().await;
            } else if let Some(process) = self.rpc.take_process() {
                let why = process.ended().await;
                self.fail(format!("Codex stopped ({why})"));
            } else {
                self.fail(error.to_string());
            }
        } else {
            self.fail(error.to_string());
        }
    }

    fn name_thread(&mut self, text: &str) {
        let Some(thread) = self.thread.clone().filter(|_| !self.named) else {
            return;
        };
        let source = self.preview.clone().unwrap_or_else(|| text.to_owned());
        if source.trim().chars().count() < 10 {
            return;
        }
        self.named = true;
        let titles = self.titles.clone();
        let settings = self.start.settings.clone();
        let env = self.start.env.clone();
        let mut models: Vec<Option<String>> = crate::models::list("codex", &settings)
            .iter()
            .filter_map(|model| model["id"].as_str())
            .find(|id| id.contains("luna"))
            .map(|id| Some(id.to_owned()))
            .into_iter()
            .collect();
        let own = self.model.clone().or_else(|| self.start.model.clone());
        if !models.contains(&own) {
            models.push(own);
        }
        tokio::task::spawn_local(async move {
            match account::name(&settings, &env, &thread, &models, &source).await {
                Ok(Some(title)) => {
                    let _ = titles.send(title);
                }
                Ok(None) => eprintln!("Naming Codex thread {thread}: no name came"),
                Err(error) => eprintln!("Naming Codex thread {thread}: {error}"),
            }
        });
    }

    fn item(&mut self, item: Value) {
        self.core.item(&mut self.emit, item);
    }

    fn reply(&mut self, text: &str) {
        self.core.reply(&mut self.emit, text);
    }

    async fn call(&mut self, method: &str, params: Value) -> io::Result<Value> {
        self.rpc
            .call_with(method, params, "Codex", |_| {})
            .await?
            .map_err(|error| io::Error::other(error.message))
    }

    fn close(&mut self) {
        self.rpc.reset();
        self.thread = None;
        self.turn = None;
        self.held.clear();
        self.streamed.clear();
        self.core.restart = false;
    }

    async fn open(&mut self) -> io::Result<()> {
        if self.rpc.is_alive() {
            return Ok(());
        }
        let settings = &self.start.settings;
        let args = cli::server_args_for(&self.start)?;
        let env: Vec<_> = self
            .start
            .env
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        self.rpc
            .attach(cli::spawn(settings, &self.start.cwd, &args, &env)?);
        let opening = async {
            self.call(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "aries",
                        "title": "Aries",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "capabilities": {"experimentalApi": true},
                }),
            )
            .await?;
            self.rpc.notify("initialized", Value::Null).await?;
            let mut params = cli::thread_base_params(&self.start);
            let compaction = self.experiments.settings.get().background_compaction;
            if let Some(enabled) = compaction
                && let Ok(Ok(features)) = tokio::time::timeout(
                    Duration::from_secs(2),
                    self.call("experimentalFeature/list", json!({"limit": 500})),
                )
                .await
                && features["data"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|f| f["name"] == "async_compaction"))
            {
                params["config"]["features.async_compaction.enabled"] = json!(enabled);
            }
            let mut effective_instructions = self.start.append_system_prompt.clone();
            let (opened, context_mode) = match (
                self.start.session.clone(),
                self.start.fork_from.clone(),
            ) {
                (Some(thread), _) => {
                    params["threadId"] = json!(thread);
                    let resumed = match self.call("thread/resume", params.clone()).await {
                        Ok(opened) => opened,
                        Err(_) => {
                            let _ = self
                                .call("thread/unarchive", json!({"threadId": thread}))
                                .await;
                            self.call("thread/resume", params).await?
                        }
                    };
                    (resumed, None)
                }
                (None, Some(parent_thread)) => {
                    let mut fork_params = params.clone();
                    fork_params["threadId"] = json!(parent_thread);
                    fork_params["excludeTurns"] = json!(true);
                    match self.call("thread/fork", fork_params).await {
                        Ok(opened) => (opened, Some("fork")),
                        Err(error) => {
                            eprintln!(
                                "codex: thread/fork from {parent_thread} failed ({error}); falling back to portable context"
                            );
                            if let Some(combined) = join_instructions(
                                self.start.append_system_prompt.as_deref(),
                                self.start.fork_fallback_context.as_deref(),
                            ) {
                                params["developerInstructions"] = json!(combined);
                                effective_instructions = Some(combined);
                            }
                            let opened = self.call("thread/start", params).await?;
                            (opened, Some("brief"))
                        }
                    }
                }
                (None, None) => {
                    let has_brief = self.start.fork_fallback_context.is_some();
                    if let Some(combined) = join_instructions(
                        self.start.append_system_prompt.as_deref(),
                        self.start.fork_fallback_context.as_deref(),
                    ) {
                        params["developerInstructions"] = json!(combined);
                        effective_instructions = Some(combined);
                    }
                    let opened = self.call("thread/start", params).await?;
                    (opened, has_brief.then_some("brief"))
                }
            };
            let model = opened["model"].as_str().map(str::to_owned);
            if context_mode != Some("fork")
                && let Some(name) = opened["thread"]["name"].as_str().map(str::trim)
                && !name.is_empty()
            {
                self.named = true;
                (self.emit)(Event::Title(name.to_owned()));
            }
            if self.start.session.is_some() {
                self.preview = opened["thread"]["preview"]
                    .as_str()
                    .map(str::trim)
                    .filter(|preview| !preview.is_empty())
                    .map(str::to_owned);
            }
            opened["thread"]["id"]
                .as_str()
                .map(|thread| {
                    (
                        thread.to_owned(),
                        model,
                        context_mode,
                        effective_instructions,
                    )
                })
                .ok_or_else(|| io::Error::other("Codex opened no thread"))
        };
        let (thread, model, context_mode, effective_instructions) =
            tokio::time::timeout(Duration::from_secs(45), opening)
                .await
                .map_err(|_| io::Error::other("Codex did not start in time"))??;
        self.model = model;
        self.start.append_system_prompt = effective_instructions;
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        if self.start.session.as_deref() != Some(thread.as_str()) {
            self.start.session = Some(thread.clone());
            (self.emit)(Event::Session(thread.clone()));
        }
        self.thread = Some(thread);
        self.list_skills(false).await;
        Ok(())
    }

    async fn list_skills(&mut self, again: bool) {
        let mut params = json!({"cwds": [self.start.cwd]});
        if again {
            params["forceReload"] = json!(true);
        }
        if let Ok(Ok(result)) =
            tokio::time::timeout(Duration::from_secs(10), self.call("skills/list", params)).await
        {
            self.skills = super::skills_of(&result)
                .into_iter()
                .filter_map(|skill| {
                    Some((
                        skill["name"].as_str()?.to_owned(),
                        skill["path"].as_str()?.to_owned(),
                    ))
                })
                .collect();
        }
    }

    fn begin(&mut self) {
        self.rpc
            .retain_sent(|_, sent| !matches!(sent, Sent::Suggestion(_)));
        self.core.begin(&mut self.emit);
    }

    fn idle(&mut self) {
        let planned = matches!(self.core.outcome, Outcome::Completed)
            && self.start.mode == "plan"
            && self.start.access_policy != AccessPolicy::ReadOnly;
        if !self.core.finish_idle(&mut self.emit, &mut self.asks) {
            return;
        }
        self.turn = None;
        self.images.clear();
        self.streamed.clear();
        if let Some(plan) = self.plan.take().filter(|_| planned) {
            let id = crate::state::id();
            (self.emit)(Event::Asked(json!({
                "id": id,
                "provider": "codex",
                "name": "ExitPlanMode",
                "kind": "plan",
                "title": "Plan",
                "input": {"plan": plan},
                "detail": {"type": "plan", "text": plan},
                "actions": [
                    {"id": "reject", "label": "Reject", "behavior": "deny"},
                    {"id": "implement", "label": "Implement", "behavior": "allow"},
                ],
            })));
            self.plan_ask = Some(id);
        }
        if self.core.restart {
            self.close();
        }
    }

    fn drop_plan(&mut self) {
        if let Some(id) = self.plan_ask.take() {
            (self.emit)(Event::Settled(id));
        }
    }

    fn fail(&mut self, error: String) {
        self.close();
        self.core.busy = true;
        self.core.outcome = Outcome::failed(error);
        self.idle();
    }

    async fn stopped(&mut self) {
        let Some(process) = self.rpc.take_process() else {
            return;
        };
        let why = process.ended().await;
        self.close();
        if self.core.busy {
            self.core.outcome = self.core.outcome_on_stop("Codex", &why);
            self.idle();
        }
    }

    async fn turn(&mut self, input: Value) -> io::Result<()> {
        if !self.core.busy {
            self.begin();
        }
        let mut params = json!({
            "threadId": self.thread,
            "input": input,
            "model": self.start.model,
            "effort": self.start.thinking,
        });
        let model = self.start.model.clone().or_else(|| self.model.clone());
        if let Some(model) = &model {
            params["collaborationMode"] = json!({
                "mode": if self.start.mode == "plan" { "plan" } else { "default" },
                "settings": {
                    "model": model,
                    "reasoning_effort": self.start.thinking,
                    "developer_instructions": self.start.append_system_prompt,
                },
            });
        }
        if let Some(sandbox_policy) = cli::turn_sandbox_policy(&self.start) {
            params["sandboxPolicy"] = sandbox_policy;
        }
        if let Some(tier) = cli::service_tier(&self.start, model.as_deref()) {
            params["serviceTier"] = json!(tier);
        }
        self.rpc
            .request("turn/start", params, Sent::Turn)
            .await
            .map(drop)
    }

    async fn steer(&mut self, input: Value) -> io::Result<()> {
        let params = json!({
            "threadId": self.thread,
            "input": input,
            "expectedTurnId": self.turn,
        });
        self.rpc
            .request("turn/steer", params, Sent::Steer(input))
            .await
            .map(drop)
    }

    async fn command(&mut self, command: Command) -> io::Result<()> {
        if !matches!(command, Command::KeepAlive | Command::Prompt { .. }) {
            self.rpc
                .retain_sent(|_, sent| !matches!(sent, Sent::Suggestion(_)));
        }
        match command {
            Command::Prompt { text, images, .. } => {
                self.drop_plan();
                self.open().await?;
                self.name_thread(&text);
                match items::slash(&text) {
                    Some(("compact", "")) if !self.core.busy => {
                        self.begin();
                        self.item(compaction::manual());
                        let params = json!({"threadId": self.thread});
                        return self
                            .rpc
                            .request("thread/compact/start", params, Sent::Turn)
                            .await
                            .map(drop);
                    }
                    Some(("review", what)) if !self.core.busy => {
                        self.begin();
                        let target = if what.is_empty() {
                            json!({"type": "uncommittedChanges"})
                        } else {
                            json!({"type": "custom", "instructions": what})
                        };
                        let params = json!({"threadId": self.thread, "target": target});
                        return self
                            .rpc
                            .request("review/start", params, Sent::Turn)
                            .await
                            .map(drop);
                    }
                    _ => {}
                }
                if let Some((name, _)) = items::slash(&text)
                    && !self.core.busy
                    && !self.skills.contains_key(name)
                {
                    self.list_skills(true).await;
                }
                let skill = items::slash(&text).and_then(|(name, what)| {
                    let path = self.skills.get(name)?;
                    let text = if what.is_empty() {
                        format!("${name}")
                    } else {
                        format!("${name} {what}")
                    };
                    Some((text, json!({"type": "skill", "name": name, "path": path})))
                });
                let mut picture = |raw: &Value| -> io::Result<Value> {
                    let (_, extension, data) = image(raw)?;
                    let mut file = tempfile::Builder::new().suffix(extension).tempfile()?;
                    io::Write::write_all(
                        &mut file,
                        &base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data)
                            .map_err(io::Error::other)?,
                    )?;
                    let item = json!({"type": "localImage", "path": file.path()});
                    self.images.push(file);
                    Ok(item)
                };
                let mut input = Vec::new();
                match skill {
                    Some((text, skill)) => {
                        input.push(json!({"type": "text", "text": text, "text_elements": []}));
                        input.push(skill);
                        for raw in &images {
                            input.push(picture(raw)?);
                        }
                    }
                    None => {
                        for piece in pieces(&text, &images) {
                            input.push(match piece {
                                Piece::Text(words) => {
                                    json!({"type": "text", "text": words, "text_elements": []})
                                }
                                Piece::Image(raw) => picture(raw)?,
                            });
                        }
                        if input.is_empty() {
                            input.push(json!({"type": "text", "text": text, "text_elements": []}));
                        }
                    }
                }
                match (self.core.busy, self.turn.is_some()) {
                    (true, true) => self.steer(json!(input)).await,
                    (true, false) => {
                        self.held.push(json!(input));
                        Ok(())
                    }
                    _ => self.turn(json!(input)).await,
                }
            }
            Command::Interrupt => {
                if !self.core.busy {
                    return Ok(());
                }
                self.core.stopping = true;
                self.interrupt().await
            }
            Command::Answer { id, response } if self.plan_ask.as_deref() == Some(id.as_str()) => {
                self.drop_plan();
                if response["behavior"] != "allow" || self.core.busy {
                    return Ok(());
                }
                let mode = match self.before_plan.as_str() {
                    "" | "plan" => "auto".to_owned(),
                    before => before.to_owned(),
                };
                self.start.sync_mode(&mode);
                (self.emit)(Event::Mode(mode));
                self.close();
                self.open().await?;
                self.turn(
                    json!([{"type": "text", "text": "Implement the plan.", "text_elements": []}]),
                )
                .await
            }
            Command::Answer { id, response } => {
                let Some(ask) = self.asks.remove(&id) else {
                    return Ok(());
                };
                let allowed = response["behavior"] == "allow";
                if let Some(params) = &ask.elicitation {
                    let result = elicitation::response(params, elicitation::grant_of(&response));
                    (self.emit)(Event::Settled(id));
                    return self.rpc.respond(&ask.request, result).await;
                }
                let result = match &ask.questions {
                    None => {
                        json!({"decision": match (allowed, response["selectedActionId"].as_str()) {
                            (false, _) => "decline",
                            (true, Some("allow_always")) => "acceptForSession",
                            (true, _) => "accept",
                        }})
                    }
                    Some(questions) => {
                        let given = &response["updatedInput"]["answers"];
                        let mut answers = serde_json::Map::new();
                        for question in questions
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|_| allowed)
                        {
                            let answer = [&question["header"], &question["question"]]
                                .into_iter()
                                .filter_map(Value::as_str)
                                .find_map(|key| given.get(key));
                            if let (Some(id), Some(answer)) = (question["id"].as_str(), answer) {
                                answers.insert(id.to_owned(), json!({"answers": [answer]}));
                            }
                        }
                        json!({"answers": answers})
                    }
                };
                (self.emit)(Event::Settled(id));
                self.rpc.respond(&ask.request, result).await
            }
            Command::Mode(mode) => {
                self.drop_plan();
                if mode == "plan" && self.start.mode != "plan" {
                    self.before_plan = self.start.mode.clone();
                }
                self.start.sync_mode(&mode);
                (self.emit)(Event::Mode(mode));
                if self.core.busy {
                    self.core.restart = true;
                } else {
                    self.close();
                }
                Ok(())
            }
            Command::Model(model) => {
                self.start.model = model;
                Ok(())
            }
            Command::StopTask(_) => Ok(()),
            Command::Rewind { turns, files, .. } => {
                if self.core.busy || files {
                    let why = if files {
                        "Codex keeps no checkpoints of files to go back to"
                    } else {
                        "The agent is working: stop it first"
                    };
                    (self.emit)(Event::Rewound(Err(why.into())));
                    return Ok(());
                }
                self.open().await?;
                let params = json!({"threadId": self.thread, "numTurns": turns});
                self.rpc
                    .request("thread/rollback", params, Sent::Rollback)
                    .await
                    .map(drop)
            }
            Command::Thinking(thinking) => {
                self.start.thinking = thinking;
                Ok(())
            }
            Command::KeepAlive => Ok(()),
        }
    }

    async fn interrupt(&mut self) -> io::Result<()> {
        if self.turn.is_none() {
            return Ok(());
        }
        let params = json!({"threadId": self.thread, "turnId": self.turn});
        self.rpc
            .request("turn/interrupt", params, Sent::Other)
            .await
            .map(drop)
    }

    async fn running(&mut self, id: &str) -> io::Result<()> {
        if self.turn.as_deref() == Some(id) {
            return Ok(());
        }
        self.interruption = Interruption::default();
        self.turn = Some(id.to_owned());
        if self.core.stopping {
            return self.interrupt().await;
        }
        for input in std::mem::take(&mut self.held) {
            self.steer(input).await?;
        }
        Ok(())
    }

    async fn read(&mut self, line: &str) -> io::Result<()> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Ok(());
        };
        let params = &message["params"];
        match (message["method"].as_str(), message["id"].is_null()) {
            (Some(method), false) => self.asked(method, &message["id"], params).await,
            (Some(method), true) => self.notified(method, params).await,
            (None, _) => {
                let Some(sent) = message["id"].as_u64().and_then(|id| self.rpc.take_sent(id))
                else {
                    return Ok(());
                };
                let error = message["error"]["message"].as_str();
                match (sent, error) {
                    (Sent::Suggestion(turn), None) => {
                        let result = &message["result"];
                        if !self.core.busy
                            && self.experiments.should_predict()
                            && result["sourceTurnId"] == turn
                            && let Some(text) = crate::experiments::draft(&result["text"])
                        {
                            (self.emit)(Event::Suggestion(text));
                        }
                        Ok(())
                    }
                    (Sent::Turn, Some(error)) => {
                        self.core.outcome = Outcome::failed(error.to_owned());
                        self.idle();
                        Ok(())
                    }
                    (Sent::Turn, None) => match message["result"]["turn"]["id"].as_str() {
                        Some(id) => self.running(id).await,
                        None => Ok(()),
                    },
                    (Sent::Steer(input), Some(_)) => self.turn(input).await,
                    (Sent::Rollback, error) => {
                        (self.emit)(Event::Rewound(
                            error.map_or(Ok(()), |error| Err(error.to_owned())),
                        ));
                        Ok(())
                    }
                    _ => Ok(()),
                }
            }
        }
    }

    async fn asked(&mut self, method: &str, request: &Value, params: &Value) -> io::Result<()> {
        if method == "mcpServer/elicitation/request" {
            return self.elicited(request, params).await;
        }
        let (name, kind, input, detail, questions) = match method {
            "item/commandExecution/requestApproval" => (
                "shell",
                "tool",
                json!({"command": params["command"], "cwd": params["cwd"], "reason": params["reason"]}),
                json!({"type": "shell", "command": params["command"], "cwd": params["cwd"]}),
                None,
            ),
            "item/fileChange/requestApproval" => (
                "apply_patch",
                "tool",
                json!({"description": params["reason"].as_str().unwrap_or("Apply the proposed file changes")}),
                Value::Null,
                None,
            ),
            "item/tool/requestUserInput" => {
                let questions: Vec<_> = params["questions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|question| {
                        json!({
                            "id": question["id"],
                            "header": question["header"],
                            "question": question["question"],
                            "options": question["options"].as_array().cloned().unwrap_or_default(),
                            "multiSelect": false,
                        })
                    })
                    .collect();
                (
                    "ask_user",
                    "question",
                    json!({"questions": questions}),
                    Value::Null,
                    Some(json!(questions)),
                )
            }
            _ => {
                return self
                    .rpc
                    .refuse_unsupported(request, "Not supported by this host")
                    .await;
            }
        };
        let id = crate::state::id();
        let actions = if questions.is_none() {
            json!([
                {"id": "allow", "label": "Allow", "behavior": "allow"},
                {"id": "allow_always", "label": "Always allow", "behavior": "allow"},
                {"id": "deny", "label": "Deny", "behavior": "deny"},
            ])
        } else {
            json!([])
        };
        let mut payload = json!({
            "id": id,
            "provider": "codex",
            "name": name,
            "kind": kind,
            "input": input,
            "detail": detail,
            "actions": actions,
        });
        if questions.is_some() && params["isBlocking"] == false {
            payload["autoResolveAt"] = json!(auto_resolve_at());
        }
        if questions.is_none() {
            match evaluate_asked(&self.start, &payload, false) {
                crate::policy::Decision::Allow => {
                    return self
                        .rpc
                        .respond(request, json!({"decision": "accept"}))
                        .await;
                }
                crate::policy::Decision::Deny { message } => {
                    emit_policy_denied(&mut self.emit, name, message);
                    return self
                        .rpc
                        .respond(request, json!({"decision": "decline"}))
                        .await;
                }
                crate::policy::Decision::Ask => {}
            }
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            id,
            Ask {
                request: request.clone(),
                questions,
                elicitation: None,
            },
        );
        Ok(())
    }

    async fn elicited(&mut self, request: &Value, params: &Value) -> io::Result<()> {
        let server = params["serverName"].as_str().unwrap_or("mcp");
        let message = params["message"].as_str().unwrap_or_default();
        let id = crate::state::id();
        let payload = json!({
            "id": id,
            "provider": "codex",
            "name": format!("mcp__{server}"),
            "kind": "tool",
            "title": elicitation::subject(params),
            "input": {"message": message, "server": server},
            "detail": {"type": "plain_text", "text": message},
            "actions": elicitation::actions(params),
        });
        match evaluate_asked(&self.start, &payload, false) {
            crate::policy::Decision::Allow => {
                let result = elicitation::response(params, Some(elicitation::Grant::Once));
                return self.rpc.respond(request, result).await;
            }
            crate::policy::Decision::Deny { message } => {
                emit_policy_denied(&mut self.emit, &format!("mcp__{server}"), message);
                return self
                    .rpc
                    .respond(request, elicitation::response(params, None))
                    .await;
            }
            crate::policy::Decision::Ask => {}
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            id,
            Ask {
                request: request.clone(),
                questions: None,
                elicitation: Some(params.clone()),
            },
        );
        Ok(())
    }

    fn started(&mut self, thread: &str, method: &str, params: &Value) {
        let standing = match method {
            "turn/started" => Some("running"),
            "turn/completed" => Some(match params["turn"]["status"].as_str() {
                Some("failed") => "failed",
                Some("interrupted") => "canceled",
                _ => "completed",
            }),
            _ => None,
        };
        if let Some(standing) = standing {
            return (self.emit)(Event::Subagent(json!({"id": thread, "status": standing})));
        }
        if matches!(
            method,
            "item/agentMessage/delta" | "item/reasoning/summaryTextDelta"
        ) {
            if params["delta"].as_str().is_some_and(|d| !d.is_empty()) {
                (self.emit)(Event::Activity);
            }
            return;
        }
        if items::is_codex_activity_delta(method, params) {
            (self.emit)(Event::Activity);
            return;
        }
        let item = &params["item"];
        let done = method == "item/completed";
        if !done && method != "item/started" {
            return;
        }
        let mut collected = match item["type"].as_str() {
            Some("agentMessage") if done => vec![json!({
                "type": "assistant_message",
                "text": format!("{}\n\n", item["text"].as_str().unwrap_or_default()),
            })],
            Some("reasoning") if done => {
                let summary: Vec<_> = item["summary"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                vec![json!({"type": "reasoning", "text": summary.join("\n\n")})]
            }
            _ => items::rows(item),
        };
        collected.retain(|item| {
            item["text"]
                .as_str()
                .is_none_or(|text| !text.trim().is_empty())
        });
        for item in collected {
            (self.emit)(Event::Sub {
                id: thread.to_owned(),
                item,
            });
        }
    }

    fn failure(&self, error: &Value, message: &str) -> Outcome {
        match self.limited {
            Some(lifts) if error["codexErrorInfo"] == "usageLimitExceeded" => {
                Outcome::failed_with(FailureKind::UsageLimit { lifts }, message)
            }
            _ => items::codex_failure(error, message),
        }
    }

    async fn notified(&mut self, method: &str, params: &Value) -> io::Result<()> {
        if let Some(thread) = params["threadId"].as_str()
            && self.thread.as_deref().is_some_and(|own| own != thread)
        {
            self.started(thread, method, params);
            return Ok(());
        }
        let item = &params["item"];
        let kind = item["type"].as_str();
        if method == "item/started" {
            self.interruption = Interruption::default();
        }
        if kind == Some("collabAgentToolCall")
            && matches!(method, "item/started" | "item/completed")
        {
            for thread in item["receiverThreadIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                let title: String = item["prompt"]
                    .as_str()
                    .unwrap_or_default()
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .chars()
                    .take(80)
                    .collect();
                (self.emit)(Event::Subagent(json!({
                    "id": thread,
                    "title": if title.is_empty() { Value::Null } else { json!(title) },
                })));
            }
        }
        match method {
            "turn/started" => {
                if !self.core.busy {
                    self.begin();
                }
                if let Some(id) = params["turn"]["id"].as_str() {
                    self.running(id).await?;
                }
            }
            "guardianWarning" if self.turn.is_some() => {
                self.interruption.warning(&params["message"]);
            }
            "item/autoApprovalReview/completed"
                if self.turn.is_some() && params["turnId"].as_str() == self.turn.as_deref() =>
            {
                self.interruption.reviewed(&params["review"]);
            }
            "turn/completed" => {
                let turn = &params["turn"];
                match turn["status"].as_str() {
                    Some("interrupted") => {
                        if !self.core.stopping
                            && self.turn.is_some()
                            && turn["id"].as_str() == self.turn.as_deref()
                            && let Some(message) = self.interruption.message(&turn["error"])
                        {
                            self.item(json!({"type":"error", "message":message}));
                        }
                        self.core.outcome = Outcome::Canceled;
                    }
                    Some("failed") => {
                        if !matches!(self.core.outcome, Outcome::Failed { .. }) {
                            self.core.outcome = self.failure(
                                &turn["error"],
                                turn["error"]["message"]
                                    .as_str()
                                    .unwrap_or("Codex could not finish this turn"),
                            );
                        }
                    }
                    _ => self.core.outcome = Outcome::Completed,
                }
                let suggest = self.core.busy
                    && self.core.spoke
                    && !self.core.stopping
                    && !self.core.restart
                    && self.plan.is_none()
                    && turn["status"] == "completed"
                    && turn["id"].as_str() == self.turn.as_deref();
                self.idle();
                if suggest
                    && self.experiments.should_predict()
                    && let Some(id) = turn["id"].as_str()
                {
                    let params = json!({
                        "threadId": self.thread,
                        "expectedTurnId": id,
                        "disableMcp": true,
                        "prompt": concat!(
                            "Predict the user's most likely next message in their language and voice. ",
                            "Return one short plain-text line only, with no quotes, commands or explanations. ",
                            "If the task is complete or there is no clear next step, return NONE."
                        ),
                    });
                    let _ = self
                        .rpc
                        .request("thread/sample", params, Sent::Suggestion(id.to_owned()))
                        .await;
                }
            }
            "error" => {
                let said = params["error"]["message"]
                    .as_str()
                    .unwrap_or("Codex reported an error");
                if params["willRetry"] != true {
                    self.core.outcome = self.failure(&params["error"], said);
                } else {
                    self.core.retries = self.core.retries.saturating_add(1);
                    let status = params["error"]["httpStatusCode"].as_u64();
                    self.item(retry_item(
                        self.core.retries,
                        0,
                        status,
                        said,
                        0,
                        "codex",
                        false,
                    ));
                }
            }
            "item/started" if kind == Some("agentMessage") => self.core.fresh = true,
            "item/agentMessage/delta" => {
                if let Some(id) = params["itemId"].as_str() {
                    self.streamed.insert(id.to_owned());
                }
                self.reply(params["delta"].as_str().unwrap_or_default());
            }
            "item/reasoning/summaryTextDelta" => {
                if let Some(id) = params["itemId"].as_str() {
                    self.streamed.insert(id.to_owned());
                }
                if let Some(text) = params["delta"].as_str().filter(|text| !text.is_empty()) {
                    self.item(json!({"type": "reasoning", "text": text}));
                }
            }
            "item/reasoning/summaryPartAdded"
                if params["summaryIndex"]
                    .as_u64()
                    .is_some_and(|index| index > 0) =>
            {
                self.item(json!({"type": "reasoning", "text": "\n\n"}));
            }
            _ if items::is_codex_activity_delta(method, params) => {
                (self.emit)(Event::Activity);
            }
            "item/started" | "item/completed" => {
                let streamed = item["id"]
                    .as_str()
                    .is_some_and(|id| self.streamed.contains(id));
                match kind {
                    Some("agentMessage") if !streamed => {
                        self.core.fresh = true;
                        self.reply(item["text"].as_str().unwrap_or_default());
                    }
                    Some("reasoning") if !streamed && method == "item/completed" => {
                        let summary: Vec<_> = item["summary"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .collect();
                        if !summary.is_empty() {
                            self.item(json!({"type": "reasoning", "text": summary.join("\n\n")}));
                        }
                    }
                    Some("exitedReviewMode") if method == "item/completed" => {
                        self.core.fresh = true;
                        self.reply(item["review"].as_str().unwrap_or_default());
                    }
                    Some("enteredReviewMode") => {}
                    Some("contextCompaction") => {
                        let status = if method == "item/started" {
                            "loading"
                        } else {
                            "completed"
                        };
                        self.item(json!({
                            "type": "compaction",
                            "status": status,
                            "compactionId": item["id"],
                        }));
                    }
                    Some("plan") => {
                        if method == "item/completed" {
                            self.plan = item["text"]
                                .as_str()
                                .map(str::trim)
                                .filter(|text| !text.is_empty())
                                .map(str::to_owned);
                        }
                        for row in items::rows(item) {
                            self.item(row);
                        }
                    }
                    _ => {
                        for row in items::rows(item) {
                            self.item(row);
                        }
                    }
                }
            }
            "turn/plan/updated" => {
                let plan_items: Vec<_> = params["plan"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|step| {
                        let status = step["status"].as_str();
                        let completed = status == Some("completed");
                        let status = match status {
                            Some("inProgress" | "in_progress") => "in_progress",
                            Some("completed") => "completed",
                            Some(other) => other,
                            None => "pending",
                        };
                        json!({"text": step["step"], "completed": completed, "status": status})
                    })
                    .collect();
                self.item(json!({"type": "todo", "items": plan_items, "tasks": true}));
            }
            "thread/name/updated" if params["threadId"].as_str() == self.thread.as_deref() => {
                if let Some(name) = params["threadName"].as_str().map(str::trim)
                    && !name.is_empty()
                {
                    self.named = true;
                    (self.emit)(Event::Title(name.to_owned()));
                }
            }
            "account/rateLimits/updated" => {
                let windows = ["primary", "secondary"].map(|id| &params["rateLimits"][id]);
                if windows.iter().any(|window| window.is_object()) {
                    self.limited = windows
                        .iter()
                        .filter(|window| {
                            window["usedPercent"]
                                .as_f64()
                                .is_some_and(|used| used >= 100.0)
                        })
                        .filter_map(|window| window["resetsAt"].as_i64())
                        .max();
                }
            }
            "thread/tokenUsage/updated" => {
                let usage = &params["tokenUsage"];
                (self.emit)(Event::Usage(json!({
                    "contextWindowUsedTokens": usage["last"]["totalTokens"],
                    "contextWindowMaxTokens": usage["modelContextWindow"],
                })));
            }
            _ => {}
        }
        Ok(())
    }
}
