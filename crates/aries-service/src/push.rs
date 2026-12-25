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

use aries_push::{
    Act, ActivityEvent, Kind, Note, Row, ServiceFile, Stage, Summary, Wants, gateway,
};
use serde_json::{Value, json};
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
/// take it as old (`aries_push::STALE_AFTER` unheard): a third of it, so one
/// lost push does not make it stale.
const LIVE_HEARTBEAT: Duration = Duration::from_secs(aries_push::STALE_AFTER as u64 / 3);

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
    pub(crate) file: ServiceFile,
    read_at: Option<SystemTime>,
    /// To the gateway's socket, once it runs.
    pub(crate) tx: Option<mpsc::UnboundedSender<Value>>,
    /// Turns' ends waiting to be said, with when.
    waiting: Vec<(Instant, Note)>,
    /// Each device's Live Activity, keyed uniquely per device (`"{pairing}:{apns_token}"`)
    /// so two devices sharing a pairing token never collide or thrash Live Activity pushes.
    lives: HashMap<String, Live>,
}

fn live_key(w: &Wants) -> String {
    if w.token.is_empty() {
        w.pairing.clone()
    } else {
        format!("{}:{}", w.pairing, w.token)
    }
}

fn is_supervised_worker(record: &Value) -> bool {
    let has_parent = record["parentAgentId"]
        .as_str()
        .is_some_and(|s| !s.is_empty());
    has_parent
        && record
            .pointer("/lineage/visibility")
            .and_then(Value::as_str)
            != Some("promoted")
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
                let s = |k: &str| {
                    v[k].as_str()
                        .filter(|t| aries_push::hex_token(t))
                        .unwrap_or_default()
                        .to_owned()
                };
                (
                    pairing,
                    Live {
                        token: s("token"),
                        registered: s("registered"),
                        since: Some(Instant::now()),
                        ..Default::default()
                    },
                )
            })
            .collect();
        let mut pusher = Self {
            home,
            file: ServiceFile::default(),
            read_at: None,
            tx: None,
            waiting: Vec::new(),
            lives,
        };
        pusher.reload();
        pusher
    }

    /// The Live Activities' tokens, kept for the next start of the service.
    fn keep_lives(&self) {
        let kept: serde_json::Map<String, Value> = self
            .lives
            .iter()
            .filter(|(_, l)| !l.token.is_empty() || !l.registered.is_empty())
            .map(|(p, l)| {
                (
                    p.clone(),
                    json!({ "token": l.token, "registered": l.registered }),
                )
            })
            .collect();
        let path = self.home.join(LIVES);
        if kept.is_empty() {
            let _ = std::fs::remove_file(path);
        } else if std::fs::write(&path, Value::Object(kept).to_string()).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }

    /// The device that registered with `pairing` says which Live Activity of
    /// this computer shows on it now (empty: none), from a push's start
    /// while the app was not open. When `device` (the APNs token) is supplied,
    /// updates only that device; for legacy reports without `device`, updates
    /// only when `pairing` resolves uniquely so one phone never overwrites another.
    pub fn reported(&mut self, pairing: &str, device: Option<&str>, live: String) {
        let matching: Vec<&Wants> = self
            .file
            .devices
            .iter()
            .filter(|w| w.pairing == pairing)
            .collect();
        let target_key = if let Some(dev) = device.filter(|d| !d.is_empty()) {
            matching
                .iter()
                .find(|w| w.token == dev)
                .map(|w| live_key(w))
        } else if matching.len() == 1 {
            Some(live_key(matching[0]))
        } else if matching.is_empty() {
            Some(pairing.to_owned())
        } else {
            // Ambiguous legacy report across multiple phones sharing a pairing: do not clobber.
            None
        };
        let Some(key) = target_key else {
            return;
        };
        let l = self.lives.entry(key).or_default();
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
        let devices: Vec<Wants> = self
            .file
            .devices
            .iter()
            .filter(|w| !w.activity.start.is_empty() || !w.activity.live.is_empty())
            .cloned()
            .collect();
        // Migrate legacy bare-`pairing` keys from older `push-activity.json` files when unique.
        for w in &devices {
            let key = live_key(w);
            if key != w.pairing && !self.lives.contains_key(&key) {
                let shared_pairing = devices.iter().filter(|o| o.pairing == w.pairing).count() > 1;
                if !shared_pairing && let Some(old) = self.lives.remove(&w.pairing) {
                    self.lives.insert(key, old);
                }
            }
        }
        let valid_keys: std::collections::HashSet<String> = devices.iter().map(live_key).collect();
        let before = self.lives.len();
        self.lives.retain(|key, _| valid_keys.contains(key));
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
            let live = self.lives.entry(live_key(&w)).or_default();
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
            let push = |event, token: &str, alert| {
                aries_push::activity_push(&self.file.id, token, event, &summary, &w, alert, unix)
            };
            if live.token.is_empty() {
                if summary.active()
                    && !w.activity.start.is_empty()
                    && live
                        .started
                        .is_none_or(|t| now.duration_since(t) > START_AGAIN)
                {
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
            let new = asking
                .iter()
                .find(|a| !live.told.contains(a))
                .and_then(|a| {
                    summary.rows.iter().find(|r| {
                        r.permission.as_deref() == Some(a.as_str())
                            || (r.permission.is_none() && r.agent == *a && r.stage.waiting())
                    })
                });
            let since = live.sent_at.map(|t| now.duration_since(t));
            let changed = live.shown.as_ref() != Some(&shows)
                && (new.is_some() || since.is_none_or(|d| d >= LIVE_EVERY));
            if changed || since.is_some_and(|d| d >= LIVE_HEARTBEAT) {
                let alert =
                    new.map(|row| aries_push::activity_alert(row, w.lang.starts_with("zh")));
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

    /// The service stops: each Live Activity showing is ended, lest the
    /// phone count on for hours what nothing runs any more. Whether any was
    /// (the pushes then want a moment to go).
    pub fn end_lives(&mut self) -> bool {
        let Some(tx) = self.tx.clone() else {
            return false;
        };
        let unix = chrono::Utc::now().timestamp();
        let summary = Summary::new(Vec::new());
        let mut ended = false;
        for w in &self.file.devices {
            let Some(live) = self.lives.get_mut(&live_key(w)) else {
                continue;
            };
            if live.token.is_empty() {
                continue;
            }
            let mut end = aries_push::activity_push(
                &self.file.id,
                &live.token,
                ActivityEvent::End,
                &summary,
                w,
                None,
                unix,
            );
            // Off at once: what it last showed no longer holds.
            end["activity"]["dismissal"] = json!(unix);
            let _ = tx.send(end);
            live.token.clear();
            live.started = None;
            live.since = None;
            live.shown = None;
            ended = true;
        }
        if ended {
            self.keep_lives();
        }
        ended
    }

    /// The app's `push.json`, read again when it changed.
    fn reload(&mut self) {
        let modified = std::fs::metadata(ServiceFile::path(&self.home))
            .and_then(|m| m.modified())
            .ok();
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

    /// Sends a high-priority notification immediately without waiting for
    /// [`CONFIRM`] (e.g. parent worker circuit breaker tripped).
    pub fn note_now(&mut self, note: Note) {
        if self.file.devices.is_empty() {
            return;
        }
        self.waiting.retain(|(_, n)| n.agent != note.agent);
        self.send(&[note]);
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
        let (due, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.waiting)
            .into_iter()
            .partition(|(at, _)| *at <= now);
        self.waiting = later;
        let notes: Vec<Note> = due.into_iter().map(|(_, n)| n).collect();
        self.send(&notes);
    }

    /// The plan's limit is near (the app watches the plans).
    pub fn usage(&self, label: &str, percent: u32, ends: Option<&str>) {
        let Some(tx) = &self.tx else { return };
        for wants in self.file.devices.iter().filter(|w| w.events.usage) {
            let _ = tx.send(aries_push::usage_push(
                &self.file.id,
                label,
                percent,
                ends,
                wants,
            ));
        }
    }

    fn send(&self, notes: &[Note]) {
        let Some(tx) = &self.tx else { return };
        for wants in &self.file.devices {
            let wanted: Vec<Note> = notes
                .iter()
                .filter(|n| wants.events.hears(n))
                .cloned()
                .collect();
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
    let replay_store = shared.borrow().home.join("push-seen.json");
    shared.borrow_mut().push.tx = Some(tx);
    let (s1, s2, s3, s4, s5) = (
        shared.clone(),
        shared.clone(),
        shared.clone(),
        shared.clone(),
        shared.clone(),
    );
    tokio::task::spawn_local(async move {
        gateway::computer_loop_persisted(
            Some(replay_store),
            move || {
                let host = s1.borrow();
                let f = &host.push.file;
                (!f.gateway.is_empty() && !f.id.is_empty() && !f.devices.is_empty()).then(|| {
                    gateway::Target {
                        endpoint: f.gateway.clone(),
                        tls: f.tls,
                        id: f.id.clone(),
                    }
                })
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
        Act::Permission {
            agent,
            permission,
            allow,
        } => {
            // Answered already, here or on another device: nothing to do.
            let waiting = shared
                .borrow()
                .state
                .agents
                .get(&agent)
                .is_some_and(|record| {
                    record["pendingPermissions"]
                        .as_array()
                        .is_some_and(|asked| asked.iter().any(|p| p["id"] == permission.as_str()))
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
        Act::Mute { agent } => {
            if !shared.borrow().state.agents.contains_key(&agent) {
                return;
            }
            json!({ "type": "update_agent_request", "agentId": agent, "labels": { "aries.muted": "1" }, "requestId": crate::state::id() })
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
        Act::Activity { live, device } => {
            shared
                .borrow_mut()
                .push
                .reported(token, device.as_deref(), live);
            return;
        }
    };
    if let Err(error) = crate::host::dispatch(shared, &request) {
        eprintln!("A notification's action: {error}");
    }
}

/// Where the service keeps its devices' Live Activity tokens.
const LIVES: &str = "push-activity.json";

/// Whether the user muted conversation `agent` (the label `aries.muted`), or
/// the one it is a supervised worker of: only what it asks and its failures
/// are told then.
fn muted(state: &crate::state::State, agent: &str) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut next = Some(agent);
    while let Some(id) = next.filter(|id| seen.insert(*id)) {
        let Some(record) = state.agents.get(id) else {
            return false;
        };
        if record
            .pointer("/labels/aries.muted")
            .and_then(Value::as_str)
            == Some("1")
        {
            return true;
        }
        next = record["parentAgentId"]
            .as_str()
            .filter(|_| is_supervised_worker(record));
    }
    false
}

/// What an agent's record says of it for a notification; none for a muted
/// conversation's, unless it asks for something or failed.
pub fn note_of(
    state: &crate::state::State,
    agent: &str,
    kind: Kind,
    detail: String,
    permission: Option<String>,
) -> Option<Note> {
    let record = state.agents.get(agent)?;
    // Another computer's: its user is told there.
    if crate::borrow::is_lent(record) {
        return None;
    }
    if matches!(kind, Kind::Finished | Kind::Limited) && muted(state, agent) {
        return None;
    }
    let project = record["workspaceId"]
        .as_str()
        .and_then(|ws| state.workspaces.get(ws))
        .map(|ws| place(state, ws))
        .unwrap_or_default();
    let root_id = crate::orchestration::root_of(state, agent);
    // An automation's run (or a supervised worker under one) says which automation.
    let schedule = record
        .pointer("/labels/aries.schedule-id")
        .and_then(Value::as_str)
        .or_else(|| {
            state
                .agents
                .get(&root_id)
                .and_then(|r| r.pointer("/labels/aries.schedule-id"))
                .and_then(Value::as_str)
        })
        .map(|id| {
            state
                .schedules
                .get(id)
                .and_then(|s| s["name"].as_str())
                .unwrap_or_default()
                .to_owned()
        });
    let title = record
        .pointer("/lineage/label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            record["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            record["parentAgentId"]
                .as_str()
                .and_then(|pid| state.agents.get(pid))
                .and_then(|p| p["title"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default()
        .to_owned();
    let worker = is_supervised_worker(record);
    // One the usage limit stopped: when it goes on by itself.
    let until = record["continueAt"]
        .as_str()
        .filter(|_| kind == Kind::Limited)
        .and_then(|at| clock(at, chrono::Utc::now(), &chrono::Local));
    Some(Note {
        kind,
        agent: agent.to_owned(),
        title,
        project,
        detail,
        permission,
        schedule,
        worker,
        until,
    })
}

/// When `at` (RFC 3339) comes on `zone`'s clock, as of `now`: "15:00" that
/// same day, "12/18 15:00" on another.
fn clock<Tz: chrono::TimeZone>(
    at: &str,
    now: chrono::DateTime<chrono::Utc>,
    zone: &Tz,
) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let at = chrono::DateTime::parse_from_rfc3339(at)
        .ok()?
        .with_timezone(zone);
    let today = now.with_timezone(zone).date_naive();
    Some(
        at.format(if at.date_naive() == today {
            "%H:%M"
        } else {
            "%-m/%-d %H:%M"
        })
        .to_string(),
    )
}

/// What the Live Activity shows of `state` at `now` (Unix seconds): the
/// conversations that run or wait for their owner (including parents steadily
/// waiting on active notifying workers), those that wait for the usage limit
/// to lift (`continueAt`, read or not), supervised workers awaiting input
/// (`pendingPermissions`) or non-notifying workers running/ready for user
/// review, and those that ended within the hour and are not read yet.
/// Intermediate notifying workers stay rolled up under their parent so the
/// Live Activity never flip-flops between turns.
pub fn summary(state: &crate::state::State, now: i64) -> Summary {
    let index = crate::orchestration::AgentIndex::build(state);
    let at = |record: &Value, key: &str| {
        record[key]
            .as_str()
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
            .map(|t| t.timestamp())
    };
    let rows = state
        .agents
        .iter()
        .filter_map(|(id, record)| {
            if !record["archivedAt"].is_null() || crate::borrow::is_lent(record) {
                return None;
            }
            let has_parent = is_supervised_worker(record);
            let asked = record["pendingPermissions"]
                .as_array()
                .and_then(|a| a.first());
            let attention = record["requiresAttention"] == true;
            // A muted conversation shows only while it asks for something, or failed.
            let failed = record["status"] != "running"
                && record["continueAt"].is_null()
                && attention
                && record["attentionReason"] == "error";
            if asked.is_none() && !failed && muted(state, id) {
                return None;
            }

            if has_parent {
                // Supervised workers waiting on approval/questions ALWAYS surface to the phone.
                // Non-notifying workers (e.g. Review or "pause for my review") surface while
                // running or unread; notifying workers stay rolled up under their parent.
                let non_notifying = record
                    .pointer("/lineage/notifyParent")
                    .and_then(Value::as_bool)
                    == Some(false);
                let stage = match asked {
                    Some(request) if request["kind"] == "question" => Stage::Question,
                    Some(_) => Stage::Permission,
                    None if !non_notifying => return None,
                    None if record["status"] == "running" => Stage::Running,
                    None if attention && record["attentionReason"] == "error" => Stage::Failed,
                    None if attention && record["attentionReason"] == "finished" => Stage::Done,
                    None => return None,
                };
                let ended = matches!(stage, Stage::Done | Stage::Failed);
                let when = if ended {
                    at(record, "updatedAt")
                } else {
                    at(record, "lastUserMessageAt").or_else(|| at(record, "updatedAt"))
                }
                .unwrap_or(now);
                if ended && now - when > ENDED_SHOWN {
                    return None;
                }
                let detail = asked
                    .map(|request| asked_words(request).1)
                    .unwrap_or_default();
                let title = record
                    .pointer("/lineage/label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| record["title"].as_str())
                    .unwrap_or_default()
                    .to_owned();
                return Some(Row {
                    agent: id.clone(),
                    stage,
                    title,
                    provider: record["provider"].as_str().unwrap_or_default().to_owned(),
                    detail,
                    permission: asked.and_then(|r| r["id"].as_str()).map(str::to_owned),
                    at: when,
                    until: None,
                });
            }

            let waiting_on_workers = index.has_active_notifying_subtree(state, id);
            let until = at(record, "continueAt");
            let stage = match asked {
                Some(request) if request["kind"] == "question" => Stage::Question,
                Some(_) => Stage::Permission,
                None if record["status"] == "running" => Stage::Running,
                None if until.is_some() => Stage::Limited,
                None if attention && record["attentionReason"] == "error" => Stage::Failed,
                None if waiting_on_workers => Stage::Running,
                None if attention && record["attentionReason"] == "finished" => Stage::Done,
                None => return None,
            };
            let scheduled = record
                .pointer("/labels/aries.schedule-id")
                .is_some_and(|v| !v.is_null());
            if scheduled && matches!(stage, Stage::Running | Stage::Done) {
                return None;
            }
            // A turn's start for what runs or waits (what changes while it
            // runs would say nothing new); its end for what ended, or stopped
            // at the usage limit (shown until it goes on, however long).
            let ended = matches!(stage, Stage::Done | Stage::Failed);
            let when = if ended || stage == Stage::Limited {
                at(record, "updatedAt")
            } else {
                at(record, "lastUserMessageAt").or_else(|| at(record, "updatedAt"))
            }
            .unwrap_or(now);
            if ended && now - when > ENDED_SHOWN {
                return None;
            }
            let detail = asked
                .map(|request| asked_words(request).1)
                .unwrap_or_default();
            Some(Row {
                agent: id.clone(),
                stage,
                title: record["title"].as_str().unwrap_or_default().to_owned(),
                provider: record["provider"].as_str().unwrap_or_default().to_owned(),
                detail,
                permission: asked.and_then(|r| r["id"].as_str()).map(str::to_owned),
                at: when,
                until: if stage == Stage::Limited { until } else { None },
            })
        })
        .collect();
    Summary::new(rows)
}

/// Where an agent works, as the sidebar names it: its project's own record
/// (a workspace keeps a copy of the names it was made with, which a rename
/// leaves behind), and a worktree's branch.
pub(crate) fn place(state: &crate::state::State, workspace: &Value) -> String {
    let named = |v: &Value| {
        v["projectDisplayName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let project = workspace["projectId"]
        .as_str()
        .and_then(|id| state.projects.get(id))
        .and_then(named)
        .or_else(|| named(workspace))
        .or_else(|| {
            workspace["projectRootPath"].as_str().and_then(|p| {
                std::path::Path::new(p)
                    .file_name()?
                    .to_str()
                    .map(str::to_owned)
            })
        })
        .unwrap_or_default();
    match workspace
        .pointer("/gitRuntime/currentBranch")
        .and_then(Value::as_str)
    {
        Some(branch) if workspace["workspaceKind"] == "worktree" && !branch.is_empty() => {
            format!("{project} / {branch}")
        }
        _ => project,
    }
}

/// An approval's or a question's words: the question asked, else what it
/// is about (the command, the file, what is searched or fetched; a tool's
/// asking has no title of its own: a client says it from its detail), else
/// its title or the tool's name.
pub fn asked_words(request: &Value) -> (Kind, String) {
    let text = |path: &str| {
        request
            .pointer(path)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    };
    if request["kind"] == "question" {
        let q = text("/input/questions/0/question")
            .or(text("/title"))
            .unwrap_or_default();
        return (Kind::Question, q.to_owned());
    }
    let what = [
        "/detail/command",
        "/input/command",
        "/detail/filePath",
        "/input/file_path",
        "/detail/query",
        "/detail/url",
        "/title",
        "/description",
        "/name",
    ]
    .into_iter()
    .find_map(text)
    .unwrap_or_default();
    (Kind::Permission, what.to_owned())
}

/// Whether an agent's event is kept quiet (no push notification):
/// - Permissions and questions ALWAYS notify (even for supervised workers and
///   automations) so a worker never silently blocks waiting for user input.
/// - An automation's run stays quiet on ordinary completion (`Kind::Finished`),
///   but notifies on failure, permissions, and questions.
/// - Supervised notifying workers (`notifyParent: true`, or child agents without
///   explicit `notifyParent: false`) stay quiet on completion and individual
///   failure so their parent notifies once after coalesced synthesis (or
///   immediately if its circuit breaker trips).
/// - Non-notifying workers (`lineage.notifyParent == false`, e.g. Review or
///   "pause for my review") notify for user inspection on failure, and on
///   completion only the devices that turned subtasks on (`Events::hears`).
pub fn quiet(record: &Value, kind: Kind) -> bool {
    if matches!(kind, Kind::Permission | Kind::Question) {
        return false;
    }
    let scheduled = record
        .pointer("/labels/aries.schedule-id")
        .is_some_and(|v| !v.is_null());
    if scheduled && kind == Kind::Finished {
        return true;
    }
    if is_supervised_worker(record) {
        let non_notifying = record
            .pointer("/lineage/notifyParent")
            .and_then(Value::as_bool)
            == Some(false);
        return !non_notifying;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(agent: &str, kind: Kind) -> Note {
        Note {
            kind,
            agent: agent.into(),
            title: "t".into(),
            project: "p".into(),
            detail: String::new(),
            permission: None,
            schedule: None,
            worker: false,
            until: None,
        }
    }

    fn pusher() -> (Pusher, mpsc::UnboundedReceiver<Value>) {
        let mut p = Pusher::new(std::env::temp_dir().join("aries-push-none"));
        p.file = ServiceFile {
            id: "mac1".into(),
            devices: vec![aries_push::Wants {
                token: "t".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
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
    fn a_subtask_s_finished_turn_is_pushed_only_to_a_device_that_turned_it_on() {
        let (mut p, mut rx) = pusher();
        let done = || Note {
            worker: true,
            ..note("w", Kind::Finished)
        };
        p.note(done());
        p.waiting[0].0 = Instant::now();
        p.tick();
        assert!(rx.try_recv().is_err(), "off by default");
        // What it fails with is told all the same.
        p.note(Note {
            worker: true,
            ..note("w", Kind::Failed)
        });
        p.waiting[0].0 = Instant::now();
        p.tick();
        assert!(rx.try_recv().is_ok());
        p.file.devices[0].events.workers = true;
        p.note(done());
        p.waiting[0].0 = Instant::now();
        p.tick();
        assert_eq!(rx.try_recv().unwrap()["category"], "FINISHED");
    }

    #[test]
    fn an_automation_s_run_is_news_only_when_it_failed() {
        let scheduled = json!({ "labels": { "aries.schedule-id": "s1" }, "parentAgentId": null });
        assert!(quiet(&scheduled, Kind::Finished));
        assert!(!quiet(&scheduled, Kind::Failed));
        assert!(!quiet(&scheduled, Kind::Permission));
        assert!(!quiet(&scheduled, Kind::Question));
        // Supervised notifying workers stay quiet on completion/individual failure,
        // but ALWAYS notify on permissions/questions so they never silently hang.
        let notifying_worker = json!({
            "parentAgentId": "p",
            "lineage": { "parentAgentId": "p", "visibility": "supervised", "notifyParent": true }
        });
        assert!(quiet(&notifying_worker, Kind::Finished));
        assert!(quiet(&notifying_worker, Kind::Failed));
        assert!(!quiet(&notifying_worker, Kind::Permission));
        assert!(!quiet(&notifying_worker, Kind::Question));
        // Non-notifying workers (Review / "pause for my review") notify once for user inspection.
        let review_worker = json!({
            "parentAgentId": "p",
            "lineage": { "parentAgentId": "p", "visibility": "supervised", "notifyParent": false }
        });
        assert!(!quiet(&review_worker, Kind::Finished));
        assert!(!quiet(&review_worker, Kind::Failed));
        assert!(!quiet(&review_worker, Kind::Permission));
        assert!(!quiet(&json!({ "parentAgentId": null }), Kind::Finished));
    }

    #[test]
    fn note_now_sends_immediately_and_clears_pending_delayed_note() {
        let (mut p, mut rx) = pusher();
        p.note(note("a", Kind::Finished));
        assert!(rx.try_recv().is_err());
        p.note_now(note("a", Kind::Failed));
        assert_eq!(rx.try_recv().unwrap()["category"], "ATTENTION");
        assert!(p.waiting.is_empty());
    }

    #[test]
    fn live_activity_surfaces_waiting_workers_and_keeps_parent_steady_while_cohort_runs() {
        let mut state = crate::state::State::default();
        // Idle parent waiting on an active notifying worker should stay steadily Stage::Running.
        state.agents.insert(
            "parent".into(),
            agent("idle", json!({ "title": "Main task" })),
        );
        state.agents.insert(
            "w-run".into(),
            agent(
                "running",
                json!({
                    "parentAgentId": "parent",
                    "title": "Running worker",
                    "lineage": { "parentAgentId": "parent", "visibility": "supervised", "notifyParent": true }
                }),
            ),
        );
        // Supervised worker asking for approval must surface cleanly on the Live Activity!
        state.agents.insert(
            "w-ask".into(),
            agent(
                "running",
                json!({
                    "parentAgentId": "parent",
                    "title": "Blocked worker",
                    "lineage": { "parentAgentId": "parent", "visibility": "supervised", "notifyParent": true, "label": "Run tests" },
                    "pendingPermissions": [{ "id": "p-w1", "kind": "tool", "detail": { "command": "cargo test" } }]
                }),
            ),
        );
        // Non-notifying worker finished unread should surface for user review.
        state.agents.insert(
            "w-rev".into(),
            agent(
                "idle",
                json!({
                    "parentAgentId": "parent",
                    "title": "Review",
                    "requiresAttention": true,
                    "attentionReason": "finished",
                    "lineage": { "parentAgentId": "parent", "visibility": "supervised", "notifyParent": false, "label": "Code review" }
                }),
            ),
        );
        // Tripped circuit breaker parent surfaces as Stage::Failed, NOT Stage::Running.
        state.agents.insert(
            "broken".into(),
            agent(
                "idle",
                json!({
                    "title": "Tripped parent",
                    "requiresAttention": true,
                    "attentionReason": "error",
                    "consecutiveWorkerFailures": 3
                }),
            ),
        );
        state
            .inbox
            .insert("broken".into(), vec![json!({ "workerId": "w-x" })]);

        let s = summary(&state, NOW);
        assert_eq!(
            s.rows
                .iter()
                .map(|r| (r.agent.as_str(), r.stage))
                .collect::<Vec<_>>(),
            [
                ("w-ask", Stage::Permission),
                ("parent", Stage::Running),
                ("broken", Stage::Failed),
                ("w-rev", Stage::Done),
            ]
        );
        assert_eq!(s.rows[0].title, "Run tests");
        assert_eq!(s.rows[0].detail, "cargo test");
        assert_eq!(s.rows[0].permission.as_deref(), Some("p-w1"));
    }

    #[test]
    fn a_notification_names_the_project_as_it_is_now_named() {
        let mut state = crate::state::State::default();
        state.projects.insert("p".into(), json!({ "projectId": "p", "projectDisplayName": "aries", "projectRootPath": "/x/aries" }));
        // Made before the rename, and named after an imported conversation.
        state.workspaces.insert("w".into(), json!({ "projectId": "p", "name": "manish erp", "projectDisplayName": "sophon", "workspaceKind": "directory" }));
        state.workspaces.insert("t".into(), json!({ "projectId": "p", "name": "x", "workspaceKind": "worktree", "gitRuntime": { "currentBranch": "feat" } }));
        state
            .agents
            .insert("a".into(), json!({ "title": "t", "workspaceId": "w" }));
        state
            .agents
            .insert("b".into(), json!({ "title": "t", "workspaceId": "t" }));
        assert_eq!(
            note_of(&state, "a", Kind::Finished, String::new(), None)
                .unwrap()
                .project,
            "aries"
        );
        assert_eq!(
            note_of(&state, "b", Kind::Finished, String::new(), None)
                .unwrap()
                .project,
            "aries / feat"
        );
    }

    #[test]
    fn a_muted_conversation_is_told_of_only_when_it_asks_or_failed() {
        let mut state = crate::state::State::default();
        let worker = |visibility: &str| {
            json!({ "parentAgentId": "m", "requiresAttention": true, "attentionReason": "finished",
                "lineage": { "parentAgentId": "m", "visibility": visibility, "notifyParent": false } })
        };
        for (id, record) in [
            (
                "m",
                agent("running", json!({ "labels": { "aries.muted": "1" } })),
            ),
            (
                "back",
                agent("running", json!({ "labels": { "aries.muted": "0" } })),
            ),
            ("w", agent("running", worker("supervised"))),
            ("promoted", agent("running", worker("promoted"))),
        ] {
            state.agents.insert(id.into(), record);
        }
        let told = |id: &str, kind| note_of(&state, id, kind, String::new(), None).is_some();
        for kind in [Kind::Finished, Kind::Limited] {
            assert!(!told("m", kind));
            assert!(!told("w", kind), "its worker is muted with it");
            assert!(told("back", kind));
            assert!(told("promoted", kind), "a conversation of its own");
        }
        for kind in [Kind::Permission, Kind::Question, Kind::Failed] {
            assert!(told("m", kind) && told("w", kind));
        }
        let shown = |state: &crate::state::State| {
            let mut ids: Vec<_> = summary(state, NOW)
                .rows
                .into_iter()
                .map(|r| r.agent)
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(shown(&state), ["back", "promoted"]);
        let m = state.agents.get_mut("m").unwrap();
        m["status"] = json!("error");
        m["requiresAttention"] = json!(true);
        m["attentionReason"] = json!("error");
        m["updatedAt"] = json!("2026-12-03T07:39:00Z");
        assert_eq!(shown(&state), ["back", "m", "promoted"]);
        // Stopped by the usage limit, it goes on by itself.
        state.agents.get_mut("m").unwrap()["continueAt"] = json!("2026-12-03T09:00:00Z");
        assert_eq!(shown(&state), ["back", "promoted"]);
        state.agents.get_mut("m").unwrap()["pendingPermissions"] =
            json!([{ "id": "p", "kind": "tool", "name": "Bash" }]);
        assert_eq!(shown(&state), ["back", "m", "promoted"]);
    }

    #[test]
    fn one_the_usage_limit_stopped_is_told_when_it_goes_on() {
        let mut state = crate::state::State::default();
        state.agents.insert(
            "a".into(),
            json!({ "title": "t", "continueAt": "2026-12-17T07:00:00Z" }),
        );
        assert!(
            note_of(&state, "a", Kind::Limited, String::new(), None)
                .unwrap()
                .until
                .is_some()
        );
        // A failure says no time.
        assert_eq!(
            note_of(&state, "a", Kind::Failed, String::new(), None)
                .unwrap()
                .until,
            None
        );
        let east8 = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-17T03:00:00Z")
            .unwrap()
            .to_utc();
        assert_eq!(
            clock("2026-12-17T07:00:00Z", now, &east8).as_deref(),
            Some("15:00")
        );
        assert_eq!(
            clock("2026-12-17T17:30:00Z", now, &east8).as_deref(),
            Some("12/18 01:30")
        );
        assert_eq!(
            clock("2026-12-17T07:00:00Z", now, &chrono::Utc).as_deref(),
            Some("07:00")
        );
        assert_eq!(clock("soon", now, &east8), None);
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
        state
            .agents
            .insert("run".into(), agent("running", json!({})));
        state.agents.insert("ask".into(), agent("running", json!({ "pendingPermissions": [{ "id": "p1", "kind": "tool", "detail": { "command": "npm test" } }] })));
        state.agents.insert(
            "done".into(),
            agent(
                "idle",
                json!({ "requiresAttention": true, "attentionReason": "finished" }),
            ),
        );
        state.agents.insert("read".into(), agent("idle", json!({})));
        state.agents.insert("old".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "error", "updatedAt": "2026-12-03T05:00:00Z" })));
        state.agents.insert(
            "gone".into(),
            agent("running", json!({ "archivedAt": "2026-12-03T07:00:00Z" })),
        );
        state.agents.insert(
            "sub".into(),
            agent("running", json!({ "parentAgentId": "run" })),
        );
        state.agents.insert(
            "cron".into(),
            agent("running", json!({ "labels": { "aries.schedule-id": "s" } })),
        );
        let s = summary(&state, NOW);
        assert_eq!(
            s.rows
                .iter()
                .map(|r| (r.agent.as_str(), r.stage))
                .collect::<Vec<_>>(),
            [
                ("ask", Stage::Permission),
                ("run", Stage::Running),
                ("done", Stage::Done)
            ]
        );
        assert_eq!(
            (s.rows[0].detail.as_str(), s.rows[0].permission.as_deref()),
            ("npm test", Some("p1"))
        );
        // What runs is dated by its turn's start, what ended by its end.
        assert_eq!((s.rows[1].at, s.rows[2].at), (NOW - 40 * 60, NOW - 35 * 60));
        assert!(s.active());
    }

    #[test]
    fn the_live_activity_shows_what_waits_for_the_usage_limit_until_it_goes_on() {
        let mut state = crate::state::State::default();
        let stopped = |extra: Value| {
            let mut a = agent(
                "error",
                json!({ "attentionReason": "error", "updatedAt": "2026-12-03T03:00:00Z" }),
            );
            for (k, v) in extra.as_object().unwrap() {
                a[k] = v.clone();
            }
            a
        };
        // Stopped hours ago and read: still shown, with when it goes on; not as failed.
        state.agents.insert(
            "wait".into(),
            stopped(json!({ "continueAt": "2026-12-03T08:00:15Z" })),
        );
        state.agents.insert(
            "boom".into(),
            stopped(json!({ "requiresAttention": true, "updatedAt": "2026-12-03T07:30:00Z" })),
        );
        state.agents.insert(
            "done".into(),
            agent(
                "idle",
                json!({ "requiresAttention": true, "attentionReason": "finished" }),
            ),
        );
        let s = summary(&state, NOW);
        assert_eq!(
            s.rows
                .iter()
                .map(|r| (r.agent.as_str(), r.stage))
                .collect::<Vec<_>>(),
            [
                ("boom", Stage::Failed),
                ("wait", Stage::Limited),
                ("done", Stage::Done)
            ]
        );
        assert_eq!(
            (s.rows[1].at, s.rows[1].until),
            (NOW - 4 * 3600 - 40 * 60, Some(NOW + 20 * 60 + 15))
        );
        assert_eq!(s.rows[0].until, None);
        // Alone, it gives no reason to start or keep a Live Activity.
        assert!(!s.active());
    }

    #[test]
    fn the_service_stopping_ends_the_live_activity_at_once() {
        let (mut p, mut rx, home) = live_pusher();
        // None showing: nothing to end.
        assert!(!p.end_lives());
        assert!(rx.try_recv().is_err());

        let mut state = crate::state::State::default();
        state.agents.insert("a".into(), agent("running", json!({})));
        p.live(&state);
        rx.try_recv().unwrap();
        p.reported("pair", None, "ab12".into());
        assert!(p.end_lives());
        let end = rx.try_recv().unwrap();
        assert_eq!(
            (end["token"].as_str(), end["activity"]["event"].as_str()),
            (Some("ab12"), Some("end"))
        );
        assert!(end["activity"]["dismissal"].as_i64().unwrap() <= chrono::Utc::now().timestamp());
        // Ended once; and forgotten for the next start, which starts anew.
        assert!(!p.end_lives());
        assert!(
            !std::fs::read_to_string(home.join(LIVES))
                .unwrap_or_default()
                .contains("ab12")
        );
        let _ = std::fs::remove_dir_all(home);
    }

    fn live_pusher() -> (Pusher, mpsc::UnboundedReceiver<Value>, PathBuf) {
        let home = std::env::temp_dir().join(format!(
            "aries-live-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let mut p = Pusher::new(home.clone());
        let mut w = aries_push::Wants {
            token: "t".into(),
            pairing: "pair".into(),
            lang: "zh".into(),
            ..Default::default()
        };
        w.activity.start = "5a".into();
        p.file = ServiceFile {
            id: "mac1".into(),
            devices: vec![w],
            ..Default::default()
        };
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
        assert_eq!(
            (start["token"].as_str(), start["activity"]["event"].as_str()),
            (Some("5a"), Some("start"))
        );
        // Not started twice while its token is not heard of.
        p.live(&state);
        assert!(rx.try_recv().is_err());

        // The phone says which it is (woken by the start).
        p.reported("pair", None, "ab12".into());
        assert!(
            std::fs::read_to_string(home.join(LIVES))
                .unwrap()
                .contains("ab12")
        );
        p.live(&state);
        let update = rx.try_recv().unwrap();
        assert_eq!(
            (
                update["token"].as_str(),
                update["activity"]["event"].as_str()
            ),
            (Some("ab12"), Some("update"))
        );
        // Nothing new: nothing sent.
        p.live(&state);
        assert!(rx.try_recv().is_err());

        // An approval asked: said aloud at once.
        state.agents.insert("b".into(), agent("running", json!({ "title": "写周报", "pendingPermissions": [{ "id": "p9", "kind": "tool", "title": "rm -rf build" }] })));
        p.live(&state);
        let asked = rx.try_recv().unwrap();
        assert_eq!(
            asked["activity"]["alert"],
            json!({ "title": "写周报", "body": "需要授权：rm -rf build" })
        );
        assert_eq!(asked["activity"]["state"]["waiting"], 1);

        // All done: it ends, and is not started again.
        state.agents.insert("a".into(), agent("idle", json!({ "requiresAttention": true, "attentionReason": "finished", "updatedAt": chrono::Utc::now().to_rfc3339() })));
        state.agents.remove("b");
        p.live(&state);
        let end = rx.try_recv().unwrap();
        assert_eq!(
            (end["token"].as_str(), end["activity"]["event"].as_str()),
            (Some("ab12"), Some("end"))
        );
        assert_eq!(end["activity"]["state"]["done"], 1);
        p.live(&state);
        assert!(rx.try_recv().is_err());
        assert!(
            !std::fs::read_to_string(home.join(LIVES))
                .unwrap_or_default()
                .contains("ab12")
        );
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
        assert_eq!(
            asked_words(&q),
            (Kind::Question, "Which branch?".to_owned())
        );
        assert_eq!(
            asked_words(&json!({ "kind": "tool", "title": "npm test" })),
            (Kind::Permission, "npm test".to_owned())
        );
        // A tool's asking says what it runs, from its detail.
        let bash = json!({ "kind": "tool", "title": null, "name": "Bash", "detail": { "type": "shell", "command": "npm test" } });
        assert_eq!(
            asked_words(&bash),
            (Kind::Permission, "npm test".to_owned())
        );
        assert_eq!(
            asked_words(
                &json!({ "kind": "tool", "name": "Edit", "detail": { "filePath": "/a/b.rs" } })
            )
            .1,
            "/a/b.rs"
        );
    }
}
