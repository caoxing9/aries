//! Claude Code, as a program drives it: `claude -p` reading and writing
//! a stream of JSON, with the control requests that go both ways on it
//! (it asks whether a tool may run; it is told to stop, to change mode
//! or model).
//!
//! One process serves a conversation's turns one after another, and a
//! message sent while a turn runs goes into that turn. Which account
//! and endpoint it uses is Claude Code's own to say (its login, its
//! settings files), unless the provider's settings name another.

use super::{
    Command, Emit, Event, IDLE, Outcome, Process, Start,
    diff::{self, clip},
    tool,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io,
};
use tokio::sync::mpsc::UnboundedReceiver;

/// A permission the CLI waits on: its control request, and what it was
/// about to run.
struct Ask {
    request: String,
    tool: String,
    input: Value,
    /// The rules Claude Code offers to keep, so as not to ask again.
    suggestions: Value,
    /// An MCP server's elicitation, in Codex's shape
    /// ([`super::elicitation`]).
    elicitation: Option<Value>,
}

/// A task of Claude Code's list: its number once known, the call that
/// made it, what it says, its wording while under way, and how it stands.
struct Task {
    id: Option<String>,
    call: String,
    subject: String,
    active: Option<String>,
    status: String,
}

/// A call begun and not answered: its tool and input, and the agent
/// that made it if that is one this conversation's agent started (by
/// the call that started it).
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
    /// A turn is underway.
    busy: bool,
    /// The CLI says when it starts and stops working, so its word is
    /// taken over the end of one result.
    states: bool,
    /// The turn underway was told to stop.
    stopping: bool,
    /// Messages sent into a turn underway that Claude Code has not taken
    /// yet (it says when it does, `--replay-user-messages`), by id: one
    /// sent as the turn ends can fall between it and the next, taken by
    /// neither.
    unheard: Vec<(String, Value)>,
    /// When to send again what is still unheard, once nothing is underway.
    recheck: Option<tokio::time::Instant>,
    /// How the turn underway has gone, by its last result.
    outcome: Outcome,
    /// What was set needs a new process, once this turn is over.
    restart: bool,
    calls: HashMap<String, Call>,
    /// Claude Code's task list (`TaskCreate`, `TaskUpdate`), shown as a
    /// todo list: each change sends the whole of it again.
    tasks: Vec<Task>,
    /// Agents this one started whose last item was text: their next
    /// message starts a new paragraph.
    wordy: HashSet<String>,
    /// The calls that started agents, and those of them Claude Code
    /// runs in the background: such a call is answered as soon as its
    /// agent has started, and the agent says later how it ended.
    agents: HashSet<String>,
    background: HashSet<String>,
    /// Whether the work it last said goes on in the background (commands,
    /// not agents) is any: that work goes with the process, which says
    /// nothing more of it, so the process is not let go for being idle
    /// while it lasts, and the list is emptied as the process goes.
    working: bool,
    /// The command of each command run in the background, by Claude
    /// Code's id for it (its call's answer says the id): Claude Code's
    /// list of background work names a command's purpose, not the command.
    commands: HashMap<String, String>,
    /// That list as Claude Code last sent it, to send again once a
    /// command's id is known (the list can come before the call's answer).
    listed: Vec<Value>,
    /// A rewind of files asked of Claude Code and not answered: the
    /// request, the message, and whether the conversation goes back too.
    rewinding: Option<(String, String, bool)>,
    /// The request that asks Claude Code what it is (its commands).
    introduced: Option<String>,
    /// The request for the session's title (Claude Code's own: the name
    /// it was given, else the title its small model made, kept in the
    /// session's record), and whether this process asked for it.
    titling: Option<String>,
    titled: bool,
    /// Messages whose text came as it was written.
    streamed: HashSet<String>,
    asks: HashMap<String, Ask>,
    /// MCP elicitations allowed for this session, by server and subject:
    /// Claude Code does not keep a reply's `_meta.persist`, so they are
    /// answered here when asked again.
    granted: HashSet<(String, String)>,
    /// The last item sent was reply text, and a block of it has begun
    /// with nothing sent yet: the next text starts a new paragraph.
    spoke: bool,
    /// The user message last sent, to send again in a new session.
    sent: Option<Value>,
    /// This turn already went on in a new session.
    renewed: bool,
    fresh: bool,
    /// A notice about the endpoint not answering went out this turn.
    retries: u32,
    /// The plan's usage limit is reached: when it lifts (Unix seconds).
    limited: Option<i64>,
    /// Claude Code is compacting, and that was said.
    compacting: bool,
    requests: u64,
    /// The model answering, the tokens its last request held, and what
    /// this process has cost so far.
    model: String,
    context: u64,
    spent: f64,
}

/// How long after a turn ends a message Claude Code did not take waits
/// for it before it is sent again.
const UNHEARD_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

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
        busy: false,
        states: false,
        stopping: false,
        unheard: Vec::new(),
        recheck: None,
        outcome: Outcome::Completed,
        restart: false,
        calls: HashMap::new(),
        tasks: Vec::new(),
        wordy: HashSet::new(),
        agents: HashSet::new(),
        background: HashSet::new(),
        working: false,
        commands: HashMap::new(),
        listed: Vec::new(),
        introduced: None,
        titling: None,
        titled: false,
        rewinding: None,
        streamed: HashSet::new(),
        asks: HashMap::new(),
        granted: HashSet::new(),
        spoke: false,
        sent: None,
        renewed: false,
        fresh: false,
        retries: 0,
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
                    // It ended before it read what was written: why it
                    // ended (its exit, what it said) is the turn's end,
                    // not the closed pipe.
                    Err(error) if error.kind() == io::ErrorKind::BrokenPipe && claude.process.is_some() => {
                        claude.busy = true;
                        claude.stopped().await;
                    }
                    Err(error) => claude.fail(error.to_string()),
                    Ok(()) => {}
                }
            }
            line = super::line(&mut claude.process) => match line {
                Some(line) => {
                    if let Err(error) = claude.read(&line).await {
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
            // Not while work it started goes on in the background (a
            // command, an agent): that work goes with the process, and
            // the agent would not hear how it ended.
            _ = tokio::time::sleep(IDLE), if claude.process.is_some() && !claude.busy && claude.recheck.is_none()
                && !claude.working && claude.background.is_empty() => claude.close(),
        }
    }
}

