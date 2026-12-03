//! Push notifications to paired phones (`docs/push.md`), sent from here:
//! the service watches its agents whether the app is open or not.
//!
//! The app says who wants them (`push.json` in this home, which it keeps
//! as phones register over its bridge); this says what happened
//! ([`Pusher::note`]) and sends it through the gateway, and takes the
//! actions a phone presses on a notification (an approval answered, a
//! reply sent) as a client's request would be.
//!
//! What is said, and when:
//! - an approval or a question: at once;
//! - a turn that finished or failed: five seconds later, unless another
//!   turn began meanwhile (a follow-up queued) — whether or not someone is
//!   at this Mac: the Mac notifies too, and the phone is not kept quiet
//!   for it;
//! - a turn the user stopped, or one before this service started: nothing;
//! - several turns done together: one push for them all.
//!
//! And a phone's Live Activity (the Dynamic Island, the Lock Screen), as
//! Lody's: what runs, what waits for its owner and what just ended, kept up
//! to date each second while something does; started by a push when
//! something begins, ended when nothing is left.

use std::{
    collections::HashMap,
    path::PathBuf,
    time::{Duration, Instant, SystemTime},
};

use serde_json::{Value, json};
use aries_push::{Act, ActivityEvent, Kind, Note, Row, ServiceFile, Stage, Summary, Wants, gateway};
use tokio::sync::mpsc;

use crate::host::Shared;

/// How long a turn's end waits before it is said: a follow-up that begins
/// meanwhile makes it no news.
const CONFIRM: Duration = Duration::from_secs(5);
/// How often a Live Activity is updated at most, unless something new
/// waits for its owner (Apple keeps a budget of them).
const LIVE_EVERY: Duration = Duration::from_secs(3);
/// A start whose activity's token was not heard of is tried again after
/// this (the phone ends the older one itself).
const START_AGAIN: Duration = Duration::from_secs(10 * 60);
/// The phone ends a Live Activity after eight hours: one this old is ended
/// here, and a new one started.
const LIVE_FOR: Duration = Duration::from_secs(7 * 3600 + 30 * 60);
/// A conversation that ended stays on the Live Activity this long (seconds)
/// unless it is read.
const ENDED_SHOWN: i64 = 3600;
/// A Live Activity with nothing new is told so this often, lest the phone
/// take it as old (it is stale after half an hour unheard).
const LIVE_HEARTBEAT: Duration = Duration::from_secs(10 * 60);

/// A device's Live Activity, as this service knows it.
#[derive(Debug, Default)]
struct Live {
    /// The token of the one showing now; empty: none.
    token: String,
    /// What the device's registration last said of it: a change is news.
    registered: String,
    /// A start sent whose activity's token is not heard of yet: when.
    started: Option<Instant>,
    /// Since when the one showing shows.
    since: Option<Instant>,
    /// What it shows, as last sent, and when.
    shown: Option<Value>,
    sent_at: Option<Instant>,
    /// The approvals and questions said aloud on it already.
    told: Vec<String>,
}

pub struct Pusher {
    home: PathBuf,
    file: ServiceFile,
    read_at: Option<SystemTime>,
    /// To the gateway's socket, once it runs.
    tx: Option<mpsc::UnboundedSender<Value>>,
    /// Turns' ends waiting to be said, with when.
    waiting: Vec<(Instant, Note)>,
    /// Each device's Live Activity, by the pairing token it registered
    /// with; the tokens kept in `push-activity.json`.
    lives: HashMap<String, Live>,
}

