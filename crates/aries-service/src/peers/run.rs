use super::{
    FAMILY, FOLDER_ASK, Peer,
    desk::{self, FolderCall, Listening},
    link::Link,
    settle::{Cursor, Emitter, Known, Row, Settled, Unsettled, Want, history, settle},
};
use crate::{
    host::Shared,
    provider::{self, Command, Emit, Event, FailureKind, IDLE, Outcome},
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    future::{Future, pending},
    pin::Pin,
    rc::Rc,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until},
};

const TRIES: u32 = 10;
const LONGEST_WAIT: u64 = 30_000;
const PING: Duration = Duration::from_secs(20);
const SILENT: Duration = Duration::from_secs(70);
const CANCELING: Duration = Duration::from_secs(15);

pub(crate) struct Start {
    pub(crate) peer: Peer,
    pub(crate) worker: String,
    pub(crate) cwd: String,
    pub(crate) record: Value,
    pub(crate) model: Option<String>,
    pub(crate) thinking: Option<String>,
    pub(crate) mode: String,
    pub(crate) intro: Option<String>,
}

struct Prompt {
    id: String,
    text: String,
    images: Vec<Value>,
    sent: bool,
    introduced: bool,
}

struct Heard {
    place: String,
    calls: mpsc::UnboundedReceiver<FolderCall>,
    _listening: Listening,
}

type Opening = Pin<Box<dyn Future<Output = Result<Settled, Unsettled>>>>;

enum Step {
    Told(Option<Command>),
    Folder(FolderCall),
    Frame(Option<Value>),
    Settled(Box<Result<Settled, Unsettled>>),
    Tick,
}

#[derive(Default)]
struct Text {
    kind: String,
    start: u64,
    len: usize,
}

struct Worker {
    shared: Shared,
    want: Want,
    known: Rc<RefCell<Known>>,
    emit: Emitter,
    intro: Option<String>,
    link: Option<Link>,
    opening: Option<Opening>,
    heard: Option<Heard>,
    agent_id: String,
    prompts: VecDeque<Prompt>,
    answers: Vec<(String, Value)>,
    busy: bool,
    delivered: bool,
    tries: u32,
    lost: Option<String>,
    retry_at: Option<Instant>,
    cancel_by: Option<Instant>,
    ping_at: Instant,
    idle_at: Instant,
    cursor: Option<Cursor>,
    text: Option<Text>,
    calls: HashSet<String>,
    todo: bool,
    asks: HashSet<String>,
    folder: HashMap<String, oneshot::Sender<&'static str>>,
    held: Option<Value>,
    last_error: Option<String>,
    lifts: Option<i64>,
}

pub(crate) fn start(shared: &Shared, start: Start, emit: Emit) -> mpsc::UnboundedSender<Command> {
    let (commands, inbox) = mpsc::unbounded_channel();
    let worker = Worker {
        shared: shared.clone(),
        want: Want {
            read_only: start.record["readOnly"] == true,
            provider: start.record["provider"]
                .as_str()
                .unwrap_or(FAMILY)
                .to_owned(),
            peer: start.peer,
            worker: start.worker,
            folder: start.cwd,
            model: start.model,
            thinking: start.thinking,
            mode: start.mode,
        },
        known: Rc::new(RefCell::new(Known::read(&start.record))),
        emit: Rc::new(RefCell::new(emit)),
        intro: start.intro,
        link: None,
        opening: None,
        heard: None,
        agent_id: String::new(),
        prompts: VecDeque::new(),
        answers: Vec::new(),
        busy: false,
        delivered: false,
        tries: 0,
        lost: None,
        retry_at: None,
        cancel_by: None,
        ping_at: Instant::now() + PING,
        idle_at: Instant::now() + IDLE,
        cursor: None,
        text: None,
        calls: HashSet::new(),
        todo: false,
        asks: HashSet::new(),
        folder: HashMap::new(),
        held: None,
        last_error: None,
        lifts: None,
    };
    tokio::task::spawn_local(worker.run(inbox));
    commands
}

pub(super) fn wait_before(tries: u32) -> Duration {
    Duration::from_millis((1_000u64 << tries.min(6)).min(LONGEST_WAIT))
}