/// The text of a tool's result: a string, or the text blocks of a list.
pub(crate) fn said(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// A call as the timeline shows it, by what the tool does.
/// The calls shown as they begin to be written (`streaming`): the plain
/// ones. A task list, an agent, a plan or a question show otherwise, whole.
const EARLY_CALLS: &[&str] = &[
    "Bash",
    "Read",
    "Edit",
    "MultiEdit",
    "Write",
    "NotebookEdit",
    "Grep",
    "Glob",
    "WebSearch",
    "WebFetch",
];

pub(crate) fn detail(name: &str, input: &Value) -> Value {
    let field = |key: &str| input[key].clone();
    match name {
        "Bash" => json!({"type":"shell","command":field("command")}),
        "Read" => {
            json!({"type":"read","filePath":field("file_path"),"offset":field("offset"),"limit":field("limit")})
        }
        "Edit" => {
            let old = input["old_string"].as_str();
            let new = input["new_string"].as_str();
            if old.is_some() || new.is_some() {
                diff::edit_from_texts(
                    field("file_path"),
                    old.unwrap_or_default(),
                    new.unwrap_or_default(),
                )
            } else {
                json!({"type":"edit","filePath":field("file_path")})
            }
        }
        "MultiEdit" => {
            if let Some(edits) = input["edits"].as_array().filter(|list| !list.is_empty()) {
                let mut combined = String::new();
                let mut total_added = 0u64;
                let mut total_removed = 0u64;
                for edit in edits {
                    let old = edit["old_string"].as_str().unwrap_or_default();
                    let new = edit["new_string"].as_str().unwrap_or_default();
                    let (chunk, added, removed) = diff::unified_diff(old, new);
                    total_added += added;
                    total_removed += removed;
                    combined.push_str(&chunk);
                }
                json!({
                    "type": "edit",
                    "filePath": field("file_path"),
                    "unifiedDiff": clip(&combined),
                    "addedLines": total_added,
                    "removedLines": total_removed,
                })
            } else {
                let old = input["old_string"].as_str();
                let new = input["new_string"].as_str();
                if old.is_some() || new.is_some() {
                    diff::edit_from_texts(
                        field("file_path"),
                        old.unwrap_or_default(),
                        new.unwrap_or_default(),
                    )
                } else {
                    json!({"type":"edit","filePath":field("file_path")})
                }
            }
        }
        "NotebookEdit" => match input["new_source"].as_str() {
            Some(source) if input["edit_mode"].as_str() != Some("delete") => {
                diff::edit_from_texts(field("notebook_path"), "", source)
            }
            _ => json!({"type":"edit","filePath":field("notebook_path")}),
        },
        "Write" => match input["content"].as_str() {
            Some(content) => diff::write_detail(field("file_path"), content),
            None => json!({"type":"write","filePath":field("file_path")}),
        },
        "Grep" => json!({"type":"search","query":field("pattern"),"toolName":"grep"}),
        "Glob" => json!({"type":"search","query":field("pattern"),"toolName":"glob"}),
        "WebSearch" => json!({"type":"search","query":field("query"),"toolName":"web_search"}),
        "WebFetch" => json!({"type":"fetch","url":field("url"),"prompt":field("prompt")}),
        "Task" | "Agent" => json!({"type":"sub_agent","subAgentType":field("subagent_type"),
            "description":field("description"),"log":""}),
        "ExitPlanMode" => json!({"type":"plan","text":field("plan")}),
        _ => crate::borrow::detail(name, input)
            .unwrap_or_else(|| json!({"type":"unknown","input":input})),
    }
}

/// `detail` with what the call came back with: `text` as the model got
/// it, `result` as Claude Code describes it to a program.
fn raw_shell_output(text: &str, result: &Value) -> String {
    let output = match (result["stdout"].as_str(), result["stderr"].as_str()) {
        (Some(out), Some(err)) if !err.is_empty() && !out.is_empty() => {
            format!("{out}\n{err}")
        }
        (Some(out), Some(err)) => format!("{out}{err}"),
        _ => text.to_owned(),
    };
    if output.is_empty() {
        text.to_owned()
    } else {
        output
    }
}

#[cfg(test)]
pub(crate) fn answered(detail: Value, text: &str, result: &Value, failed: bool) -> Value {
    answered_named("", detail, text, result, failed)
}

pub(crate) fn answered_named(
    name: &str,
    mut detail: Value,
    text: &str,
    result: &Value,
    failed: bool,
) -> Value {
    let status = if failed { "failed" } else { "completed" };
    match detail["type"].as_str() {
        Some("shell") => {
            let raw = raw_shell_output(text, result);
            if raw.len() > diff::KEPT {
                crate::orchestration::brief::attach_orch_metadata_from_raw(
                    name,
                    status,
                    &mut detail,
                    &Value::String(raw.clone()),
                );
            }
            detail["output"] = json!(clip(&raw));
            if failed
                && let Some(code) = text
                    .strip_prefix("Exit code ")
                    .and_then(|rest| rest.split_whitespace().next())
                    .and_then(|code| code.parse::<i64>().ok())
            {
                detail["exitCode"] = json!(code);
            }
        }
        Some("read") => {
            detail["content"] = json!(clip(
                result
                    .pointer("/file/content")
                    .and_then(Value::as_str)
                    .unwrap_or(text)
            ));
        }
        Some("edit") => {
            if let Some((patch, added, removed)) = diff::from_hunks(&result["structuredPatch"]) {
                detail["unifiedDiff"] = json!(clip(&patch));
                detail["addedLines"] = json!(added);
                detail["removedLines"] = json!(removed);
                if let Some(obj) = detail.as_object_mut() {
                    obj.remove("oldString");
                    obj.remove("newString");
                }
            }
        }
        Some("write") => {
            if let Some((patch, added, removed)) = diff::from_hunks(&result["structuredPatch"]) {
                detail["unifiedDiff"] = json!(clip(&patch));
                detail["addedLines"] = json!(added);
                detail["removedLines"] = json!(removed);
            } else if let (Some(orig), Some(new)) =
                (result["originalFile"].as_str(), result["content"].as_str())
            {
                let (patch, added, removed) = diff::unified_diff(orig, new);
                detail["unifiedDiff"] = json!(clip(&patch));
                detail["addedLines"] = json!(added);
                detail["removedLines"] = json!(removed);
            }
        }
        Some("search") => {
            detail["content"] = json!(clip(text));
            if result["filenames"].is_array() {
                detail["filePaths"] = result["filenames"].clone();
            }
        }
        Some("fetch") => detail["result"] = json!(clip(result["result"].as_str().unwrap_or(text))),
        Some("unknown") => {
            if text.len() > diff::KEPT {
                crate::orchestration::brief::attach_orch_metadata_from_raw(
                    name,
                    status,
                    &mut detail,
                    &Value::String(text.to_owned()),
                );
            }
            detail["output"] = json!(clip(text));
        }
        _ => {}
    }
    detail
}

/// The answers a client gave to `AskUserQuestion`, under the questions
/// themselves: a client files each under its question's header, and
/// Claude Code reads them by the question's text.
fn answers(mut input: Value) -> Value {
    let Some(given) = input["answers"].as_object().cloned() else {
        return input;
    };
    let mut filed = serde_json::Map::new();
    for question in input["questions"].as_array().into_iter().flatten() {
        let Some(text) = question["question"].as_str() else {
            continue;
        };
        let header = question["header"]
            .as_str()
            .filter(|header| !header.is_empty())
            .unwrap_or(text);
        if let Some(answer) = given.get(text).or_else(|| given.get(header)) {
            filed.insert(text.to_owned(), answer.clone());
        }
    }
    input["answers"] = Value::Object(filed);
    input
}

impl Claude {
    fn item(&mut self, item: Value) {
        super::emit_item(&mut self.emit, &mut self.spoke, item);
    }

    fn reply(&mut self, text: &str) {
        super::emit_reply(&mut self.emit, &mut self.fresh, &mut self.spoke, text);
    }

    async fn send(&mut self, message: Value) -> io::Result<()> {
        super::send(&mut self.process, &message).await
    }

    async fn control(&mut self, request: Value) -> io::Result<()> {
        self.requests += 1;
        let id = format!("aries-{}", self.requests);
        self.send(json!({"type":"control_request","request_id":id,"request":request}))
            .await
    }

    /// Takes the conversation back to before `message`: a new session
    /// whose record is this one's up to that message, which Claude Code
    /// resumes in its place. The old record stays as it is.
    fn cut(&mut self, message: &str) -> Result<(), String> {
        let session = self
            .start
            .session
            .clone()
            .ok_or("This conversation has not started")?;
        self.close();
        let fresh = crate::history::cut(&self.start.settings, &session, message)?;
        self.context = 0;
        // Back to before the first message: the next one begins a session.
        self.start.session = fresh.clone();
        (self.emit)(Event::Session(fresh.unwrap_or_default()));
        Ok(())
    }

    /// Claude Code has no record of the session it was asked to resume
    /// (removed, or never written): once a turn, the conversation goes on in
    /// a session of its own, the message sent again.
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
            // Native `--fork-session` failed (e.g. parent session not yet flushed to disk):
            // seamlessly fall back to a fresh session carrying `fork_fallback_context` via
            // `--append-system-prompt` without surfacing a lost-session warning.
            message["session_id"] = json!("");
            self.open().await?;
            return self.send(message).await;
        }
        // What was said before goes with the message, as text: the new
        // session knows it from that (T3 Code's handoff).
        let earlier = self
            .start
            .record
            .as_deref()
            .and_then(|record| super::earlier(record, 60_000));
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
                content.insert(0, json!({"type":"text","text":format!(
                    "This conversation began in a session that is no longer there. What was said in it, for context (do not answer it; answer the message after it):\n\n<earlier_conversation>\n{earlier}\n</earlier_conversation>"
                )}));
            }
        }
        message["session_id"] = json!("");
        self.open().await?;
        self.send(message).await
    }

    /// Lets the process go; what it cost stays counted.
    fn close(&mut self) {
        self.process = None;
        self.start.cost += self.spent;
        self.spent = 0.0;
        self.calls.clear();
        self.agents.clear();
        self.background.clear();
        self.commands.clear();
        self.listed.clear();
        if std::mem::take(&mut self.working) {
            (self.emit)(Event::Background(json!([])));
        }
        self.wordy.clear();
        self.streamed.clear();
        self.restart = false;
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
        // Its guess at the next message, once a turn is over (an option a
        // CLI without it ignores).
        let suggestions = self.experiments.settings.get().suggestions;
        self.control(json!({"subtype":"initialize","promptSuggestions":suggestions}))
            .await
    }

    /// What Claude Code did not take sends again as a turn of its own,
    /// once; nothing while a turn is underway (it may yet take it).
    async fn send_unheard(&mut self) -> io::Result<()> {
        self.recheck = None;
        if self.busy || self.unheard.is_empty() {
            return Ok(());
        }
        let unheard = std::mem::take(&mut self.unheard);
        self.open().await?;
        self.begin();
        for (_, mut message) in unheard {
            // Under its own id still (a rewind names it); not watched
            // again: a second loss is the CLI's to say.
            message["session_id"] = json!(self.start.session.clone().unwrap_or_default());
            self.send(message).await?;
        }
        Ok(())
    }

    fn begin(&mut self) {
        self.busy = true;
        self.stopping = false;
        self.outcome = Outcome::Completed;
        self.retries = 0;
        self.renewed = false;
        (self.emit)(Event::Busy);
    }

    /// The turn underway is over (nothing, if none is).
    fn idle(&mut self) {
        if !self.busy {
            return;
        }
        self.busy = false;
        self.compacting = false;
        self.spoke = false;
        self.streamed.clear();
        self.sent = None;
        for id in std::mem::take(&mut self.asks).into_keys() {
            (self.emit)(Event::Settled(id));
        }
        (self.emit)(Event::Idle(std::mem::replace(
            &mut self.outcome,
            Outcome::Completed,
        )));
        // A message sent as the turn ended that Claude Code did not take
        // (it starts the next turn with one it queued at once): a moment
        // later, it is sent again.
        if !self.unheard.is_empty() {
            self.recheck = Some(tokio::time::Instant::now() + UNHEARD_WAIT);
        }
        if self.restart {
            self.close();
        }
    }

    /// Something of ours went wrong (the CLI could not be started or
    /// written to): the process goes, and the turn with it.
    fn fail(&mut self, error: String) {
        self.close();
        self.busy = true;
        self.outcome = Outcome::failed(error);
        self.idle();
    }

    /// The process ended by itself.
    async fn stopped(&mut self) {
        let Some(process) = self.process.take() else {
            return;
        };
        let why = process.ended().await;
        if self.busy
            && !self.stopping
            && !self.renewed
            && !self.spoke
            && self.start.fork_from.is_some()
        {
            eprintln!(
                "claude: native --fork-session exited early ({why}), falling back to portable context"
            );
            if let Err(error) = self.renew().await {
                self.outcome = Outcome::failed(error.to_string());
                self.idle();
            }
            return;
        }
        self.close();
        if self.busy {
            if !self.stopping {
                self.outcome = Outcome::failed(format!("Claude Code stopped ({why})"));
            } else {
                self.outcome = Outcome::Canceled;
            }
            self.idle();
        }
    }

    async fn command(&mut self, command: Command) -> io::Result<()> {
        match command {
            Command::Prompt { id, text, images } => {
                let compact =
                    images.is_empty() && text.split_whitespace().next() == Some("/compact");
                // Words and pictures in the order they were written; words
                // alone as a string.
                let content = if images.is_empty() {
                    json!(text)
                } else {
                    let mut content = Vec::new();
                    for piece in super::pieces(&text, &images) {
                        content.push(match piece {
                            super::Piece::Text(words) => json!({"type":"text","text":words}),
                            super::Piece::Image(image) => {
                                let (mime, _, data) = super::image(image)?;
                                json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
                            }
                        });
                    }
                    json!(content)
                };
                self.open().await?;
                // Into a turn underway: Claude Code queues it for the next.
                let steering = self.busy;
                if !self.busy {
                    self.begin();
                    if compact {
                        self.compacting = true;
                        self.item(super::compaction::manual());
                    }
                }
                let mut message = json!({"type":"user","message":{"role":"user","content":content},
                    "parent_tool_use_id":null,"session_id":self.start.session.clone().unwrap_or_default()});
                // Recorded by Claude Code under the message's own id,
                // so a rewind can name it.
                if uuid::Uuid::parse_str(&id).is_ok() {
                    message["uuid"] = json!(id);
                }
                self.sent = Some(message.clone());
                if steering && uuid::Uuid::parse_str(&id).is_ok() {
                    self.unheard.push((id, message.clone()));
                }
                self.send(message).await?;
                // Its title, asked once a message says enough to name the
                // conversation by ("hi" does not): one already kept is
                // answered at once, without the model. Not asked of a CLI
                // already gone, which says why itself as it ends.
                if !self.titled && text.trim().chars().count() >= 10 {
                    self.titled = true;
                    self.titling = Some(format!("aries-{}", self.requests + 1));
                    let asked = json!({"subtype":"generate_session_title",
                        "description":text,"persist":true});
                    if self.control(asked).await.is_err() {
                        self.titling = None;
                    }
                }
                Ok(())
            }
            Command::Interrupt => {
                if !self.busy {
                    return Ok(());
                }
                self.stopping = true;
                // Stopped: what was waiting for the turn is not sent again.
                self.unheard.clear();
                self.control(json!({"subtype":"interrupt"})).await
            }
            Command::Answer { id, response } => {
                let Some(ask) = self.asks.remove(&id) else {
                    return Ok(());
                };
                if let Some(params) = &ask.elicitation {
                    let grant = super::elicitation::grant_of(&response);
                    if matches!(
                        grant,
                        Some(
                            super::elicitation::Grant::Session | super::elicitation::Grant::Always
                        )
                    ) {
                        self.granted.insert(granted_key(params));
                    }
                    let reply = super::elicitation::response(params, grant);
                    (self.emit)(Event::Settled(id));
                    return self
                        .send(json!({"type":"control_response",
                            "response":{"subtype":"success","request_id":ask.request,"response":reply}}))
                        .await;
                }
                let reply = if response["behavior"] == "allow" {
                    let input = response
                        .get("updatedInput")
                        .filter(|input| input.is_object())
                        .cloned()
                        .unwrap_or(ask.input);
                    let mut reply = json!({"behavior":"allow",
                        "updatedInput":if ask.tool == "AskUserQuestion" { answers(input) } else { input }});
                    if response["selectedActionId"] == "allow_always" {
                        reply["updatedPermissions"] = ask.suggestions;
                    }
                    reply
                } else {
                    json!({"behavior":"deny",
                        "message":response["message"].as_str().unwrap_or("The user denied this request.")})
                };
                (self.emit)(Event::Settled(id));
                self.send(json!({"type":"control_response",
                    "response":{"subtype":"success","request_id":ask.request,"response":reply}}))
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
            // An effort is the process's for its life.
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
                if self.busy {
                    (self.emit)(Event::Rewound(Err(
                        "The agent is working: stop it first".into()
                    )));
                    return Ok(());
                }
                // The files first, by a process that has the session as
                // it is; then the conversation, cut where the message is.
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
                if self.busy {
                    self.restart = true;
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
        // When `IsolatedDir` runs with read-only `--add-dir` mounts (`workspace_dir`
        // or `board_shared_dir`), Claude CLI is started in `default` permission mode
        // so every Edit/Write routes through `can_use_tool` -> `policy::evaluate_asked`.
        // Keep `self.start.mode` intact when Claude reports that `default` mode back.
        if reported == "default" && claude_isolated_ro_guarded(&self.start) {
            return None;
        }
        // If an autonomous isolated worker requested `auto` (classifier mode) and
        // this Claude account doesn't offer it (falling back to `default`), upgrade
        // to `acceptEdits` instead of collapsing all the way to Always Ask.
        if reported == "default"
            && self.start.mode == "auto"
            && matches!(
                self.start.access_policy,
                super::AccessPolicy::IsolatedDir {
                    autonomous: true,
                    ..
                }
            )
        {
            self.start.sync_mode("acceptEdits");
            (self.emit)(Event::Mode("acceptEdits".to_owned()));
            return Some(effective_cli_mode(&self.start).to_owned());
        }
        if self.start.access_policy == super::AccessPolicy::ReadOnly && reported != "plan" {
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
        // What an agent it started says is that agent's, not this
        // conversation's: here only the call that started it is shown,
        // and what it does goes to a timeline of its own.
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
            // Said when where the plan's limits stand changes.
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
                    self.send(json!({"type":"control_response",
                        "response":{"subtype":"error","request_id":id,"error":"Not supported by this host"}}))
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
            // A name given it (`/rename`, or by another of its clients).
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
                // Said once: Claude Code says it is at it again and again
                // while one compaction lasts.
                let compacting = event["status"] == "compacting";
                if event["compact_result"] == "failed" {
                    self.item(json!({"type":"compaction","status":"failed","error":event["compact_error"]}));
                } else if event["compact_result"] == "success" && self.compacting {
                    self.item(json!({"type":"compaction","status":"completed"}));
                } else if compacting && !self.compacting {
                    self.item(json!({"type":"compaction","status":"loading",
                        "beforeTokens":(self.context > 0).then_some(self.context)}));
                }
                self.compacting = compacting;
                return restore;
            }
            // An agent it started, as Claude Code keeps track of it.
            Some("task_started") => {
                if let Some(id) = event["tool_use_id"]
                    .as_str()
                    .filter(|id| self.agents.contains(*id))
                {
                    // One in the background is stopped as its task is.
                    let stop = (event["is_backgrounded"] == true).then(|| event["task_id"].clone());
                    if stop.is_some() {
                        self.background.insert(id.to_owned());
                    }
                    (self.emit)(Event::Subagent(json!({"id":id,"status":"running",
                        "title":event["description"],"subtitle":event["subagent_type"],
                        "stopToken":stop})));
                }
            }
            Some("task_notification") => {
                if let Some(id) = event["tool_use_id"]
                    .as_str()
                    .filter(|id| self.agents.contains(*id))
                {
                    self.background.remove(id);
                    let status = match event["status"].as_str() {
                        Some("failed") => "failed",
                        Some("stopped" | "killed") => "canceled",
                        _ => "completed",
                    };
                    (self.emit)(Event::Subagent(json!({"id":id,"status":status})));
                }
            }
            Some("background_tasks_changed") => {
                self.listed = event["tasks"].as_array().cloned().unwrap_or_default();
                self.background_listed();
            }
            Some("compact_boundary") if !event["parent_tool_use_id"].is_string() => {
                self.compacting = false;
                let item = super::compaction::claude_boundary(event);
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
                    Some("running") if !self.busy => self.begin(),
                    Some("idle") => self.idle(),
                    _ => {}
                }
            }
            // Structured API retry progress (updated in place on the timeline).
            Some("api_retry") => {
                self.retries = self.retries.saturating_add(1);
                let attempt = event["attempt"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|&n| n > 0)
                    .unwrap_or(self.retries);
                let max = event["max_retries"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .unwrap_or(0);
                let status = event["error_status"].as_u64();
                let delay_ms = event["retry_delay_ms"].as_u64().unwrap_or(0);
                let why = event["error"].as_str().unwrap_or("");
                self.item(super::retry_item(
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
                self.fresh = true
            }
            // A call begins to be written: it shows now, by its name, not
            // once its input is whole (a long command or file takes the
            // model a while to write, and nothing showed meanwhile). The
            // whole call replaces it by its id (`said`).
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
                    self.reply(event["delta"]["text"].as_str().unwrap_or_default())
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

    /// A message of the agent's, whole: its calls, and its text if that
    /// did not come as it was written.
    fn said(&mut self, event: &Value, within: Option<String>) {
        let message = &event["message"];
        // What Claude Code writes in the model's place when a request
        // fails; the turn's result says the same as its error.
        let stand_in = message["model"] == "<synthetic>" || !event["error"].is_null();
        // The limit that refused the request, also when it stands as it did
        // the last time (no `rate_limit_event` then).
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
                    self.fresh = true;
                    self.reply(block["text"].as_str().unwrap_or_default());
                }
                (Some("thinking"), None) if !streamed => {
                    if let Some(text) = text("thinking") {
                        self.item(json!({"type":"reasoning","text":text}));
                    }
                }
                // An agent it started: its messages come whole.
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

    /// An item of this conversation, or of the agent `within` it.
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
                    json!({"text":todo["content"],"completed":todo["status"] == "completed",
                    "status":todo["status"],"activeForm":todo["activeForm"]})
                })
                .collect();
            return self.within(within, json!({"type":"todo","items":items,"tasks":true}));
        }
        // The agent's own list, not its agents' (theirs are their calls).
        if within.is_none() && matches!(name, "TaskCreate" | "TaskUpdate") {
            self.task_called(id, name, input);
        }
        // A call that starts an agent: that agent is known by the call.
        if matches!(name, "Task" | "Agent") {
            self.agents.insert(id.to_owned());
            (self.emit)(Event::Subagent(json!({"id":id,"status":"running",
                "title":input["description"],"subtitle":input["subagent_type"]})));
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

    /// A task made or changed: the list as it now stands goes out.
    fn task_called(&mut self, call: &str, name: &str, input: &Value) {
        let text = |k: &str| {
            input[k]
                .as_str()
                .map(str::to_owned)
                .filter(|s| !s.trim().is_empty())
        };
        if name == "TaskCreate" {
            // A list all done is over: a task made after it begins another.
            if !self.tasks.is_empty() && self.tasks.iter().all(|t| t.status == "completed") {
                self.tasks.clear();
            }
            self.tasks.push(Task {
                id: None,
                call: call.to_owned(),
                subject: text("subject").unwrap_or_default(),
                active: text("activeForm"),
                status: "pending".to_owned(),
            });
        } else {
            let id = match &input["taskId"] {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => return,
            };
            let Some(at) = self.tasks.iter().position(|t| t.id.as_deref() == Some(&id)) else {
                return;
            };
            if let Some(status) = text("status") {
                if status == "deleted" {
                    self.tasks.remove(at);
                } else {
                    self.tasks[at].status = status;
                }
            }
            if let Some(task) = self
                .tasks
                .get_mut(at)
                .filter(|_| input["status"] != "deleted")
            {
                if let Some(subject) = text("subject") {
                    task.subject = subject;
                }
                if let Some(active) = text("activeForm") {
                    task.active = Some(active);
                }
            }
        }
        let items: Vec<_> = self
            .tasks
            .iter()
            .map(|t| {
                json!({"text": t.subject, "status": t.status, "completed": t.status == "completed",
                    "activeForm": t.active})
            })
            .collect();
        self.item(json!({"type":"todo","items":items,"tasks":true}));
    }

    /// Its number, as Claude Code's answer gives it ("Task #3 created…"):
    /// what later changes name it by. One that failed was never made.
    fn task_created(&mut self, call: &str, text: &str, failed: bool) {
        let Some(at) = self.tasks.iter().position(|t| t.call == call) else {
            return;
        };
        if failed {
            self.tasks.remove(at);
            return;
        }
        self.tasks[at].id = text
            .split_once('#')
            .map(|(_, rest)| {
                rest.chars()
                    .take_while(char::is_ascii_digit)
                    .collect::<String>()
            })
            .filter(|n| !n.is_empty());
    }

    /// What the agent's calls came back with.
    /// The background work Claude Code last listed, out: each command
    /// with its command (from its call, when the list does not say it).
    fn background_listed(&mut self) {
        let tasks: Vec<Value> = self
            .listed
            .iter()
            // Its agents are its sub-agents, shown as those.
            .filter(|task| task["task_type"] != "local_agent")
            .filter_map(|task| {
                let id = task["task_id"].as_str()?;
                let command = task["command"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| self.commands.get(id).cloned());
                Some(json!({"id":id,"kind":task["task_type"],
                    "description":task["description"],"command":command}))
            })
            .collect();
        self.working = !tasks.is_empty();
        (self.emit)(Event::Background(json!(tasks)));
    }

    /// The id Claude Code gives a command it runs in the background, from
    /// the call's answer (`backgroundTaskId`, else its words: "Command
    /// running in background with ID: b4x…").
    fn background_id(text: &str, result: &Value) -> Option<String> {
        if let Some(id) = result["backgroundTaskId"].as_str() {
            return Some(id.to_owned());
        }
        let after = text.split("with ID: ").nth(1)?;
        let id: String = after
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        (!id.is_empty()).then_some(id)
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
            // A command sent to the background: its command kept by its id, and the list said again with it.
            if name == "Bash"
                && input["run_in_background"] == true
                && !failed
                && let (Some(id), Some(command)) = (
                    Self::background_id(&text, &event["tool_use_result"]),
                    input["command"].as_str(),
                )
            {
                self.commands.insert(id.clone(), command.to_owned());
                if self
                    .listed
                    .iter()
                    .any(|task| task["task_id"] == id.as_str())
                {
                    self.background_listed();
                }
            }
            if name == "TaskCreate" {
                self.task_created(
                    block["tool_use_id"].as_str().unwrap_or_default(),
                    &text,
                    failed,
                );
            }
            let detail = answered_named(
                &name,
                detail(&name, &input),
                &text,
                &event["tool_use_result"],
                failed,
            );
            let id = block["tool_use_id"].as_str().unwrap_or_default();
            let item = match (failed, self.stopping) {
                (true, true) => tool(id, &name, "canceled", detail, None),
                (true, false) => tool(id, &name, "failed", detail, Some(&clip(&text))),
                _ => tool(id, &name, "completed", detail, None),
            };
            // The call's answer is its agent's end, unless that agent
            // goes on in the background.
            if self.agents.contains(id) && (failed || !self.background.contains(id)) {
                (self.emit)(Event::Subagent(json!({"id":id,"status":item["status"]})));
            }
            self.within(within, item);
        }
    }

    /// Where the plan's limits stand: `rejected`, one is reached and nothing
    /// is paid beyond it.
    fn limits(&mut self, info: &Value) {
        let reached = info["status"] == "rejected" && info["isUsingOverage"] != true;
        self.limited = info["resetsAt"].as_i64().filter(|_| reached);
    }

    fn result(&mut self, event: &Value) {
        let failed = event["is_error"] == true;
        self.outcome = match (failed, self.stopping) {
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
        // Stopped by the plan's limit: so `api_error` says, or (a CLI from
        // before it) the words.
        if let Outcome::Failed { kind, message } = &mut self.outcome
            && let Some(lifts) = self.limited
            && event["api_error"].as_str().map_or_else(
                || message.contains("limit"),
                |error| error == "usage_limit_reached",
            )
        {
            *kind = super::FailureKind::UsageLimit { lifts };
        }
        self.stopping = false;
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
        (self.emit)(Event::Usage(
            json!({"contextWindowUsedTokens":(self.context > 0).then_some(self.context),
            "contextWindowMaxTokens":window,"totalCostUsd":self.start.cost + self.spent}),
        ));
        if !self.states {
            self.idle();
        }
    }

    async fn ask(&mut self, request: String, asked: &Value) -> io::Result<()> {
        let tool = asked["tool_name"].as_str().unwrap_or_default().to_owned();
        let input = asked["input"].clone();
        let suggestions = asked["permission_suggestions"].clone();
        let (kind, title, actions) = match tool.as_str() {
            "ExitPlanMode" => (
                "plan",
                json!("Plan"),
                json!([{"id":"reject","label":"Reject","behavior":"deny"},
                    {"id":"implement","label":"Implement","behavior":"allow"}]),
            ),
            "AskUserQuestion" => ("question", Value::Null, json!([])),
            // With rules on offer that would stop it asking again, that
            // is a third answer; with none, a client's own two.
            _ if suggestions
                .as_array()
                .is_some_and(|rules| !rules.is_empty()) =>
            {
                (
                    "tool",
                    Value::Null,
                    json!([{"id":"allow","label":"Allow","behavior":"allow"},
                    {"id":"allow_always","label":"Always allow","behavior":"allow"},
                    {"id":"deny","label":"Deny","behavior":"deny"}]),
                )
            }
            _ => ("tool", Value::Null, json!([])),
        };
        let id = crate::state::id();
        let mut payload = json!({"id":id,"provider":"claude","name":tool,"kind":kind,"title":title,
            "input":input,"detail":detail(&tool, &input),"actions":actions});
        // As Codex does: a question holds the turn up only while a plan
        // is being made; otherwise it is let go unanswered after a while.
        if tool == "AskUserQuestion" && self.start.mode != "plan" {
            payload["autoResolveAt"] = json!(super::auto_resolve_at());
        }
        match super::policy::evaluate_asked(&self.start, &payload, false) {
            super::policy::Decision::Allow => {
                return self
                    .send(json!({"type":"control_response",
                        "response":{"subtype":"success","request_id":request,
                            "response":{"behavior":"allow","updatedInput":input}}}))
                    .await;
            }
            super::policy::Decision::Deny { message } => {
                (self.emit)(Event::PolicyDenied {
                    tool: tool.clone(),
                    reason: "policy_denied".to_owned(),
                    message: message.clone(),
                });
                return self
                    .send(json!({"type":"control_response",
                        "response":{"subtype":"success","request_id":request,
                            "response":{"behavior":"deny","message":message}}}))
                    .await;
            }
            super::policy::Decision::Ask => {}
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            id,
            Ask {
                request,
                tool,
                input,
                suggestions,
                elicitation: None,
            },
        );
        Ok(())
    }

    /// An MCP server's elicitation, passed on by Claude Code: a permission
    /// card offering the answers the request has, unless it was allowed
    /// for this session already.
    async fn elicited(&mut self, request: String, asked: &Value) -> io::Result<()> {
        use super::elicitation;
        let params = elicitation_params(asked);
        let reply = |response: Value| {
            json!({"type":"control_response",
                "response":{"subtype":"success","request_id":request,"response":response}})
        };
        if self.granted.contains(&granted_key(&params)) {
            let response = elicitation::response(&params, Some(elicitation::Grant::Session));
            return self.send(reply(response)).await;
        }
        let server = params["serverName"].as_str().unwrap_or("mcp").to_owned();
        let message = params["message"].as_str().unwrap_or_default().to_owned();
        let id = crate::state::id();
        let payload = json!({"id":id,"provider":"claude","name":format!("mcp__{server}"),"kind":"tool",
            "title":elicitation::subject(&params),
            "input":{"message":message,"server":server},
            "detail":{"type":"plain_text","text":message},
            "actions":elicitation::actions(&params)});
        match super::policy::evaluate_asked(&self.start, &payload, false) {
            super::policy::Decision::Allow => {
                let response = elicitation::response(&params, Some(elicitation::Grant::Once));
                return self.send(reply(response)).await;
            }
            super::policy::Decision::Deny { message } => {
                (self.emit)(Event::PolicyDenied {
                    tool: format!("mcp__{server}"),
                    reason: "policy_denied".to_owned(),
                    message,
                });
                return self.send(reply(elicitation::response(&params, None))).await;
            }
            super::policy::Decision::Ask => {}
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

/// Claude Code's `elicitation` control request in Codex's shape, which
/// [`super::elicitation`] reads.
fn elicitation_params(asked: &Value) -> Value {
    json!({
        "serverName": asked["mcp_server_name"],
        "message": asked["message"],
        "mode": asked["mode"].as_str().unwrap_or("form"),
        "url": asked["url"],
        "elicitationId": asked["elicitation_id"],
        "requestedSchema": asked["requested_schema"],
        "_meta": asked["_meta"],
    })
}

/// What a session grant covers: the server and what it asked about.
fn granted_key(params: &Value) -> (String, String) {
    (
        params["serverName"].as_str().unwrap_or_default().to_owned(),
        super::elicitation::subject(params),
    )
}

/// The commands Claude Code has in `cwd` (its own, the project's, its
/// plugins' and skills'), asked of a process started for the question
/// and stopped once it has answered; nothing is sent to a model.
pub async fn commands(settings: &Value, cwd: &str) -> io::Result<Value> {
    let args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    .map(str::to_owned);
    let answer = initialized(settings, cwd, &args).await?;
    Ok(with_skills_marked(answer["commands"].clone()))
}

/// What a Claude Code of its own, started for this and stopped after,
/// answers a client that introduces itself: its commands, its models.
async fn initialized(settings: &Value, cwd: &str, args: &[String]) -> io::Result<Value> {
    let mut process = Some(Process::spawn("claude", settings, cwd, args, &[])?);
    let asking = async {
        if let Some(process) = &mut process {
            process
                .send(&json!({"type":"control_request","request_id":"hello","request":{"subtype":"initialize"}}))
                .await?;
        }
        loop {
            let line = super::line(&mut process)
                .await
                .ok_or_else(|| io::Error::other("Claude Code stopped before answering"))?;
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let response = &event["response"];
            if event["type"] == "control_response" && response["request_id"] == "hello" {
                return Ok(response["response"].clone());
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), asking)
        .await
        .map_err(|_| io::Error::other("Claude Code did not answer in time"))?
}

/// How long Claude Code has to fetch its models (it takes under a second).
const MODELS_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Has Claude Code fetch its model catalog now. Only a process of its own
/// does, in the background, once it finds the one it keeps gone stale: so
/// that is marked stale, and a process started, with none of the user's MCP
/// servers or hooks, and stopped once the new one is written. Nothing is
/// sent to a model.
///
/// On a setup token it fetches none: the models it answers with are kept.
pub(crate) async fn refresh_models(settings: &Value) -> Result<(), String> {
    let args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--strict-mcp-config",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ]
    .map(str::to_owned);
    let cwd = std::env::var("HOME").unwrap_or_else(|_| "/".to_owned());
    if crate::models::claude_token(settings).is_some() {
        let answer = initialized(settings, &cwd, &args)
            .await
            .map_err(|error| error.to_string())?;
        return crate::models::keep_claude(settings, &answer["models"]);
    }
    let before = crate::models::claude_fetched(settings);
    crate::models::expire_claude(settings);
    let mut process =
        Process::spawn("claude", settings, &cwd, &args, &[]).map_err(|error| error.to_string())?;
    let fetched = async {
        loop {
            if crate::models::claude_fetched(settings) > before {
                return Ok(());
            }
            if let Ok(Some(status)) = process.child.try_wait() {
                return Err(format!(
                    "Claude Code stopped before it had its models: {status}"
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(MODELS_WAIT, fetched)
        .await
        .map_err(|_| "Claude Code did not fetch its models in time".to_owned())?
}

/// Claude Code's commands with its skills marked as Codex's are (`"kind":"skill"`), so a slash further in a message,
/// where only a skill is offered, finds them: a skill is anything not built in (the user's, a project's, a plugin's), or
/// a built-in one Claude Code describes for its menu (its bundled skills: `dataviz`, `simplify`, …). A version that
/// does not say what is built in is left as it is.
pub(crate) fn with_skills_marked(mut commands: Value) -> Value {
    let Some(list) = commands.as_array_mut() else {
        return commands;
    };
    if !list.iter().any(|c| c.get("builtin").is_some()) {
        return commands;
    }
    for command in list.iter_mut() {
        let skill = command["builtin"] != true || command.get("menuDescription").is_some();
        if skill
            && command.get("kind").is_none()
            && let Some(map) = command.as_object_mut()
        {
            map.insert("kind".into(), json!("skill"));
        }
    }
    commands
}

/// Tools stripped natively via `--disallowedTools` when running Claude under
/// `AccessPolicy::ReadOnly` (`/btw` side chats, cross-model reviews, read-only
/// delegations): keeps Read/Grep/Glob/LS/NotebookRead with zero permission popups.
const READ_ONLY_DISALLOWED_TOOLS: &[&str] = &[
    "Edit",
    "Write",
    "MultiEdit",
    "NotebookEdit",
    "Bash",
    "ExitPlanMode",
    "EnterPlanMode",
    "Agent",
    "Task",
    "WebFetch",
    "WebSearch",
];

fn claude_isolated_ro_guarded(start: &Start) -> bool {
    matches!(
        &start.access_policy,
        super::AccessPolicy::IsolatedDir {
            run_dir,
            workspace_dir,
            board_shared_dir,
            git_dir,
            autonomous: true,
        } if (git_dir.is_none() && !workspace_dir.is_empty() && workspace_dir != run_dir)
            || board_shared_dir.is_some()
    ) && matches!(start.mode.as_str(), "acceptEdits" | "auto")
}

fn effective_cli_mode(start: &Start) -> &str {
    if claude_isolated_ro_guarded(start) {
        "default"
    } else {
        start.mode.as_str()
    }
}

fn build_cli_args(start: &Start) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        // Each message said back as it is taken: one left untaken is
        // sent again (`unheard`).
        "--replay-user-messages",
        "--permission-prompt-tool",
        "stdio",
        "--allow-dangerously-skip-permissions",
        "--permission-mode",
    ]
    .map(str::to_owned)
    .into();
    args.push(effective_cli_mode(start).to_owned());
    for (flag, value) in [("--model", &start.model), ("--effort", &start.thinking)] {
        if let Some(value) = value {
            args.extend([flag.to_owned(), value.clone()]);
        }
    }
    let forking = start.session.is_none() && start.fork_from.is_some();
    if let Some(session) = &start.session {
        args.extend(["--resume".to_owned(), session.clone()]);
    } else if let Some(parent) = &start.fork_from {
        args.extend([
            "--resume".to_owned(),
            parent.clone(),
            "--fork-session".to_owned(),
        ]);
    }
    if !forking {
        let fallback = start
            .session
            .is_none()
            .then_some(start.fork_fallback_context.as_deref())
            .flatten();
        if let Some(extra) =
            super::join_instructions(start.append_system_prompt.as_deref(), fallback)
        {
            args.extend(["--append-system-prompt".to_owned(), extra]);
        }
    }
    if start.orchestration.borrowed {
        args.extend(crate::borrow::claude_args(start));
    }
    for folder in &start.plugins {
        args.extend(["--plugin-dir".to_owned(), folder.clone()]);
    }
    let mut add_dirs: Vec<String> = Vec::new();
    let mut push_dir = |dir: &str| {
        let trimmed = dir.trim();
        if !trimmed.is_empty()
            && trimmed != start.cwd.trim()
            && !add_dirs.iter().any(|existing| existing == trimmed)
        {
            add_dirs.push(trimmed.to_owned());
        }
    };
    for dir in &start.additional_directories {
        push_dir(dir);
    }
    if let super::AccessPolicy::IsolatedDir {
        run_dir,
        workspace_dir,
        board_shared_dir,
        git_dir,
        ..
    } = &start.access_policy
    {
        if git_dir.is_none() && !workspace_dir.is_empty() && workspace_dir != run_dir {
            push_dir(workspace_dir);
        }
        if let Some(shared) = board_shared_dir.as_deref() {
            push_dir(shared);
        }
    }
    for dir in add_dirs {
        args.extend(["--add-dir".to_owned(), dir]);
    }
    let mut disallowed: Vec<String> = start.settings["disallowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tool| tool.as_str().map(str::to_owned))
        .collect();
    if start.access_policy == super::AccessPolicy::ReadOnly {
        for &tool in READ_ONLY_DISALLOWED_TOOLS {
            if !disallowed.iter().any(|existing| existing == tool) {
                disallowed.push(tool.to_owned());
            }
        }
    }
    for tool in disallowed {
        args.extend(["--disallowedTools".to_owned(), tool]);
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Claude Code keeping its files in `dir`, a catalog of `old` in them
    /// good for an hour yet, whose CLI is `script`.
    #[cfg(unix)]
    fn keeping_a_catalog(dir: &std::path::Path, script: &str) -> Value {
        use std::os::unix::fs::PermissionsExt;
        let catalogs = dir.join("cache/model-catalog");
        std::fs::create_dir_all(&catalogs).unwrap();
        std::fs::write(
            catalogs.join("me-cc.json"),
            json!({"version":2,"fetchedAt":1000,"staleAt":u32::MAX,
                "catalog":{"config":{"models":[{"id":"old","name":"Old"}]}}})
            .to_string(),
        )
        .unwrap();
        let cli = dir.join("claude-cli");
        std::fs::write(
            &cli,
            format!("#!/bin/sh\ncd '{}'\n{script}\n", catalogs.display()),
        )
        .unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        json!({"command":[cli],"env":{"CLAUDE_CONFIG_DIR":dir}})
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn models_are_fetched_anew_though_the_catalog_is_not_stale_yet() {
        let dir = tempfile::tempdir().unwrap();
        // As Claude Code does: only one gone stale is fetched again, and it
        // stays until it is stopped.
        let settings = keeping_a_catalog(
            dir.path(),
            r#"grep -q '"staleAt":0' me-cc.json || exec sleep 30
echo '{"fetchedAt":2000,"staleAt":9000,"catalog":{"config":{"models":[{"id":"new","name":"New"}]}}}' > new
mv new me-cc.json
exec sleep 30"#,
        );
        let ids = || crate::models::list("claude", &settings)[0]["id"].clone();
        assert_eq!(ids(), "old");
        let refreshed = tokio::task::LocalSet::new()
            .run_until(refresh_models(&settings))
            .await;
        assert_eq!(refreshed, Ok(()));
        assert_eq!(ids(), "new");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn models_stay_listed_when_they_cannot_be_fetched() {
        let dir = tempfile::tempdir().unwrap();
        let settings = keeping_a_catalog(dir.path(), "exit 3");
        let started = std::time::Instant::now();
        let refreshed = tokio::task::LocalSet::new()
            .run_until(refresh_models(&settings))
            .await;
        assert!(refreshed.unwrap_err().contains("stopped before"));
        assert!(started.elapsed() < MODELS_WAIT);
        assert_eq!(crate::models::list("claude", &settings)[0]["id"], "old");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn on_a_setup_token_the_models_are_those_claude_code_answers_with() {
        let dir = tempfile::tempdir().unwrap();
        // It leaves the catalog of the sign-in before as it was.
        let mut settings = keeping_a_catalog(
            dir.path(),
            r#"read asked
echo '{"type":"control_response","response":{"subtype":"success","request_id":"hello","response":{"models":[
{"value":"default","resolvedModel":"claude-sonnet-5-6","displayName":"Default (recommended)","description":"Sonnet 5.6 · Efficient","supportedEffortLevels":["low","xhigh"]},
{"value":"sonnet","resolvedModel":"claude-sonnet-5-6","displayName":"Sonnet","description":"Sonnet 5.6 · Efficient","supportedEffortLevels":["low","xhigh"]},
{"value":"opus","resolvedModel":"claude-opus-5-6","displayName":"Opus","description":"Opus 5.6 · For complex work"},
{"value":"mine","displayName":"Mine","description":"Custom model"}]}}}' | tr -d '\n'
echo
exec sleep 30"#,
        );
        // In Claude Code's own settings, as in the provider's.
        std::fs::write(
            dir.path().join("settings.json"),
            r#"{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"sk-ant-oat01-models"}}"#,
        )
        .unwrap();
        assert!(crate::provider::local_signed_in("claude", &settings));
        let refreshed = tokio::task::LocalSet::new()
            .run_until(refresh_models(&settings))
            .await;
        assert_eq!(refreshed, Ok(()));
        let models = crate::models::list("claude", &settings);
        let listed: Vec<_> = models
            .iter()
            .map(|model| {
                (
                    model["id"].as_str().unwrap(),
                    model["label"].as_str().unwrap(),
                    model["isDefault"] == true,
                )
            })
            .collect();
        assert_eq!(
            listed,
            [
                ("claude-sonnet-5-6", "Sonnet 5.6", true),
                ("claude-opus-5-6", "Opus 5.6", false),
                ("mine", "Mine", false),
            ]
        );
        assert_eq!(
            models[0]["thinkingOptions"],
            json!([{"id":"low","label":"Low"},{"id":"xhigh","label":"Extra high"}])
        );
        assert!(crate::models::claude_fetched(&settings) > 1000);

        // An API key goes before the token: the catalog again.
        settings["env"]["ANTHROPIC_API_KEY"] = json!("key");
        assert_eq!(crate::models::list("claude", &settings)[0]["id"], "old");
    }

    #[test]
    fn skills_are_marked_among_claude_commands() {
        let marked = with_skills_marked(json!([
            {"name":"code-film","descriptionEnding":" (user)"},
            {"name":"dataviz","builtin":true,"menuDescription":"Chart guidance"},
            {"name":"compact","builtin":true},
        ]));
        let kinds: Vec<_> = marked
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["kind"].as_str())
            .collect();
        assert_eq!(kinds, [Some("skill"), Some("skill"), None]);
        // An older Claude Code that does not say what is built in: nothing is guessed.
        let old = with_skills_marked(json!([{"name":"compact"}]));
        assert_eq!(old[0].get("kind"), None);
    }

    fn test_start() -> Start {
        Start {
            family: "claude",
            cwd: "/repo".into(),
            settings: json!({}),
            session: None,
            model: Some("claude-sonnet-4-6".into()),
            thinking: None,
            mode: "plan".into(),
            cost: 0.0,
            env: Vec::new(),
            plugins: Vec::new(),
            record: None,
            append_system_prompt: None,
            additional_directories: Vec::new(),
            features: json!({}),
            fork_from: None,
            fork_fallback_context: None,
            access_policy: super::super::AccessPolicy::Standard,
            orchestration: super::super::OrchestrationContext::default(),
        }
    }

    #[test]
    fn cli_args_use_native_fork_and_strip_write_and_shell_tools_when_readonly() {
        let mut s = test_start();
        s.fork_from = Some("parent-sid".into());
        s.fork_fallback_context = Some("portable brief".into());
        s.append_system_prompt = Some("worker hint".into());
        s.access_policy = super::super::AccessPolicy::ReadOnly;
        s.settings = json!({"disallowedTools": ["Bash", "WebFetch"]});

        let args = build_cli_args(&s);
        assert!(args.windows(2).any(|w| w == ["--resume", "parent-sid"]));
        assert!(args.contains(&"--fork-session".to_owned()));
        // Native fork keeps parent prompt cache hot by omitting --append-system-prompt.
        assert!(!args.contains(&"--append-system-prompt".to_owned()));
        // ReadOnly strips write/shell/plan-exit tools without duplicating user config.
        let disallowed: Vec<&str> = args
            .windows(2)
            .filter(|w| w[0] == "--disallowedTools")
            .map(|w| w[1].as_str())
            .collect();
        assert_eq!(disallowed.iter().filter(|t| **t == "Bash").count(), 1);
        assert!(disallowed.contains(&"WebFetch"));
        assert!(disallowed.contains(&"Edit"));
        assert!(disallowed.contains(&"Write"));
        assert!(disallowed.contains(&"ExitPlanMode"));

        // After falling back (fork_from cleared), portable context goes into --append-system-prompt
        // and additionalDirectories are forwarded via --add-dir.
        s.fork_from = None;
        s.additional_directories = vec!["/tmp/review-diffs".into()];
        let fallback_args = build_cli_args(&s);
        assert!(!fallback_args.contains(&"--fork-session".to_owned()));
        assert!(
            fallback_args
                .windows(2)
                .any(|w| w == ["--add-dir", "/tmp/review-diffs"])
        );
        let sys_idx = fallback_args
            .iter()
            .position(|a| a == "--append-system-prompt")
            .expect("append-system-prompt");
        assert!(fallback_args[sys_idx + 1].contains("worker hint"));
        assert!(fallback_args[sys_idx + 1].contains("portable brief"));

        // Non-git IsolatedDir attaches workspace_dir & board_shared_dir via --add-dir
        // while keeping CLI permission-mode at `default` so can_use_tool enforces run_dir writes.
        let mut iso = test_start();
        iso.cwd = "/home/boards/root/runs/w1".into();
        iso.mode = "acceptEdits".into();
        iso.access_policy = super::super::AccessPolicy::IsolatedDir {
            run_dir: "/home/boards/root/runs/w1".into(),
            workspace_dir: "/docs/notes".into(),
            board_shared_dir: Some("/home/boards/root/shared".into()),
            git_dir: None,
            autonomous: true,
        };
        let iso_args = build_cli_args(&iso);
        assert!(
            iso_args
                .windows(2)
                .any(|w| w == ["--permission-mode", "default"])
        );
        assert!(
            iso_args
                .windows(2)
                .any(|w| w == ["--add-dir", "/docs/notes"])
        );
        assert!(
            iso_args
                .windows(2)
                .any(|w| w == ["--add-dir", "/home/boards/root/shared"])
        );
    }

    #[test]
    fn a_call_is_shown_by_what_its_tool_does() {
        assert_eq!(
            detail("Bash", &json!({"command":"ls"})),
            json!({"type":"shell","command":"ls"})
        );
        assert_eq!(detail("Read", &json!({"file_path":"/a"}))["filePath"], "/a");
        assert_eq!(
            detail("mcp__x__y", &json!({"a":1})),
            json!({"type":"unknown","input":{"a":1}})
        );
        let done = answered(
            detail("Bash", &json!({"command":"false"})),
            "Exit code 2\nboom",
            &Value::Null,
            true,
        );
        assert_eq!(
            (done["output"].clone(), done["exitCode"].clone()),
            (json!("Exit code 2\nboom"), json!(2))
        );
        let read = answered(
            detail("Read", &json!({"file_path":"/a"})),
            "1\thello",
            &json!({"file":{"content":"hello\n"}}),
            false,
        );
        assert_eq!(read["content"], "hello\n");
        let edit = answered(
            detail(
                "Edit",
                &json!({"file_path":"/a","old_string":"ctx\na\nend\n","new_string":"ctx\nb\nend\n"}),
            ),
            "ok",
            &json!({"structuredPatch":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["-a","+b"]}]}),
            false,
        );
        assert_eq!(edit["unifiedDiff"], "@@ -1,1 +1,1 @@\n-a\n+b\n");
        assert_eq!(
            (edit["addedLines"].clone(), edit["removedLines"].clone()),
            (json!(1), json!(1))
        );

        let running_edit = detail(
            "Edit",
            &json!({"file_path":"/a","old_string":"ctx\na\nend\n","new_string":"ctx\nb\nc\nend\n"}),
        );
        assert_eq!(
            (
                running_edit["addedLines"].clone(),
                running_edit["removedLines"].clone()
            ),
            (json!(2), json!(1))
        );

        let multi = detail(
            "MultiEdit",
            &json!({"file_path":"/a","edits":[
                {"old_string":"k1\nv1","new_string":"k1\nv2"},
                {"old_string":"k2\nv3","new_string":"k2\nv4\nv5"}
            ]}),
        );
        assert_eq!(
            (multi["addedLines"].clone(), multi["removedLines"].clone()),
            (json!(3), json!(2))
        );

        let overwrite = answered(
            detail("Write", &json!({"file_path":"/a","content":"l1\nl2\nl3\n"})),
            "ok",
            &json!({"type":"update","structuredPatch":[{"oldStart":1,"oldLines":3,"newStart":1,"newLines":3,"lines":[" l1","-old2","+l2"," l3"]}]}),
            false,
        );
        assert_eq!(
            (
                overwrite["addedLines"].clone(),
                overwrite["removedLines"].clone()
            ),
            (json!(1), json!(1))
        );
        assert!(
            overwrite["unifiedDiff"]
                .as_str()
                .unwrap()
                .contains("-old2\n+l2\n")
        );

        let noop_overwrite = answered(
            detail("Write", &json!({"file_path":"/a","content":"same\n"})),
            "ok",
            &json!({"type":"update","structuredPatch":[],"originalFile":"same\n","content":"same\n"}),
            false,
        );
        assert_eq!(
            (
                noop_overwrite["addedLines"].clone(),
                noop_overwrite["removedLines"].clone()
            ),
            (json!(0), json!(0))
        );
    }

    #[test]
    fn an_elicitation_is_read_in_codexs_shape() {
        let asked = json!({"subtype":"elicitation","mcp_server_name":"computer-use",
            "message":"Allow ChatGPT to use Safari?","requested_schema":{"type":"object",
            "properties":{"approval":{"type":"string","enum":["once","session"]}},"required":["approval"]}});
        let params = elicitation_params(&asked);
        assert_eq!(params["mode"], "form");
        assert_eq!(
            granted_key(&params),
            ("computer-use".to_owned(), "computer-use".to_owned())
        );
        assert_eq!(
            super::super::elicitation::response(
                &params,
                Some(super::super::elicitation::Grant::Once)
            ),
            json!({"action":"accept","content":{"approval":"once"}})
        );
    }

    #[test]
    fn answers_are_filed_under_their_questions() {
        let input = json!({"questions":[{"question":"Which one?","header":"Pick"},{"question":"Sure?"}],
            "answers":{"Pick":"A","Sure?":"Yes","Stray":"x"}});
        assert_eq!(
            answers(input)["answers"],
            json!({"Which one?":"A","Sure?":"Yes"})
        );
    }

    #[test]
    fn a_command_in_the_background_is_known_by_the_id_its_answer_says() {
        let words =
            "Command running in background with ID: bq5pyot0i. Output is being written to: /tmp/x";
        assert_eq!(
            Claude::background_id(words, &Value::Null).as_deref(),
            Some("bq5pyot0i")
        );
        assert_eq!(
            Claude::background_id("", &json!({"backgroundTaskId":"b1"})).as_deref(),
            Some("b1")
        );
        assert_eq!(Claude::background_id("done", &Value::Null), None);
    }

    #[test]
    fn long_output_is_cut_on_a_character() {
        let long = "é".repeat(diff::KEPT);
        let cut = clip(&long);
        assert!(cut.len() <= diff::KEPT + 3 && cut.ends_with('…'));
    }

    #[test]
    fn answered_named_preserves_orch_workers_before_60kb_clip() {
        let huge = serde_json::to_string(&json!({
            "completed": [
                {
                    "workerId": "w-claude-1",
                    "label": "First",
                    "provider": "codex",
                    "status": "idle",
                    "phase": "completed",
                    "lastReply": "a".repeat(diff::KEPT + 10_000)
                },
                {
                    "workerId": "w-claude-2",
                    "label": "Second",
                    "provider": "antigravity",
                    "status": "idle",
                    "phase": "completed",
                    "lastReply": "done"
                }
            ]
        }))
        .unwrap();
        assert!(huge.len() > diff::KEPT);

        let mcp_detail = answered_named(
            "mcp__aries_orch__aries_orch",
            detail("mcp__aries_orch__aries_orch", &json!({"action": "wait"})),
            &huge,
            &Value::Null,
            false,
        );
        assert!(mcp_detail["output"].as_str().unwrap().ends_with('…'));
        assert_eq!(
            mcp_detail["orchWorkers"],
            json!([
                {
                    "workerId": "w-claude-1",
                    "label": "First",
                    "provider": "codex",
                    "status": "idle",
                    "phase": "completed",
                    "sourceAction": "wait",
                    "hasOutcome": true
                },
                {
                    "workerId": "w-claude-2",
                    "label": "Second",
                    "provider": "antigravity",
                    "status": "idle",
                    "phase": "completed",
                    "sourceAction": "wait",
                    "hasOutcome": true
                }
            ])
        );

        let shell_detail = answered_named(
            "Bash",
            detail(
                "Bash",
                &json!({"command": "aries worker wait w-claude-1 w-claude-2 --json"}),
            ),
            "",
            &json!({"stdout": huge, "stderr": ""}),
            false,
        );
        assert!(shell_detail["output"].as_str().unwrap().ends_with('…'));
        assert_eq!(shell_detail["orchWorkers"].as_array().unwrap().len(), 2);

        let err_payload = serde_json::to_string(&json!({
            "isError": true,
            "content": [{"type": "text", "text": "e".repeat(diff::KEPT + 5000)}]
        }))
        .unwrap();
        let err_detail = answered_named(
            "mcp__aries_orch__aries_orch",
            detail("mcp__aries_orch__aries_orch", &json!({"action": "wait"})),
            &err_payload,
            &Value::Null,
            false,
        );
        assert_eq!(err_detail["outputIsError"], json!(true));
        assert!(err_detail.get("orchWorkers").is_none());
    }

    #[test]
    fn live_mode_switch_keeps_isolated_ro_guarded_claude_in_default_cli_mode() {
        let mut isolated = Start {
            family: "claude",
            cwd: "/tmp/boards/root/runs/w1".into(),
            settings: json!({}),
            session: None,
            model: None,
            thinking: None,
            mode: "default".into(),
            cost: 0.0,
            env: Vec::new(),
            plugins: Vec::new(),
            record: None,
            append_system_prompt: None,
            additional_directories: vec!["/tmp/workspace".into(), "/tmp/boards/root/shared".into()],
            features: Value::Null,
            fork_from: None,
            fork_fallback_context: None,
            access_policy: crate::provider::AccessPolicy::IsolatedDir {
                run_dir: "/tmp/boards/root/runs/w1".into(),
                workspace_dir: "/tmp/workspace".into(),
                board_shared_dir: Some("/tmp/boards/root/shared".into()),
                git_dir: None,
                autonomous: false,
            },
            orchestration: crate::provider::OrchestrationContext::default(),
        };
        assert_eq!(effective_cli_mode(&isolated), "default");

        // Simulating live `Command::Mode("acceptEdits")` must keep CLI mode in `default`
        // so edits route through `can_use_tool` instead of writing into `--add-dir`.
        isolated.sync_mode("acceptEdits");
        assert_eq!(isolated.mode, "acceptEdits");
        assert!(matches!(
            isolated.access_policy,
            crate::provider::AccessPolicy::IsolatedDir {
                autonomous: true,
                ..
            }
        ));
        assert_eq!(effective_cli_mode(&isolated), "default");

        // Live switch to `auto` also stays guarded in `default`.
        isolated.sync_mode("auto");
        assert_eq!(effective_cli_mode(&isolated), "default");

        // Live switch to `plan` passes `plan` through cleanly.
        isolated.sync_mode("plan");
        assert_eq!(effective_cli_mode(&isolated), "plan");

        // Non-isolated Standard sessions still forward `acceptEdits` directly.
        let mut standard = isolated;
        standard.access_policy = crate::provider::AccessPolicy::Standard;
        standard.sync_mode("acceptEdits");
        assert_eq!(effective_cli_mode(&standard), "acceptEdits");
    }

    #[test]
    fn cli_args_preserve_append_system_prompt_on_fresh_and_resumed_sessions() {
        let mut fresh = test_start();
        fresh.append_system_prompt = Some("  orchestration rules  ".into());
        let fresh_args = build_cli_args(&fresh);
        assert!(
            fresh_args
                .windows(2)
                .any(|w| w == ["--append-system-prompt", "orchestration rules"])
        );

        let mut resumed = test_start();
        resumed.session = Some("existing-sid".into());
        resumed.append_system_prompt = Some("  orchestration rules  ".into());
        resumed.fork_fallback_context = Some("stale fallback brief".into());
        let resumed_args = build_cli_args(&resumed);
        assert!(
            resumed_args
                .windows(2)
                .any(|w| w == ["--resume", "existing-sid"])
        );
        assert!(!resumed_args.contains(&"--fork-session".to_owned()));
        let sys_idx = resumed_args
            .iter()
            .position(|a| a == "--append-system-prompt")
            .expect("append-system-prompt on resume");
        assert_eq!(resumed_args[sys_idx + 1], "orchestration rules");

        resumed.append_system_prompt = Some("   ".into());
        let resumed_blank = build_cli_args(&resumed);
        assert!(!resumed_blank.contains(&"--append-system-prompt".to_owned()));
    }
}
