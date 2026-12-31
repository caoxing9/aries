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

mod store;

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
use store::{ForgottenDevice, StoredPushState};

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
    read_at: Option<(SystemTime, u64)>,
    pub(crate) tx: Option<mpsc::UnboundedSender<Value>>,
    gateway_task: Option<tokio::task::JoinHandle<()>>,
    gateway_target: Option<gateway::Target>,
    waiting: Vec<(Instant, Note)>,
    lives: HashMap<String, Live>,
    device_ids: HashMap<String, String>,
    pending_forgotten: Vec<ForgottenDevice>,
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
            gateway_task: None,
            gateway_target: None,
            waiting: Vec::new(),
            lives,
            device_ids: HashMap::new(),
            pending_forgotten: Vec::new(),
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

    fn reload(&mut self) {
        let stamp = store::file_stamp(&self.home);
        if stamp != self.read_at {
            self.read_at = stamp;
            self.apply_stored(store::load(&self.home));
        }
    }

    fn stored_state(&self) -> StoredPushState {
        StoredPushState {
            file: self.file.clone(),
            device_ids: self.device_ids.clone(),
            pending_forgotten: self.pending_forgotten.clone(),
        }
    }

    fn apply_stored(&mut self, state: StoredPushState) {
        self.file = state.file;
        self.device_ids = state.device_ids;
        self.pending_forgotten = state.pending_forgotten;
    }

    pub(crate) fn current_target(&self) -> Option<gateway::Target> {
        let f = &self.file;
        (!f.gateway.is_empty() && !f.id.is_empty() && !f.devices.is_empty()).then(|| {
            gateway::Target {
                endpoint: f.gateway.clone(),
                tls: f.tls,
                id: f.id.clone(),
            }
        })
    }

    pub(crate) fn needs_gateway_refresh(&self) -> bool {
        self.gateway_task.is_some() && self.current_target() != self.gateway_target
    }

    pub(crate) fn register_request(&mut self, request: &Value) -> Result<Value, String> {
        self.reload();
        let mut next = self.stored_state();
        let changed = store::apply_register(&mut next, request);
        if changed || !ServiceFile::path(&self.home).is_file() {
            store::save(&self.home, &next).map_err(|error| error.to_string())?;
            self.read_at = store::file_stamp(&self.home);
        }
        self.apply_stored(next);
        Ok(json!({
            "id": self.file.id,
            "gateway": self.file.gateway,
            "tls": self.file.tls,
        }))
    }

    pub(crate) fn sync_auth_request(&mut self, request: &Value) -> Result<Value, String> {
        self.reload();
        let mut next = self.stored_state();
        let (changed, forgotten, had_legacy) =
            store::apply_sync_auth(&self.home, &mut next, request)?;
        if changed || !ServiceFile::path(&self.home).is_file() {
            store::save(&self.home, &next).map_err(|error| error.to_string())?;
            self.read_at = store::file_stamp(&self.home);
        }
        if had_legacy {
            aries_push::clear_forgotten(&self.home);
        }
        self.apply_stored(next);
        Ok(json!({
            "id": self.file.id,
            "gateway": self.file.gateway,
            "tls": self.file.tls,
            "forgotten": forgotten.iter().map(ForgottenDevice::to_json).collect::<Vec<_>>(),
        }))
    }

    pub(crate) fn forget_from_gateway(&mut self, device: &str, pairing: &str) {
        self.reload();
        let mut next = self.stored_state();
        store::record_forgotten(&mut next, device, pairing);
        if store::save(&self.home, &next).is_ok() {
            self.read_at = store::file_stamp(&self.home);
        }
        self.apply_stored(next);
        if self.current_target().is_none() {
            self.gateway_target = None;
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

    pub(crate) fn signed_out(&self, integration: &str) {
        let Some(tx) = &self.tx else { return };
        for wants in self.file.devices.iter().filter(|w| w.events.attention) {
            let _ = tx.send(aries_push::signed_out_push(
                &self.file.id,
                integration,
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

pub fn start(shared: &Shared) {
    let (tx, rx) = mpsc::unbounded_channel();
    let replay_store = {
        let mut host = shared.borrow_mut();
        if let Some(old) = host.push.gateway_task.take() {
            old.abort();
        }
        host.push.tx = Some(tx);
        host.push.gateway_target = host.push.current_target();
        host.home.join("push-seen.json")
    };
    let (s1, s2, s3, s4, s5) = (
        shared.clone(),
        shared.clone(),
        shared.clone(),
        shared.clone(),
        shared.clone(),
    );
    let task = tokio::task::spawn_local(async move {
        gateway::computer_loop_persisted(
            Some(replay_store),
            move || s1.borrow().push.current_target(),
            move |gw, key| aries_push::trust_gateway(&s2.borrow().home, gw, key),
            move || s3.borrow().push.file.secret,
            move || s4.borrow().push.file.tokens.clone(),
            rx,
            move |token, act| take(&s5, token, act),
        )
        .await;
    });
    shared.borrow_mut().push.gateway_task = Some(task);
}

pub(crate) fn refresh_gateway(shared: &Shared) {
    if shared.borrow().push.needs_gateway_refresh() {
        start(shared);
    }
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
            let mut host = shared.borrow_mut();
            host.push.forget_from_gateway(&device, token);
            host.publish(
                "push.forgotten",
                json!({ "device": device, "pairing": token }),
            );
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
mod store_tests;
#[cfg(test)]
mod tests;