fn is_text(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("assistant_message" | "reasoning")
    )
}

async fn folder_call(heard: &mut Option<Heard>) -> FolderCall {
    if let Some(heard) = heard
        && let Some(call) = heard.calls.recv().await
    {
        return call;
    }
    pending().await
}

async fn frame(link: &mut Option<Link>) -> Option<Value> {
    match link {
        Some(link) => link.next().await,
        None => pending().await,
    }
}

async fn opened(opening: &mut Option<Opening>) -> Result<Settled, Unsettled> {
    match opening {
        Some(opening) => opening.await,
        None => pending().await,
    }
}

pub(super) fn folder_card(id: &str, peer: &Peer, ask: &Value) -> Value {
    let command = ask["kind"] == "command";
    let text = ask["text"].as_str().unwrap_or_default();
    let folder = ask["folder"].as_str().unwrap_or_default();
    let at = match ask["cwd"].as_str() {
        None | Some("" | ".") => folder.to_owned(),
        Some(cwd) => format!("{folder}/{cwd}"),
    };
    let mut actions = vec![json!({"id": "once", "label": "Allow", "behavior": "allow"})];
    if command && ask["network"] != true {
        actions.push(
            json!({"id": "always", "label": "Allow all in this conversation", "behavior": "allow"}),
        );
    }
    actions.push(json!({"id": "no", "label": "Deny", "behavior": "deny"}));
    json!({
        "id": id,
        "kind": "tool",
        "name": if command { "folder_run" } else { "folder_read" },
        "title": if command {
            format!("The agent of “{}” wants to run a command here", peer.name)
        } else {
            format!("The agent of “{}” wants to read a file that may hold secrets", peer.name)
        },
        "description": text,
        "detail": if command {
            json!({"type": "shell", "command": text, "cwd": at})
        } else {
            json!({"type": "read", "filePath": text})
        },
        "warning": ask["warning"],
        "actions": actions,
        "folderAsk": ask,
    })
}

pub(super) fn folder_answer(response: &Value) -> &'static str {
    match (
        response["behavior"].as_str(),
        response["selectedActionId"].as_str(),
    ) {
        (Some("allow"), Some("always")) => "always",
        (Some("allow"), _) => "once",
        _ => "no",
    }
}

impl Worker {
    async fn run(mut self, mut inbox: mpsc::UnboundedReceiver<Command>) {
        loop {
            let tick = self.next_tick();
            let step = tokio::select! {
                biased;
                command = inbox.recv() => Step::Told(command),
                call = folder_call(&mut self.heard) => Step::Folder(call),
                settled = opened(&mut self.opening) => Step::Settled(Box::new(settled)),
                frame = frame(&mut self.link) => Step::Frame(frame),
                () = sleep_until(tick) => Step::Tick,
            };
            match step {
                Step::Told(Some(command)) => self.told(command).await,
                Step::Told(None) => return self.leave().await,
                Step::Folder(call) => self.folder_said(call),
                Step::Frame(Some(message)) => self.heard(message).await,
                Step::Frame(None) => self.lost("the connection ended"),
                Step::Settled(settled) => {
                    self.opening = None;
                    match *settled {
                        Ok(settled) => self.settled(settled).await,
                        Err(why) => self.not_settled(why),
                    }
                }
                Step::Tick => {
                    if self.tick().await {
                        return;
                    }
                }
            }
        }
    }

    fn emit(&self, event: Event) {
        (self.emit.borrow_mut())(event);
    }

    fn next_tick(&self) -> Instant {
        let ping = self.link.is_some().then_some(self.ping_at);
        let idle = self.resting().then_some(self.idle_at);
        [ping, idle, self.retry_at, self.cancel_by]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or_else(|| Instant::now() + IDLE)
    }

    fn may_have_begun_there(&self) -> bool {
        self.delivered || self.prompts.iter().any(|prompt| prompt.sent)
    }

    fn resting(&self) -> bool {
        !self.busy && self.opening.is_none() && self.folder.is_empty()
    }