impl Pusher {
    pub fn new(home: PathBuf) -> Self {
        let lives = std::fs::read_to_string(home.join(LIVES))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_object().cloned())
            .into_iter()
            .flatten()
            .map(|(pairing, v)| {
                let s = |k: &str| v[k].as_str().filter(|t| aries_push::hex_token(t)).unwrap_or_default().to_owned();
                (pairing, Live { token: s("token"), registered: s("registered"), since: Some(Instant::now()), ..Default::default() })
            })
            .collect();
        let mut pusher = Self { home, file: ServiceFile::default(), read_at: None, tx: None, waiting: Vec::new(), lives };
        pusher.reload();
        pusher
    }

    /// The Live Activities' tokens, kept for the next start of the service.
    fn keep_lives(&self) {
        let kept: serde_json::Map<String, Value> = self
            .lives
            .iter()
            .filter(|(_, l)| !l.token.is_empty() || !l.registered.is_empty())
            .map(|(p, l)| (p.clone(), json!({ "token": l.token, "registered": l.registered })))
            .collect();
        let path = self.home.join(LIVES);
        if kept.is_empty() {
            let _ = std::fs::remove_file(path);
        } else if std::fs::write(&path, Value::Object(kept).to_string()).is_ok() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }

    /// The device that registered with `pairing` says which Live Activity of
    /// this computer shows on it now (empty: none), from a push's start
    /// while the app was not open.
    pub fn reported(&mut self, pairing: &str, live: String) {
        let l = self.lives.entry(pairing.to_owned()).or_default();
        l.since = (!live.is_empty()).then(Instant::now);
        l.token = live;
        l.started = None;
        // Told at once what it should show now.
        l.shown = None;
        l.sent_at = None;
        self.keep_lives();
    }

    /// Each second: each device's Live Activity started, kept up to date or
    /// ended, as `state` says.
    pub fn live(&mut self, state: &crate::state::State) {
        let Some(tx) = self.tx.clone() else { return };
        let devices: Vec<Wants> = self.file.devices.iter().filter(|w| !w.activity.start.is_empty() || !w.activity.live.is_empty()).cloned().collect();
        let before = self.lives.len();
        self.lives.retain(|pairing, _| devices.iter().any(|w| &w.pairing == pairing));
        let mut keep = before != self.lives.len();
        if devices.is_empty() {
            if keep {
                self.keep_lives();
            }
            return;
        }
        let (now, unix) = (Instant::now(), chrono::Utc::now().timestamp());
        let summary = summary(state, unix);
        for w in devices {
            let live = self.lives.entry(w.pairing.clone()).or_default();
            // The phone said another (or none) when it registered.
            if w.activity.live != live.registered {
                live.registered = w.activity.live.clone();
                live.token = w.activity.live.clone();
                live.since = (!live.token.is_empty()).then_some(now);
                live.started = None;
                live.shown = None;
                keep = true;
            }
            let shows = aries_push::activity_state(&summary, &w);
            let push = |event, token: &str, alert| aries_push::activity_push(&self.file.id, token, event, &summary, &w, alert, unix);
            if live.token.is_empty() {
                if summary.active() && !w.activity.start.is_empty() && live.started.is_none_or(|t| now.duration_since(t) > START_AGAIN) {
                    let _ = tx.send(push(ActivityEvent::Start, &w.activity.start, None));
                    live.started = Some(now);
                    live.sent_at = Some(now);
                    live.shown = Some(shows);
                    live.told = summary.asking();
                }
                continue;
            }
            if !summary.active() || live.since.is_some_and(|t| now.duration_since(t) > LIVE_FOR) {
                let _ = tx.send(push(ActivityEvent::End, &live.token, None));
                live.token.clear();
                live.started = None;
                live.since = None;
                live.shown = None;
                keep = true;
                continue;
            }
            let asking = summary.asking();
            let new = asking.iter().find(|a| !live.told.contains(a)).and_then(|a| {
                summary.rows.iter().find(|r| r.permission.as_deref() == Some(a.as_str()) || (r.permission.is_none() && r.agent == *a && r.stage.waiting()))
            });
            let since = live.sent_at.map(|t| now.duration_since(t));
            let changed = live.shown.as_ref() != Some(&shows) && (new.is_some() || since.is_none_or(|d| d >= LIVE_EVERY));
            if changed || since.is_some_and(|d| d >= LIVE_HEARTBEAT) {
                let alert = new.map(|row| aries_push::activity_alert(row, w.lang.starts_with("zh")));
                let _ = tx.send(push(ActivityEvent::Update, &live.token, alert));
                live.shown = Some(shows);
                live.sent_at = Some(now);
                live.told = asking;
            }
        }
        if keep {
            self.keep_lives();
        }
    }

    /// The app's `push.json`, read again when it changed.
    fn reload(&mut self) {
        let modified = std::fs::metadata(ServiceFile::path(&self.home)).and_then(|m| m.modified()).ok();
        if modified != self.read_at {
            self.read_at = modified;
            self.file = ServiceFile::load(&self.home);
        }
    }

    /// Something happened worth telling: an approval or a question goes at
    /// once, a turn's end after [`CONFIRM`].
    pub fn note(&mut self, note: Note) {
        if self.file.devices.is_empty() {
            return;
        }
        match note.kind {
            Kind::Permission | Kind::Question => self.send(&[note]),
            _ => {
                self.waiting.retain(|(_, n)| n.agent != note.agent);
                self.waiting.push((Instant::now() + CONFIRM, note));
            }
        }
    }

    /// A turn of `agent` began: its last one's end is no news.
    pub fn began(&mut self, agent: &str) {
        self.waiting.retain(|(_, n)| n.agent != agent);
    }

    /// Each second: the app's record read again if it changed; the turns'
    /// ends that are due said, together.
    pub fn tick(&mut self) {
        self.reload();
        let now = Instant::now();
        if !self.waiting.iter().any(|(at, _)| *at <= now) {
            return;
        }
        let (due, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.waiting).into_iter().partition(|(at, _)| *at <= now);
        self.waiting = later;
        let notes: Vec<Note> = due.into_iter().map(|(_, n)| n).collect();
        self.send(&notes);
    }

    /// The plan's limit is near (the app watches the plans).
    pub fn usage(&self, label: &str, percent: u32, ends: Option<&str>) {
        let Some(tx) = &self.tx else { return };
        for wants in self.file.devices.iter().filter(|w| w.events.usage) {
            let _ = tx.send(aries_push::usage_push(&self.file.id, label, percent, ends, wants));
        }
    }

    fn send(&self, notes: &[Note]) {
        let Some(tx) = &self.tx else { return };
        for wants in &self.file.devices {
            let wanted: Vec<Note> = notes.iter().filter(|n| wants.events.wants(n.kind)).cloned().collect();
            if let Some(push) = aries_push::notes_push(&self.file.id, &wanted, wants) {
                let _ = tx.send(push);
            }
        }
    }
}