    async fn tick(&mut self) -> bool {
        let now = Instant::now();
        if self.cancel_by.is_some_and(|by| by <= now) {
            self.end(Outcome::Canceled, true);
        }
        if self.retry_at.is_some_and(|at| at <= now) {
            self.retry_at = None;
            self.open();
        }
        if self.ping_at <= now
            && let Some(link) = &mut self.link
        {
            self.ping_at = now + PING;
            if link.silent_for() > SILENT || link.ping().await.is_err() {
                self.lost("it stopped answering");
            }
        }
        self.resting() && self.idle_at <= now
    }

    fn open(&mut self) {
        self.opening = Some(Box::pin(settle(
            self.want.clone(),
            self.known.clone(),
            self.emit.clone(),
            self.cursor.clone().filter(|_| self.may_have_begun_there()),
        )));
    }

    async fn leave(mut self) {
        self.opening = None;
        if self.busy
            && let Some(link) = &mut self.link
        {
            let _ = link
                .request(json!({"type": "cancel_agent_request", "agentId": self.agent_id}))
                .await;
        }
    }

    async fn told(&mut self, command: Command) {
        self.idle_at = Instant::now() + IDLE;
        match command {
            Command::Prompt { id, text, images } => {
                if !self.busy {
                    self.busy = true;
                    self.last_error = None;
                    self.lifts = None;
                    self.emit(Event::Peer(json!({"busy": true})));
                }
                self.prompts.push_back(Prompt {
                    id,
                    text,
                    images,
                    sent: false,
                    introduced: false,
                });
                if self.link.is_some() {
                    self.flush().await;
                } else if self.opening.is_none() && self.retry_at.is_none() {
                    self.open();
                }
            }
            Command::Interrupt => {
                let begun = self.may_have_begun_there();
                self.prompts.clear();
                if let Some(link) = &mut self.link {
                    let asked = json!({"type": "cancel_agent_request", "agentId": self.agent_id});
                    if link.send(asked).await.is_ok() {
                        self.cancel_by = Some(Instant::now() + CANCELING);
                        return;
                    }
                }
                self.opening = None;
                self.retry_at = None;
                self.end(Outcome::Canceled, begun);
            }
            Command::Answer { id, response } => {
                if let Some(asked) = self.folder.remove(&id) {
                    let _ = asked.send(folder_answer(&response));
                    self.emit(Event::Settled(id));
                } else if self.asks.remove(&id) {
                    self.answers.push((id.clone(), response));
                    self.emit(Event::Settled(id));
                    self.flush().await;
                }
            }
            Command::Mode(mode) => {
                self.want.mode = mode;
                self.set("set_agent_mode_request", "modeId", json!(self.want.mode))
                    .await;
                self.say_unasked();
            }
            Command::Model(model) => {
                self.want.model = model;
                self.set("set_agent_model_request", "modelId", json!(self.want.model))
                    .await;
            }
            Command::Thinking(thinking) => {
                self.want.thinking = thinking;
                let wanted = json!(self.want.thinking);
                self.set("set_agent_thinking_request", "thinkingOptionId", wanted)
                    .await;
            }
            Command::Rewind { .. } => self.emit(Event::Rewound(Err(format!(
                "A conversation with the agent of '{}' cannot be rewound",
                self.want.peer.name
            )))),
            Command::StopTask(_) | Command::KeepAlive => {}
        }
    }

    async fn set(&mut self, kind: &str, key: &str, wanted: Value) {
        if let Some(link) = &mut self.link {
            let _ = link
                .send(json!({"type": kind, "agentId": self.agent_id, key: wanted}))
                .await;
        }
    }

    fn say_unasked(&self) {
        let Some(place) = self.known.borrow().place.clone() else {
            return;
        };
        if self.link.is_none() {
            return;
        }
        let peer = self.want.peer.id.clone();
        let said = json!({
            "op": "unasked",
            "place": place,
            "agentId": self.agent_id,
            "on": self.want.unasked(),
        });
        tokio::task::spawn_local(async move {
            let _ = desk::call(&peer, said, CANCELING).await;
        });
    }

    async fn flush(&mut self) {
        let Some(link) = &mut self.link else {
            return;
        };
        for (id, response) in std::mem::take(&mut self.answers) {
            let _ = link
                .send(json!({
                    "type": "agent_permission_response",
                    "agentId": self.agent_id,
                    "requestId": id,
                    "response": response,
                }))
                .await;
        }
        for prompt in self.prompts.iter_mut().filter(|prompt| !prompt.sent) {
            prompt.sent = link
                .send(json!({
                    "type": "send_agent_message_request",
                    "requestId": prompt.id,
                    "agentId": self.agent_id,
                    "messageId": prompt.id,
                    "text": prompt.text,
                    "images": prompt.images,
                }))
                .await
                .is_ok();
        }
    }

    async fn settled(&mut self, settled: Settled) {
        let Settled {
            link,
            place,
            agent_id,
            agent,
            cursor,
            rows,
        } = settled;
        self.link = Some(link);
        self.ping_at = Instant::now() + PING;
        self.agent_id = agent_id;
        if self.heard.as_ref().is_none_or(|heard| heard.place != place) {
            let (listening, calls) = desk::listen(&place);
            self.heard = Some(Heard {
                place,
                calls,
                _listening: listening,
            });
        }
        if let Some(why) = self.lost.take() {
            self.emit(Event::Item(provider::resuming_item(
                self.tries, TRIES, &why,
            )));
        }
        self.tries = 0;
        let seen = self.cursor.replace(cursor).unwrap_or_default();
        if !self.delivered {
            self.text = None;
        }
        for row in rows {
            self.missed(row, seen.seq);
        }
        if self.cursor.as_ref().is_some_and(|cursor| cursor.seq == 0)
            && let Some(prompt) = self.prompts.front_mut().filter(|prompt| !prompt.introduced)
        {
            prompt.introduced = true;
            let has_handoff = prompt.text.starts_with("[In-place handoff from ")
                || prompt.text.starts_with("[Handoff context from ");
            let past = (!has_handoff)
                .then(|| history(&self.shared, &self.want.worker))
                .flatten();
            prompt.text = [self.intro.as_deref(), past.as_deref(), Some(&prompt.text)]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("\n\n");
        }
        self.note(&agent);
        self.sync_asks(&agent);
        let left = self.delivered
            && self.prompts.is_empty()
            && !matches!(agent["status"].as_str(), Some("running" | "initializing"));
        if left {
            let outcome = match ended_as(&agent) {
                Ended::Completed => Outcome::Completed,
                Ended::Canceled => Outcome::Canceled,
                Ended::Failed(why) => {
                    self.last_error.get_or_insert(why);
                    self.failure()
                }
            };
            return self.end(outcome, false);
        }
        for prompt in &mut self.prompts {
            prompt.sent = false;
        }
        self.flush().await;
    }

    fn sync_asks(&mut self, agent: &Value) {
        let asked = agent["pendingPermissions"].as_array();
        let now: HashSet<&str> = asked
            .into_iter()
            .flatten()
            .filter_map(|ask| ask["id"].as_str())
            .collect();
        let gone: Vec<String> = self
            .asks
            .iter()
            .filter(|id| !now.contains(id.as_str()))
            .cloned()
            .collect();
        for id in gone {
            self.asks.remove(&id);
            self.emit(Event::Settled(id));
        }
        for ask in asked.into_iter().flatten() {
            self.asked(ask);
        }
    }

    fn asked(&mut self, ask: &Value) {
        let Some(id) = ask["id"].as_str() else {
            return;
        };
        let answered = self.answers.iter().any(|(answered, _)| answered == id);
        if !answered && !id.starts_with(FOLDER_ASK) && self.asks.insert(id.to_owned()) {
            self.emit(Event::Asked(ask.clone()));
        }
    }

    fn not_settled(&mut self, Unsettled { why, gone }: Unsettled) {
        if !self.busy {
            return;
        }
        let begun = self.may_have_begun_there() && !gone;
        if begun && self.tries < TRIES {
            return self.try_again(why);
        }
        self.end(Outcome::failed_with(FailureKind::Fatal, why), begun);
    }

    fn lost(&mut self, why: &str) {
        self.link = None;
        if self.busy {
            if self.cancel_by.is_some() {
                self.end(Outcome::Canceled, true);
            } else {
                self.try_again(super::link::cannot_reach(&self.want.peer, why));
            }
        }
    }