/// The gateway's socket, for as long as the service runs: what the app's
/// record names, read again at each connection; actions taken as a
/// client's requests.
pub fn start(shared: &Shared) {
    let (tx, rx) = mpsc::unbounded_channel();
    shared.borrow_mut().push.tx = Some(tx);
    let (s1, s2, s3, s4, s5) = (shared.clone(), shared.clone(), shared.clone(), shared.clone(), shared.clone());
    tokio::task::spawn_local(async move {
        gateway::computer_loop(
            move || {
                let host = s1.borrow();
                let f = &host.push.file;
                (!f.gateway.is_empty() && !f.id.is_empty() && !f.devices.is_empty()).then(|| gateway::Target { endpoint: f.gateway.clone(), tls: f.tls, id: f.id.clone() })
            },
            move |gw, key| aries_push::trust_gateway(&s2.borrow().home, gw, key),
            move || s3.borrow().push.file.secret,
            move || s4.borrow().push.file.tokens.clone(),
            rx,
            move |token, act| take(&s5, token, act),
        )
        .await;
    });
}

/// An action pressed on a notification, by the device with `token`.
fn take(shared: &Shared, token: &str, act: Act) {
    let request = match act {
        Act::Permission { agent, permission, allow } => {
            // Answered already, here or on another device: nothing to do.
            let waiting = shared.borrow().state.agents.get(&agent).is_some_and(|record| {
                record["pendingPermissions"].as_array().is_some_and(|asked| asked.iter().any(|p| p["id"] == permission.as_str()))
            });
            if !waiting {
                return;
            }
            let mut response = json!({ "behavior": if allow { "allow" } else { "deny" } });
            if !allow {
                response["message"] = json!("Dismissed by user");
            }
            json!({ "type": "agent_permission_response", "agentId": agent, "requestId": permission, "response": response })
        }
        Act::Reply { agent, text } => {
            if !shared.borrow().state.agents.contains_key(&agent) {
                return;
            }
            json!({ "type": "send_agent_message_request", "agentId": agent, "text": text.trim(), "messageId": crate::state::id(), "requestId": crate::state::id() })
        }
        Act::Forget { device } => {
            // Off the list here at once; the app takes it off its record and
            // revokes the device's pairing when it next looks.
            let mut host = shared.borrow_mut();
            let home = host.home.clone();
            aries_push::note_forgotten(&home, &device, token);
            host.push.file.devices.retain(|w| w.pairing != token);
            return;
        }
        Act::Activity { live } => {
            shared.borrow_mut().push.reported(token, live);
            return;
        }
    };
    if let Err(error) = crate::host::dispatch(shared, &request) {
        eprintln!("A notification's action: {error}");
    }
}

/// Where the service keeps its devices' Live Activity tokens.
const LIVES: &str = "push-activity.json";

/// What an agent's record says of it for a notification.
pub fn note_of(state: &crate::state::State, agent: &str, kind: Kind, detail: String, permission: Option<String>) -> Option<Note> {
    let record = state.agents.get(agent)?;
    let project = record["workspaceId"].as_str().and_then(|ws| state.workspaces.get(ws)).map(|ws| place(state, ws)).unwrap_or_default();
    // An automation's run says which.
    let schedule = record
        .pointer("/labels/aries.schedule-id")
        .and_then(Value::as_str)
        .map(|id| state.schedules.get(id).and_then(|s| s["name"].as_str()).unwrap_or_default().to_owned());
    Some(Note { kind, agent: agent.to_owned(), title: record["title"].as_str().unwrap_or_default().to_owned(), project, detail, permission, schedule })
}

/// What the Live Activity shows of `state` at `now` (Unix seconds): the
/// conversations that run or wait for their owner, and those that ended
/// within the hour and are not read yet. Not an agent another started,
/// nor an automation's run unless it waits or failed.
pub fn summary(state: &crate::state::State, now: i64) -> Summary {
    let at = |record: &Value, key: &str| record[key].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.timestamp());
    let rows = state
        .agents
        .iter()
        .filter_map(|(id, record)| {
            if !record["archivedAt"].is_null() || !record["parentAgentId"].is_null() {
                return None;
            }
            let asked = record["pendingPermissions"].as_array().and_then(|a| a.first());
            let attention = record["requiresAttention"] == true;
            let stage = match asked {
                Some(request) if request["kind"] == "question" => Stage::Question,
                Some(_) => Stage::Permission,
                None if record["status"] == "running" => Stage::Running,
                None if attention && record["attentionReason"] == "error" => Stage::Failed,
                None if attention && record["attentionReason"] == "finished" => Stage::Done,
                None => return None,
            };
            let scheduled = record.pointer("/labels/aries.schedule-id").is_some_and(|v| !v.is_null());
            if scheduled && matches!(stage, Stage::Running | Stage::Done) {
                return None;
            }
            // A turn's start for what runs or waits (what changes while it
            // runs would say nothing new); its end for what ended.
            let ended = matches!(stage, Stage::Done | Stage::Failed);
            let when = if ended { at(record, "updatedAt") } else { at(record, "lastUserMessageAt").or_else(|| at(record, "updatedAt")) }.unwrap_or(now);
            if ended && now - when > ENDED_SHOWN {
                return None;
            }
            let detail = asked.map(|request| asked_words(request).1).unwrap_or_default();
            Some(Row {
                agent: id.clone(),
                stage,
                title: record["title"].as_str().unwrap_or_default().to_owned(),
                provider: record["provider"].as_str().unwrap_or_default().to_owned(),
                detail,
                permission: asked.and_then(|r| r["id"].as_str()).map(str::to_owned),
                at: when,
            })
        })
        .collect();
    Summary::new(rows)
}