    fn try_again(&mut self, why: String) {
        self.tries += 1;
        let wait = wait_before(self.tries);
        self.retry_at = Some(Instant::now() + wait);
        self.emit(Event::Item(provider::retry_item(
            self.tries,
            TRIES,
            None,
            &why,
            wait.as_millis() as u64,
            "aries",
            true,
        )));
        self.lost = Some(why);
    }

    fn end(&mut self, outcome: Outcome, left_running: bool) {
        self.prompts.clear();
        self.answers.clear();
        self.asks.clear();
        self.folder.clear();
        self.held = None;
        self.lost = None;
        self.retry_at = None;
        self.cancel_by = None;
        self.tries = 0;
        self.delivered = false;
        self.idle_at = Instant::now() + IDLE;
        if left_running {
            self.link = None;
        }
        if std::mem::take(&mut self.busy) {
            if !left_running {
                self.emit(Event::Peer(json!({"busy": false})));
            }
            self.emit(Event::Idle(outcome));
        }
    }

    fn failure(&mut self) -> Outcome {
        let why = self
            .last_error
            .take()
            .or_else(|| {
                self.held
                    .take()
                    .and_then(|item| item["message"].as_str().map(str::to_owned))
            })
            .unwrap_or_else(|| "The turn failed".to_owned());
        let message = format!("{}: {why}", self.want.peer.name);
        let kind = match self.lifts.take() {
            Some(lifts) => FailureKind::UsageLimit { lifts },
            None => match provider::classify_failure(None, &why) {
                kind @ (FailureKind::Auth | FailureKind::RateLimited) => kind,
                _ => FailureKind::Fatal,
            },
        };
        Outcome::failed_with(kind, message)
    }

    fn folder_said(&mut self, call: FolderCall) {
        match call {
            FolderCall::Ask { id, ask, answer } => {
                let id = format!("{FOLDER_ASK}{id}");
                let card = folder_card(&id, &self.want.peer, &ask);
                self.folder.insert(id, answer);
                self.emit(Event::Asked(card));
            }
            FolderCall::Gone(id) => {
                let id = format!("{FOLDER_ASK}{id}");
                if self.folder.remove(&id).is_some() {
                    self.emit(Event::Settled(id));
                }
            }
        }
    }

    async fn heard(&mut self, mut message: Value) {
        let kind = message["type"].as_str().unwrap_or_default().to_owned();
        let mut payload = message["payload"].take();
        match kind.as_str() {
            "agent_update" if payload["agent"]["id"] == self.agent_id.as_str() => {
                self.note(&payload["agent"]);
            }
            "agent_stream" if payload["agentId"] == self.agent_id.as_str() => {
                if let Some(seq) = payload["seq"].as_u64() {
                    let epoch = payload["epoch"].as_str().unwrap_or_default();
                    let at = self.cursor.get_or_insert_default();
                    if at.epoch == epoch && seq <= at.seq {
                        return;
                    }
                    *at = Cursor {
                        epoch: epoch.to_owned(),
                        seq,
                    };
                }
                let event = payload["event"].take();
                self.streamed(event).await;
            }
            "rpc_error" => {
                let refused = self
                    .prompts
                    .iter()
                    .any(|prompt| payload["requestId"] == prompt.id.as_str());
                if refused {
                    let why = payload["error"].as_str().unwrap_or("It refused").to_owned();
                    self.last_error = Some(why);
                    let outcome = self.failure();
                    self.end(outcome, self.delivered);
                }
            }
            _ => {}
        }
    }

    async fn streamed(&mut self, mut event: Value) {
        match event["type"].as_str().unwrap_or_default() {
            "timeline" => {
                let seq = self.cursor.as_ref().map_or(0, |cursor| cursor.seq);
                self.item(event["item"].take(), seq);
            }
            "turn_started" if !self.busy => {
                self.busy = true;
                self.delivered = true;
                self.emit(Event::Peer(json!({"busy": true})));
                self.emit(Event::Busy);
            }
            "turn_completed" | "turn_canceled" | "turn_failed" if !self.prompts.is_empty() => {
                self.cancel_by = None;
            }
            "turn_completed" => self.end(Outcome::Completed, false),
            "turn_canceled" => self.end(Outcome::Canceled, false),
            "turn_failed" => {
                if self.lifts.is_some()
                    && let Some(link) = &mut self.link
                {
                    let _ = link
                        .send(json!({
                            "type": "agent.continue.cancel.request",
                            "agentId": self.agent_id,
                        }))
                        .await;
                }
                let outcome = self.failure();
                self.end(outcome, false);
            }
            "permission_requested" => self.asked(&event["request"]),
            "permission_resolved" => {
                let id = event["requestId"].as_str().unwrap_or_default();
                if self.asks.remove(id) {
                    self.emit(Event::Settled(id.to_owned()));
                }
            }
            _ => {}
        }
    }

    fn note(&mut self, agent: &Value) {
        self.last_error = agent["lastError"].as_str().map(str::to_owned);
        self.lifts = agent["continueAt"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .map(|at| at.timestamp());
        if agent["lastUsage"].is_object() {
            self.emit(Event::Usage(agent["lastUsage"].clone()));
        }
        if self.want.model.is_none()
            && let Some(model) = agent["model"].as_str().filter(|model| !model.is_empty())
        {
            self.emit(Event::Model(model.to_owned()));
        }
        if let Some(mode) = agent["currentModeId"].as_str()
            && mode != self.want.mode
            && self.busy
            && self.delivered
            && may_become(&self.want, mode)
        {
            self.want.mode = mode.to_owned();
            self.emit(Event::Mode(mode.to_owned()));
        }
    }

    fn missed(&mut self, row: Row, seen: u64) {
        let Row {
            start,
            end,
            mut item,
        } = row;
        if is_text(&item) {
            let told = match &self.text {
                Some(text) if text.start == start && item["type"] == text.kind.as_str() => text.len,
                _ if start <= seen => return,
                _ => 0,
            };
            let whole = item["text"].as_str().unwrap_or_default();
            let len = whole.len();
            let rest = whole.get(told..).unwrap_or_default().to_owned();
            self.text = Some(Text {
                kind: item["type"].as_str().unwrap_or_default().to_owned(),
                start,
                len,
            });
            if !rest.is_empty() {
                item["text"] = json!(rest);
                self.emit(Event::Item(item));
            }
            return;
        }
        self.item(item, end);
    }

    fn item(&mut self, item: Value, seq: u64) {
        if is_text(&item) {
            let kind = item["type"].as_str().unwrap_or_default();
            let len = item["text"].as_str().map_or(0, str::len);
            match &mut self.text {
                Some(text) if text.kind == kind => text.len += len,
                _ => {
                    self.text = Some(Text {
                        kind: kind.to_owned(),
                        start: seq,
                        len,
                    });
                }
            }
            return self.emit(Event::Item(item));
        }
        let makes_row = match item["type"].as_str() {
            Some("tool_call") => item["callId"]
                .as_str()
                .is_none_or(|id| self.calls.insert(id.to_owned())),
            Some("todo") => !std::mem::replace(&mut self.todo, true),
            Some("compaction") => item["compactionId"]
                .as_str()
                .is_none_or(|id| self.calls.insert(format!("compaction:{id}"))),
            _ => true,
        };
        if makes_row {
            self.text = None;
        }
        match item["type"].as_str() {
            Some("user_message") => {
                self.todo = false;
                self.prompts
                    .retain(|prompt| item["messageId"] != prompt.id.as_str());
                self.delivered = true;
            }
            Some("error") => self.held = Some(item),
            _ => self.emit(Event::Item(item)),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Ended {
    Completed,
    Canceled,
    Failed(String),
}

pub(super) fn ended_as(agent: &Value) -> Ended {
    let execution = &agent["execution"];
    let phase = execution["phase"].as_str();
    if phase == Some("canceled") {
        return Ended::Canceled;
    }
    let why = agent["lastError"].as_str();
    if why.is_none() && !matches!(phase, Some("failed" | "interrupted")) {
        return Ended::Completed;
    }
    Ended::Failed(
        why.or_else(|| execution["detail"].as_str())
            .unwrap_or("The turn was cut short there")
            .to_owned(),
    )
}

pub(super) fn may_become(want: &Want, mode: &str) -> bool {
    let (now, next) = (
        provider::mode_rank(FAMILY, &want.mode),
        provider::mode_rank(FAMILY, mode),
    );
    !want.read_only && (next < 4 || next <= now)
}