/// Where an agent works, as the sidebar names it: its project's own record
/// (a workspace keeps a copy of the names it was made with, which a rename
/// leaves behind), and a worktree's branch.
fn place(state: &crate::state::State, workspace: &Value) -> String {
    let named = |v: &Value| v["projectDisplayName"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let project = workspace["projectId"]
        .as_str()
        .and_then(|id| state.projects.get(id))
        .and_then(named)
        .or_else(|| named(workspace))
        .or_else(|| workspace["projectRootPath"].as_str().and_then(|p| std::path::Path::new(p).file_name()?.to_str().map(str::to_owned)))
        .unwrap_or_default();
    match workspace.pointer("/gitRuntime/currentBranch").and_then(Value::as_str) {
        Some(branch) if workspace["workspaceKind"] == "worktree" && !branch.is_empty() => format!("{project} / {branch}"),
        _ => project,
    }
}

/// An approval's or a question's words: the question asked, else what it
/// is about (the command, the file, what is searched or fetched; a tool's
/// asking has no title of its own: a client says it from its detail), else
/// its title or the tool's name.
pub fn asked_words(request: &Value) -> (Kind, String) {
    let text = |path: &str| request.pointer(path).and_then(Value::as_str).filter(|s| !s.trim().is_empty());
    if request["kind"] == "question" {
        let q = text("/input/questions/0/question").or(text("/title")).unwrap_or_default();
        return (Kind::Question, q.to_owned());
    }
    let what = ["/detail/command", "/input/command", "/detail/filePath", "/input/file_path", "/detail/query", "/detail/url", "/title", "/description", "/name"]
        .into_iter()
        .find_map(text)
        .unwrap_or_default();
    (Kind::Permission, what.to_owned())
}

/// Whether an agent's turns are anybody's news: not an automation's run
/// that finished as it should (a failed one is), not an agent another
/// started.
pub fn quiet(record: &Value, kind: Kind) -> bool {
    let scheduled = record.pointer("/labels/aries.schedule-id").is_some_and(|v| !v.is_null());
    !record["parentAgentId"].is_null() || (scheduled && kind == Kind::Finished)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(agent: &str, kind: Kind) -> Note {
        Note { kind, agent: agent.into(), title: "t".into(), project: "p".into(), detail: String::new(), permission: None, schedule: None }
    }

    fn pusher() -> (Pusher, mpsc::UnboundedReceiver<Value>) {
        let mut p = Pusher::new(std::env::temp_dir().join("aries-push-none"));
        p.file = ServiceFile { id: "mac1".into(), devices: vec![aries_push::Wants { token: "t".into(), ..Default::default() }], ..Default::default() };
        // No file there: nothing to read again over this.
        p.read_at = None;
        let (tx, rx) = mpsc::unbounded_channel();
        p.tx = Some(tx);
        (p, rx)
    }

    #[test]
    fn an_approval_goes_at_once_and_a_turn_s_end_after_a_moment() {
        let (mut p, mut rx) = pusher();
        p.note(note("a", Kind::Permission));
        assert_eq!(rx.try_recv().unwrap()["category"], "PERMISSION");
        p.note(note("a", Kind::Finished));
        p.tick();
        assert!(rx.try_recv().is_err(), "not yet");
        p.waiting[0].0 = Instant::now();
        p.tick();
        assert_eq!(rx.try_recv().unwrap()["category"], "FINISHED");
    }

    #[test]
    fn a_follow_up_makes_a_turn_s_end_no_news() {
        let (mut p, mut rx) = pusher();
        p.note(note("a", Kind::Finished));
        p.began("a");
        for (at, _) in &mut p.waiting {
            *at = Instant::now();
        }
        p.tick();
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn turns_done_together_are_one_push() {
        let (mut p, mut rx) = pusher();
        p.note(note("a", Kind::Finished));
        p.note(note("b", Kind::Failed));
        for (at, _) in &mut p.waiting {
            *at = Instant::now();
        }
        p.tick();
        let push = rx.try_recv().unwrap();
        assert_eq!(push["thread"], "finished");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn nothing_for_a_device_that_turned_it_off_nor_with_nobody_to_tell() {
        let (mut p, mut rx) = pusher();
        p.file.devices[0].events.finished = false;
        p.note(note("a", Kind::Finished));
        p.waiting[0].0 = Instant::now();
        p.tick();
        assert!(rx.try_recv().is_err());
        p.file.devices.clear();
        p.note(note("a", Kind::Permission));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn an_automation_s_run_is_news_only_when_it_failed() {
        let scheduled = json!({ "labels": { "aries.schedule-id": "s1" }, "parentAgentId": null });
        assert!(quiet(&scheduled, Kind::Finished));
        assert!(!quiet(&scheduled, Kind::Failed));
        assert!(quiet(&json!({ "parentAgentId": "p" }), Kind::Permission));
        assert!(!quiet(&json!({ "parentAgentId": null }), Kind::Finished));
    }

    #[test]
    fn a_notification_names_the_project_as_it_is_now_named() {
        let mut state = crate::state::State::default();
        state.projects.insert("p".into(), json!({ "projectId": "p", "projectDisplayName": "aries", "projectRootPath": "/x/aries" }));
        // Made before the rename, and named after an imported conversation.
        state.workspaces.insert("w".into(), json!({ "projectId": "p", "name": "manish erp", "projectDisplayName": "sophon", "workspaceKind": "directory" }));
        state.workspaces.insert("t".into(), json!({ "projectId": "p", "name": "x", "workspaceKind": "worktree", "gitRuntime": { "currentBranch": "feat" } }));
        state.agents.insert("a".into(), json!({ "title": "t", "workspaceId": "w" }));
        state.agents.insert("b".into(), json!({ "title": "t", "workspaceId": "t" }));
        assert_eq!(note_of(&state, "a", Kind::Finished, String::new(), None).unwrap().project, "aries");
        assert_eq!(note_of(&state, "b", Kind::Finished, String::new(), None).unwrap().project, "aries / feat");
    }

    fn agent(status: &str, extra: Value) -> Value {
        let mut a = json!({ "status": status, "title": "修登录页", "provider": "claude", "archivedAt": null, "parentAgentId": null,
            "pendingPermissions": [], "requiresAttention": false, "lastUserMessageAt": "2026-12-03T07:00:00Z", "updatedAt": "2026-12-03T07:05:00Z", "labels": {} });
        for (k, v) in extra.as_object().unwrap() {
            a[k] = v.clone();
        }
        a
    }

    const NOW: i64 = 1_796_283_600; // 2026-12-03T07:40:00Z

    #[test]
    fn the_live_activity_shows_what_runs_waits_or_just_ended() {
        let mut state = crate::state::State::default();
        state.agents.insert("run".into(), agent("running", json!({})));
        state.agents.insert("ask".into(), agent("running", json!({ "pendingPermissions": [{ "id": "p1", "kind": "tool", "detail": { "command": "npm test" } }] })));
        state.agents.insert("done".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "finished" })));
        state.agents.insert("read".into(), agent("idle", json!({})));
        state.agents.insert("old".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "error", "updatedAt": "2026-12-03T05:00:00Z" })));
        state.agents.insert("gone".into(), agent("running", json!({ "archivedAt": "2026-12-03T07:00:00Z" })));
        state.agents.insert("sub".into(), agent("running", json!({ "parentAgentId": "run" })));
        state.agents.insert("cron".into(), agent("running", json!({ "labels": { "aries.schedule-id": "s" } })));
        let s = summary(&state, NOW);
        assert_eq!(s.rows.iter().map(|r| (r.agent.as_str(), r.stage)).collect::<Vec<_>>(), [("ask", Stage::Permission), ("run", Stage::Running), ("done", Stage::Done)]);
        assert_eq!((s.rows[0].detail.as_str(), s.rows[0].permission.as_deref()), ("npm test", Some("p1")));
        // What runs is dated by its turn's start, what ended by its end.
        assert_eq!((s.rows[1].at, s.rows[2].at), (NOW - 40 * 60, NOW - 35 * 60));
        assert!(s.active());
    }

    fn live_pusher() -> (Pusher, mpsc::UnboundedReceiver<Value>, PathBuf) {
        let home = std::env::temp_dir().join(format!("aries-live-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let mut p = Pusher::new(home.clone());
        let mut w = aries_push::Wants { token: "t".into(), pairing: "pair".into(), lang: "zh".into(), ..Default::default() };
        w.activity.start = "5a".into();
        p.file = ServiceFile { id: "mac1".into(), devices: vec![w], ..Default::default() };
        let (tx, rx) = mpsc::unbounded_channel();
        p.tx = Some(tx);
        (p, rx, home)
    }

    #[test]
    fn a_live_activity_starts_with_work_follows_it_and_ends_with_it() {
        let (mut p, mut rx, home) = live_pusher();
        let mut state = crate::state::State::default();
        // Nothing runs: nothing.
        p.live(&state);
        assert!(rx.try_recv().is_err());

        state.agents.insert("a".into(), agent("running", json!({})));
        p.live(&state);
        let start = rx.try_recv().unwrap();
        assert_eq!((start["token"].as_str(), start["activity"]["event"].as_str()), (Some("5a"), Some("start")));
        // Not started twice while its token is not heard of.
        p.live(&state);
        assert!(rx.try_recv().is_err());

        // The phone says which it is (woken by the start).
        p.reported("pair", "ab12".into());
        assert!(std::fs::read_to_string(home.join(LIVES)).unwrap().contains("ab12"));
        p.live(&state);
        let update = rx.try_recv().unwrap();
        assert_eq!((update["token"].as_str(), update["activity"]["event"].as_str()), (Some("ab12"), Some("update")));
        // Nothing new: nothing sent.
        p.live(&state);
        assert!(rx.try_recv().is_err());

        // An approval asked: said aloud at once.
        state.agents.insert("b".into(), agent("running", json!({ "title": "写周报", "pendingPermissions": [{ "id": "p9", "kind": "tool", "title": "rm -rf build" }] })));
        p.live(&state);
        let asked = rx.try_recv().unwrap();
        assert_eq!(asked["activity"]["alert"], json!({ "title": "写周报", "body": "需要授权：rm -rf build" }));
        assert_eq!(asked["activity"]["state"]["waiting"], 1);

        // All done: it ends, and is not started again.
        state.agents.insert("a".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "finished", "updatedAt": chrono::Utc::now().to_rfc3339() })));
        state.agents.remove("b");
        p.live(&state);
        let end = rx.try_recv().unwrap();
        assert_eq!((end["token"].as_str(), end["activity"]["event"].as_str()), (Some("ab12"), Some("end")));
        assert_eq!(end["activity"]["state"]["done"], 1);
        p.live(&state);
        assert!(rx.try_recv().is_err());
        assert!(!std::fs::read_to_string(home.join(LIVES)).unwrap_or_default().contains("ab12"));
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn a_live_activity_the_phone_registered_is_followed_and_one_it_ended_is_let_go() {
        let (mut p, mut rx, home) = live_pusher();
        let mut state = crate::state::State::default();
        state.agents.insert("a".into(), agent("running", json!({})));
        p.file.devices[0].activity.live = "cd34".into();
        p.live(&state);
        assert_eq!(rx.try_recv().unwrap()["token"], "cd34");
        // It ended on the phone: a new one starts.
        p.file.devices[0].activity.live = String::new();
        p.live(&state);
        assert_eq!(rx.try_recv().unwrap()["activity"]["event"], "start");
        // A device that wants none is let go.
        p.file.devices[0].activity.start = String::new();
        p.live(&state);
        assert!(p.lives.is_empty() && rx.try_recv().is_err());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn a_question_says_what_it_asks() {
        let q = json!({ "kind": "question", "title": "Question", "input": { "questions": [{ "question": "Which branch?" }] } });
        assert_eq!(asked_words(&q), (Kind::Question, "Which branch?".to_owned()));
        assert_eq!(asked_words(&json!({ "kind": "tool", "title": "npm test" })), (Kind::Permission, "npm test".to_owned()));
        // A tool's asking says what it runs, from its detail.
        let bash = json!({ "kind": "tool", "title": null, "name": "Bash", "detail": { "type": "shell", "command": "npm test" } });
        assert_eq!(asked_words(&bash), (Kind::Permission, "npm test".to_owned()));
        assert_eq!(asked_words(&json!({ "kind": "tool", "name": "Edit", "detail": { "filePath": "/a/b.rs" } })).1, "/a/b.rs");
    }
}
