//! Push notifications (`docs/push.md`): what a computer sends a paired
//! phone when an agent needs its owner, and what the phone sends back when
//! an action of the notification is pressed.
//!
//! Shared by the app and the service. The app keeps who wants
//! notifications (a phone registers over the bridge) and writes each
//! space's share of it for that space's service ([`ServiceFile`]); the
//! service watches its agents, says what happened ([`Note`]) and sends it
//! through the gateway ([`gateway`]), and takes the actions pressed.
//!
//! This file is the part free of sockets: sealing, the words, the records,
//! and checking an action.

#[cfg(feature = "gateway")]
pub mod gateway;

use std::path::{Path, PathBuf};

use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};

/// An action is refused this long after it was made (seconds).
const ACT_LIFE: u64 = 600;

// ------------------------------------------------------------------ sealing

/// `plain` for the holder of `to`'s secret key alone:
/// `base64(ephemeral public key ‖ nonce ‖ box)`.
pub fn seal(to: &[u8; 32], plain: &[u8]) -> String {
    use crypto_box::aead::{Aead, AeadCore, OsRng};
    let own = crypto_box::SecretKey::generate(&mut OsRng);
    let b = crypto_box::SalsaBox::new(&crypto_box::PublicKey::from(*to), &own);
    let nonce = crypto_box::SalsaBox::generate_nonce(&mut OsRng);
    let mut out = own.public_key().as_bytes().to_vec();
    out.extend_from_slice(&nonce);
    // Encrypting a slice in memory does not fail.
    out.extend_from_slice(&b.encrypt(&nonce, plain).unwrap_or_default());
    B64.encode(out)
}

/// What was sealed to the public key of `secret`.
pub fn open(secret: &[u8; 32], sealed: &str) -> Option<Vec<u8>> {
    open_with_nonce(secret, sealed).map(|(plain, _)| plain)
}

fn open_with_nonce(secret: &[u8; 32], sealed: &str) -> Option<(Vec<u8>, [u8; 24])> {
    use crypto_box::aead::Aead;
    let wire = B64.decode(sealed.trim()).ok()?;
    if wire.len() < 32 + 24 {
        return None;
    }
    let from: [u8; 32] = wire[..32].try_into().ok()?;
    let nonce: [u8; 24] = wire[32..56].try_into().ok()?;
    let b = crypto_box::SalsaBox::new(
        &crypto_box::PublicKey::from(from),
        &crypto_box::SecretKey::from(*secret),
    );
    let plain = b
        .decrypt(crypto_box::Nonce::from_slice(&nonce), &wire[56..])
        .ok()?;
    Some((plain, nonce))
}

/// A keypair to seal to (its secret, its public key): tests' and a new
/// gateway's.
pub fn keypair() -> ([u8; 32], [u8; 32]) {
    let secret = crypto_box::SecretKey::generate(&mut crypto_box::aead::OsRng);
    (secret.to_bytes(), *secret.public_key().as_bytes())
}

// ------------------------------------------------------------ who wants it

/// What a device wants to hear of: each kind can be turned off on the
/// phone. A device that names none (an older app) hears of all, but for a
/// subtask's finished turn, which is told only to one that asks for it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Events {
    /// A turn finished.
    pub finished: bool,
    /// An approval is waited for.
    pub permission: bool,
    /// A turn failed, or the agent asks a question.
    pub attention: bool,
    /// The plan's limit is near.
    pub usage: bool,
    /// A subtask finished its turn (one that does not report to its parent):
    /// off unless the device turns it on, `finished` being on too.
    pub workers: bool,
}

impl Default for Events {
    fn default() -> Self {
        Self {
            finished: true,
            permission: true,
            attention: true,
            usage: true,
            workers: false,
        }
    }
}

impl Events {
    pub fn from_json(v: Option<&Value>) -> Self {
        let on = |k: &str| {
            v.and_then(|v| v.get(k))
                .and_then(Value::as_bool)
                .unwrap_or(true)
        };
        let workers = v
            .and_then(|v| v.get("workers"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Self {
            finished: on("finished"),
            permission: on("permission"),
            attention: on("attention"),
            usage: on("usage"),
            workers,
        }
    }

    pub fn to_json(self) -> Value {
        json!({ "finished": self.finished, "permission": self.permission, "attention": self.attention, "usage": self.usage, "workers": self.workers })
    }

    /// Whether a note of `kind` is wanted.
    pub fn wants(self, kind: Kind) -> bool {
        match kind {
            Kind::Permission => self.permission,
            Kind::Question | Kind::Failed | Kind::Limited => self.attention,
            Kind::Finished => self.finished,
            Kind::Usage => self.usage,
        }
    }

    /// Whether `note` is wanted: its kind, and a subtask's finished turn
    /// only by a device that asked to hear of those.
    pub fn hears(self, note: &Note) -> bool {
        self.wants(note.kind) && (self.workers || !(note.worker && note.kind == Kind::Finished))
    }
}

/// A device that wants notifications: its APNs token and how it reads.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Wants {
    /// APNs' device token, hex.
    pub token: String,
    /// `production` or `development`: which of Apple's servers knows it.
    pub env: String,
    /// The app's bundle id (its APNs topic). Empty: an older app's, which is
    /// the gateway's own topic.
    pub app: String,
    /// The device's language (`zh`, `en`).
    pub lang: String,
    /// Its Home Screen icon (`@aries/core/appIcons`' id): its Live
    /// Activity's mark is drawn in its colours. Empty: an older app's.
    pub icon: String,
    /// Says only that something needs the owner, not what.
    pub hide: bool,
    /// The pairing token it authenticated with: it stays on the list while
    /// that token is good.
    pub pairing: String,
    /// The space on this Mac it reaches (its service's home); `None`: the
    /// first.
    pub space: Option<String>,
    /// What it wants to hear of.
    pub events: Events,
    /// Its Live Activity's tokens: what starts one, and the one showing now.
    pub activity: ActivityTokens,
}

/// A phone's Live Activity tokens (hex), as it last registered them.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct ActivityTokens {
    /// Starts a Live Activity by push (iOS 17.2+); empty: it wants none.
    pub start: String,
    /// The Live Activity of this computer showing now; empty: none.
    pub live: String,
}

impl ActivityTokens {
    fn from_json(v: Option<&Value>) -> Self {
        let s = |k: &str| {
            v.and_then(|v| v.get(k))
                .and_then(Value::as_str)
                .filter(|t| hex_token(t))
                .unwrap_or_default()
                .to_owned()
        };
        Self {
            start: s("start"),
            live: s("live"),
        }
    }

    fn to_json(&self) -> Value {
        json!({ "start": self.start, "live": self.live })
    }
}

/// An APNs token: hex, as long as Apple's are.
pub fn hex_token(t: &str) -> bool {
    !t.is_empty() && t.len() <= 400 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Wants {
    fn from_json(d: &Value) -> Self {
        let s = |k: &str| {
            d.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        Self {
            token: s("token"),
            env: s("env"),
            app: s("app"),
            lang: s("lang"),
            icon: s("icon"),
            hide: d.get("hide").and_then(Value::as_bool).unwrap_or(false),
            pairing: s("pairing"),
            space: d.get("space").and_then(Value::as_str).map(str::to_owned),
            events: Events::from_json(d.get("events")),
            activity: ActivityTokens::from_json(d.get("activity")),
        }
    }

    fn to_json(&self) -> Value {
        json!({ "token": self.token, "env": self.env, "app": self.app, "lang": self.lang, "icon": self.icon, "hide": self.hide, "pairing": self.pairing, "space": self.space, "events": self.events.to_json(), "activity": self.activity.to_json() })
    }
}

/// The app's record, kept in `push.json` in its data folder: this
/// computer's id at the gateway, the gateways' keys as first seen (by the
/// app, for the phones' own use), and the devices that want notifications
/// (by the id each made for itself).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Record {
    pub id: String,
    pub gateways: Vec<(String, [u8; 32])>,
    pub devices: Vec<(String, Wants)>,
}

impl Record {
    pub fn from_json(v: &Value) -> Self {
        Self {
            id: v
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            gateways: v
                .get("gateways")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .filter_map(|(host, key)| {
                    Some((
                        host.clone(),
                        B64.decode(key.as_str()?).ok()?.try_into().ok()?,
                    ))
                })
                .collect(),
            devices: v
                .get("devices")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .map(|(id, d)| (id.clone(), Wants::from_json(d)))
                .filter(|(_, w)| !w.token.is_empty())
                .collect(),
        }
    }

    pub fn to_json(&self) -> Value {
        let gateways: serde_json::Map<String, Value> = self
            .gateways
            .iter()
            .map(|(h, k)| (h.clone(), B64.encode(k).into()))
            .collect();
        let devices: serde_json::Map<String, Value> = self
            .devices
            .iter()
            .map(|(id, w)| (id.clone(), w.to_json()))
            .collect();
        json!({ "id": self.id, "gateways": gateways, "devices": devices })
    }

    /// The record at `path`, with an id made now when it has none.
    #[cfg(feature = "gateway")]
    pub fn load(path: &Path) -> Self {
        let mut r = read_json(path)
            .map(|v| Self::from_json(&v))
            .unwrap_or_default();
        if r.id.is_empty() {
            r.id = uuid::Uuid::new_v4().simple().to_string();
            r.save(path);
        }
        r
    }

    pub fn save(&self, path: &Path) {
        write_private(path, &self.to_json());
    }

    /// What `device` said it wants: an empty token takes it off the list.
    /// An entry of another id with the same APNs token is the same install
    /// under an id it made again (its Keychain lost): it goes, or the phone
    /// hears everything twice and its Live Activity is started each second.
    /// Whether anything changed.
    pub fn register(&mut self, device: &str, wants: Wants) -> bool {
        let before = self.devices.clone();
        self.devices
            .retain(|(id, w)| id != device && (wants.token.is_empty() || w.token != wants.token));
        if !wants.token.is_empty() {
            self.devices.push((device.to_owned(), wants));
        }
        before != self.devices
    }

    /// `device` forgot this computer: it comes off the list, when it is the
    /// one that registered with `pairing` (no device takes another off).
    /// Whether anything changed.
    pub fn forget(&mut self, device: &str, pairing: &str) -> bool {
        let before = self.devices.len();
        self.devices
            .retain(|(id, w)| !(id == device && w.pairing == pairing));
        before != self.devices.len()
    }

    /// Only the devices whose pairing token is still one of `good` stay.
    /// Whether anything changed.
    pub fn keep_only(&mut self, good: &[String]) -> bool {
        let before = self.devices.len();
        self.devices.retain(|(_, w)| good.contains(&w.pairing));
        before != self.devices.len()
    }

    /// The devices of `space` that want notifications.
    pub fn wanting(&self, space: Option<&str>) -> Vec<Wants> {
        self.devices
            .iter()
            .filter(|(_, w)| w.space.as_deref() == space)
            .map(|(_, w)| w.clone())
            .collect()
    }

    /// The spaces some device wants notifications from (`None`: the first).
    pub fn spaces(&self) -> Vec<Option<String>> {
        let mut out: Vec<Option<String>> = Vec::new();
        for (_, w) in &self.devices {
            if !out.contains(&w.space) {
                out.push(w.space.clone());
            }
        }
        out
    }

    /// The id at the gateway of the service of `space`: the computer's own
    /// for the first, a name of its own for each other (one socket per id:
    /// two services sharing one would put each other off).
    pub fn space_id(&self, space: Option<&str>) -> String {
        match space {
            None => self.id.clone(),
            Some(home) => format!("{}-{:016x}", self.id, fnv(home.as_bytes())),
        }
    }

    /// The key to seal with for `gateway`: the one first seen. `None` when
    /// the gateway now says another, which is not trusted.
    pub fn gateway_key(&mut self, gateway: &str, said: [u8; 32]) -> Option<[u8; 32]> {
        trust(&mut self.gateways, gateway, said)
    }
}

/// `said` for `gateway` among the keys first seen: kept when new, `None`
/// when it is not the one first seen.
fn trust(known: &mut Vec<(String, [u8; 32])>, gateway: &str, said: [u8; 32]) -> Option<[u8; 32]> {
    match known.iter().find(|(h, _)| h == gateway) {
        Some((_, first)) => (*first == said).then_some(said),
        None => {
            known.push((gateway.to_owned(), said));
            Some(said)
        }
    }
}

/// FNV-1a: a short, steady name for a path.
fn fnv(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x100000001b3)
    })
}

/// What the app tells a space's service for its notifications, in
/// `push.json` in the service's home: its id at the gateway, the gateway,
/// the devices of that space, and what an action is checked with (the
/// bridge's secret and the pairing tokens good now). Kept as the user's
/// alone (0600), as the bridge's own record is.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct ServiceFile {
    pub id: String,
    /// `host:port` of the relay whose server is the gateway; empty: none.
    pub gateway: String,
    pub tls: bool,
    pub devices: Vec<Wants>,
    pub secret: Option<[u8; 32]>,
    pub tokens: Vec<String>,
}

/// One entry per APNs token, the last (the newest registration) kept where
/// it stood: an app's record from before [`Record::register`] took the older
/// ones off may name one install twice.
fn newest_per_token(devices: Vec<Wants>) -> Vec<Wants> {
    let mut out: Vec<Wants> = Vec::with_capacity(devices.len());
    for w in devices.into_iter().rev() {
        if !out.iter().any(|o| o.token == w.token) {
            out.push(w);
        }
    }
    out.reverse();
    out
}

impl ServiceFile {
    pub const NAME: &'static str = "push.json";

    pub fn from_json(v: &Value) -> Self {
        Self {
            id: v
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            gateway: v
                .get("gateway")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            tls: v.get("tls").and_then(Value::as_bool).unwrap_or(false),
            devices: newest_per_token(
                v.get("devices")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .map(Wants::from_json)
                    .filter(|w| !w.token.is_empty())
                    .collect(),
            ),
            secret: v
                .get("secret")
                .and_then(Value::as_str)
                .and_then(|k| B64.decode(k).ok())
                .and_then(|k| k.try_into().ok()),
            tokens: v
                .get("tokens")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|t| t.as_str().map(str::to_owned))
                .collect(),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "gateway": self.gateway,
            "tls": self.tls,
            "devices": self.devices.iter().map(Wants::to_json).collect::<Vec<_>>(),
            "secret": self.secret.map(|k| B64.encode(k)),
            "tokens": self.tokens,
        })
    }

    pub fn path(home: &Path) -> PathBuf {
        home.join(Self::NAME)
    }

    pub fn load(home: &Path) -> Self {
        read_json(&Self::path(home))
            .map(|v| Self::from_json(&v))
            .unwrap_or_default()
    }

    /// Writes it when it says something new (or takes it away when there
    /// is nobody to tell). Whether the file changed.
    pub fn store(&self, home: &Path) -> bool {
        let path = Self::path(home);
        if self.devices.is_empty() {
            return std::fs::remove_file(&path).is_ok();
        }
        if read_json(&path).as_ref() == Some(&self.to_json()) {
            return false;
        }
        write_private(&path, &self.to_json());
        true
    }
}

/// The gateways' keys as a service first saw them, in its home
/// (`push-gateways.json`): one that says another later is not trusted.
pub fn trust_gateway(home: &Path, gateway: &str, said: [u8; 32]) -> Option<[u8; 32]> {
    let path = home.join("push-gateways.json");
    let mut known: Vec<(String, [u8; 32])> = read_json(&path)
        .and_then(|v| v.as_object().cloned())
        .into_iter()
        .flatten()
        .filter_map(|(h, k)| Some((h, B64.decode(k.as_str()?).ok()?.try_into().ok()?)))
        .collect();
    let before = known.len();
    let key = trust(&mut known, gateway, said);
    if known.len() != before {
        let map: serde_json::Map<String, Value> = known
            .iter()
            .map(|(h, k)| (h.clone(), B64.encode(k).into()))
            .collect();
        write_private(&path, &Value::Object(map));
    }
    key
}

/// The devices a service took off its list when they said they forgot
/// the computer, by their ids with the pairing token each came with
/// (`push-forgotten.json` in its home): the app takes them off its record
/// and revokes their pairings, then clears the list.
pub fn forgotten(home: &Path) -> Vec<(String, String)> {
    read_json(&home.join("push-forgotten.json"))
        .and_then(|v| v.as_array().cloned())
        .into_iter()
        .flatten()
        .filter_map(|e| {
            Some((
                e.get("device")?.as_str()?.to_owned(),
                e.get("pairing")?.as_str()?.to_owned(),
            ))
        })
        .collect()
}

pub fn note_forgotten(home: &Path, device: &str, pairing: &str) {
    let mut all = forgotten(home);
    all.push((device.to_owned(), pairing.to_owned()));
    let v: Vec<Value> = all
        .iter()
        .map(|(d, p)| json!({ "device": d, "pairing": p }))
        .collect();
    write_private(&home.join("push-forgotten.json"), &Value::Array(v));
}

pub fn clear_forgotten(home: &Path) {
    let _ = std::fs::remove_file(home.join("push-forgotten.json"));
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// `value` at `path`, for the user alone.
fn write_private(path: &Path, value: &Value) {
    let _ = path.parent().map(std::fs::create_dir_all);
    if std::fs::write(path, value.to_string()).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
    }
}

// ------------------------------------------------------------ what to say

/// What happened, as a notification says it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// It waits for an approval.
    Permission,
    /// It asks a question.
    Question,
    /// It finished its turn.
    Finished,
    /// Its turn failed.
    Failed,
    /// The plan's usage limit stopped its turn: it goes on by itself once
    /// that lifts (`Note::until`).
    Limited,
    /// The plan's limit is near.
    Usage,
}

impl Kind {
    /// The notification's category: what the phone offers on it (allow and
    /// deny on an approval; a reply and mute on the rest; nothing on a limit).
    fn category(self) -> &'static str {
        match self {
            Kind::Permission => "PERMISSION",
            Kind::Question | Kind::Failed | Kind::Limited => "ATTENTION",
            Kind::Finished => "FINISHED",
            Kind::Usage => "USAGE",
        }
    }
}

/// An agent's news for a notification.
#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    pub kind: Kind,
    pub agent: String,
    /// The conversation's name.
    pub title: String,
    /// The project it is in.
    pub project: String,
    /// What it is about: the approval's command, the question, the reply's
    /// first words, the error.
    pub detail: String,
    /// The approval waited for, for the notification's actions.
    pub permission: Option<String>,
    /// The automation whose run it is.
    pub schedule: Option<String>,
    /// A subtask's (an agent with a parent), not a conversation's own.
    pub worker: bool,
    /// When one the usage limit stopped goes on by itself, as the computer's
    /// clock says it ("15:00", or "12/18 15:00" on another day).
    pub until: Option<String>,
}

fn zh(lang: &str) -> bool {
    lang.starts_with("zh")
}

/// What a note's state says before its project ("Approval needed"), as
/// Lody's notifications say it: nothing for a turn that finished, whose
/// reply says it; an automation's run says it is one.
fn status_words(kind: Kind, scheduled: bool, zh: bool) -> Option<&'static str> {
    Some(match (kind, scheduled, zh) {
        (Kind::Finished, _, _) => return None,
        (Kind::Permission, false, true) => "需要授权",
        (Kind::Permission, false, false) => "Approval needed",
        (Kind::Permission, true, true) => "自动化需要授权",
        (Kind::Permission, true, false) => "Automation needs approval",
        (Kind::Question, false, true) => "需要回答",
        (Kind::Question, false, false) => "Answer needed",
        (Kind::Question, true, true) => "自动化需要回答",
        (Kind::Question, true, false) => "Automation needs an answer",
        (Kind::Failed, false, true) => "执行失败",
        (Kind::Failed, false, false) => "Execution failed",
        (Kind::Failed, true, true) => "自动化执行失败",
        (Kind::Failed, true, false) => "Automation failed",
        (Kind::Limited, _, true) => "用量限制",
        (Kind::Limited, _, false) => "Usage limit",
        (Kind::Usage, _, true) => "额度",
        (Kind::Usage, _, false) => "Plan limit",
    })
}

/// What a hidden note says: its state alone.
fn hidden_words(kind: Kind, zh: bool) -> &'static str {
    status_words(kind, false, zh).unwrap_or(if zh { "已完成" } else { "Done" })
}

fn untitled(zh: bool) -> &'static str {
    if zh {
        "未命名对话"
    } else {
        "Untitled conversation"
    }
}

/// The push of `note` to a device that `wants` it (`docs/push.md`, the
/// sealed JSON), from the computer called `host` at the gateway, worded as
/// Lody's: the title is the conversation; the body's first line its state
/// (none when it just finished), project and automation ("Approval needed ·
/// aries"), the second what it is about (the command, the question, the
/// reply's first words, the error; when one the usage limit stopped goes
/// on). Hidden: the state alone.
pub fn note_push(host: &str, note: &Note, wants: &Wants) -> Value {
    let zh = zh(&wants.lang);
    let body = if wants.hide {
        hidden_words(note.kind, zh).to_owned()
    } else {
        let title = note.title.trim();
        let schedule = note
            .schedule
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != title);
        let context: Vec<String> = [
            status_words(note.kind, note.schedule.is_some(), zh).map(str::to_owned),
            Some(clip(&note.project, 64)),
            schedule.map(|s| clip(s, 64)),
        ]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect();
        let detail = match (note.kind, note.until.as_deref()) {
            (Kind::Limited, Some(at)) if zh => format!("{at} 自动继续"),
            (Kind::Limited, Some(at)) => format!("Continues by itself at {at}"),
            _ => clip(&note.detail, 200),
        };
        let lines: Vec<String> = [context.join(" · "), detail]
            .into_iter()
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            if zh {
                "打开对话查看详情。"
            } else {
                "Open the conversation to see more."
            }
            .to_owned()
        } else {
            lines.join("\n")
        }
    };
    let title = if wants.hide {
        "Aries".to_owned()
    } else if note.title.trim().is_empty() {
        untitled(zh).to_owned()
    } else {
        clip(&note.title, 80)
    };
    let mut data = json!({ "host": host, "agent": note.agent });
    if let Some(p) = &note.permission {
        data["permission"] = p.clone().into();
    }
    to_app(
        json!({
            "token": wants.token,
            "env": wants.env,
            "title": title,
            "body": clip_lines(&body, 240),
            "category": note.kind.category(),
            "thread": note.agent,
            // A later word about the same agent takes the earlier one's place.
            "collapse": format!("agent-{}", clip(&note.agent, 48)),
            "data": data,
        }),
        wants,
    )
}

/// One push for several agents that finished (or failed, or met the usage
/// limit) at once: "3 agents finished", their names under it. A single one
/// is its own.
pub fn notes_push(host: &str, notes: &[Note], wants: &Wants) -> Option<Value> {
    match notes {
        [] => None,
        [one] => Some(note_push(host, one, wants)),
        many => {
            let zh = zh(&wants.lang);
            let failed = many
                .iter()
                .filter(|n| matches!(n.kind, Kind::Failed | Kind::Limited))
                .count();
            let title = match (zh, failed) {
                (true, 0) => format!("{} 个 agent 已完成", many.len()),
                (true, _) => format!("{} 个 agent 有了结果", many.len()),
                (false, 0) => format!("{} agents finished", many.len()),
                (false, _) => format!("{} agents are done", many.len()),
            };
            let body = if wants.hide {
                if zh {
                    "打开 Aries 查看"
                } else {
                    "Open Aries to see them"
                }
                .to_owned()
            } else {
                many.iter()
                    .map(|n| {
                        let mark = match (n.kind, zh) {
                            (Kind::Failed, true) => "（执行失败）",
                            (Kind::Failed, false) => " (failed)",
                            (Kind::Limited, true) => "（用量限制）",
                            (Kind::Limited, false) => " (usage limit)",
                            _ => "",
                        };
                        let title = if n.title.trim().is_empty() {
                            untitled(zh).to_owned()
                        } else {
                            clip(&n.title, 60)
                        };
                        format!("{title}{mark}")
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            Some(to_app(
                json!({
                    "token": wants.token,
                    "env": wants.env,
                    "title": title,
                    "body": clip_lines(&body, 240),
                    // Of no one conversation: nothing to reply to or mute on it.
                    "category": "AGENTS",
                    "thread": "finished",
                    "collapse": "finished",
                    "data": { "host": host },
                }),
                wants,
            ))
        }
    }
}

/// The push that the plan's limit is near: `label` (`Claude · Weekly`) at
/// `percent`, running out at `ends` when the pace says so.
pub fn usage_push(
    host: &str,
    label: &str,
    percent: u32,
    ends: Option<&str>,
    wants: &Wants,
) -> Value {
    let zh = zh(&wants.lang);
    let mut body = if zh {
        format!("{label} 已用 {percent}%")
    } else {
        format!("{label} is at {percent}%")
    };
    if let Some(ends) = ends {
        body.push_str(&if zh {
            format!("，按当前速度约 {ends} 用完")
        } else {
            format!(": at this pace it runs out around {ends}")
        });
    }
    to_app(
        json!({
            "token": wants.token,
            "env": wants.env,
            "title": if zh { "套餐额度" } else { "Plan limit" },
            "body": body,
            "category": Kind::Usage.category(),
            "thread": "usage",
            "collapse": format!("usage-{}", clip(label, 40)),
            "data": { "host": host },
        }),
        wants,
    )
}

pub fn signed_out_push(host: &str, integration: &str, wants: &Wants) -> Value {
    let zh = zh(&wants.lang);
    to_app(
        json!({
            "token": wants.token,
            "env": wants.env,
            "title": if zh {
                format!("{integration}登录已失效")
            } else {
                format!("{integration} is signed out")
            },
            "body": if zh {
                "在电脑上的 Aries「集成」页里重新授权，没发出去的消息会自动补发"
            } else {
                "Sign in again under Integrations in Aries on the computer: messages held back are then sent"
            },
            "category": Kind::Usage.category(),
            "thread": "integrations",
            "collapse": format!("signed-out-{}", clip(integration, 40)),
            "data": { "host": host },
        }),
        wants,
    )
}

// ------------------------------------------------------- the Live Activity

/// The type the phone's Live Activity is (`AriesActivityAttributes` in its
/// widget and in the app's module, which must agree with this).
pub const ACTIVITY_TYPE: &str = "AriesActivityAttributes";
/// A Live Activity not heard from this long (seconds) is stale on the
/// phone: the computer tells it more often than this while it shows.
pub const STALE_AFTER: i64 = 15 * 60;
/// The rows a Live Activity shows at most (its push is at most 4 KB).
pub const ACTIVITY_ROWS: usize = 5;

/// Where a conversation is, as the Live Activity says it (and orders it).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Stage {
    Question,
    Permission,
    Running,
    Failed,
    /// Stopped by the plan's usage limit: it goes on by itself once that lifts.
    Limited,
    Done,
}

impl Stage {
    fn key(self) -> &'static str {
        match self {
            Stage::Question => "question",
            Stage::Permission => "permission",
            Stage::Running => "running",
            Stage::Failed => "failed",
            Stage::Limited => "limited",
            Stage::Done => "done",
        }
    }

    fn words(self, zh: bool) -> &'static str {
        match (self, zh) {
            (Stage::Question, true) => "需要回答",
            (Stage::Question, false) => "Answer needed",
            (Stage::Permission, true) => "需要授权",
            (Stage::Permission, false) => "Approval needed",
            (Stage::Running, true) => "运行中",
            (Stage::Running, false) => "Running",
            (Stage::Failed, true) => "执行失败",
            (Stage::Failed, false) => "Failed",
            (Stage::Limited, true) => "用量限制",
            (Stage::Limited, false) => "Usage limit",
            (Stage::Done, true) => "已完成",
            (Stage::Done, false) => "Done",
        }
    }

    /// It waits for its owner.
    pub fn waiting(self) -> bool {
        matches!(self, Stage::Question | Stage::Permission)
    }
}

/// A conversation on the Live Activity.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub agent: String,
    pub stage: Stage,
    pub title: String,
    /// The agent's provider (`claude`, `codex`…), for its mark.
    pub provider: String,
    /// What it waits on: the command, the question.
    pub detail: String,
    /// The approval waited for.
    pub permission: Option<String>,
    /// When it last changed (Unix seconds).
    pub at: i64,
    /// `Limited`: when it goes on (Unix seconds).
    pub until: Option<i64>,
}

/// What the Live Activity shows: the conversations that are running, wait
/// for their owner, or just ended, most pressing first.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Summary {
    pub rows: Vec<Row>,
}

impl Summary {
    /// Its rows in order: waiting first, then running, then ended; the
    /// newest first within each.
    pub fn new(mut rows: Vec<Row>) -> Self {
        rows.sort_by(|a, b| a.stage.cmp(&b.stage).then(b.at.cmp(&a.at)));
        Self { rows }
    }

    /// Something is running or waits for its owner: a Live Activity has
    /// reason to show (not for one waiting out the usage limit alone, which
    /// may be hours away).
    pub fn active(&self) -> bool {
        self.rows
            .iter()
            .any(|r| !matches!(r.stage, Stage::Done | Stage::Failed | Stage::Limited))
    }

    fn count(&self, f: impl Fn(Stage) -> bool) -> usize {
        self.rows.iter().filter(|r| f(r.stage)).count()
    }

    /// The approvals and questions it shows, by id: one new among them is
    /// said aloud on the Live Activity.
    pub fn asking(&self) -> Vec<String> {
        self.rows
            .iter()
            .filter(|r| r.stage.waiting())
            .map(|r| r.permission.clone().unwrap_or_else(|| r.agent.clone()))
            .collect()
    }
}

/// A provider's mark on the Live Activity: two letters, as Lody's.
fn mark(provider: &str) -> String {
    match provider {
        "claude" => "CC".into(),
        "codex" => "CX".into(),
        "gemini" => "GE".into(),
        "antigravity" => "AG".into(),
        "opencode" => "OC".into(),
        other => other
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(2)
            .collect::<String>()
            .to_ascii_uppercase(),
    }
}

/// The Live Activity's `content-state` for a device (`ContentState` of
/// `AriesActivityAttributes`): the counts (`done` all that ended, `failed`
/// how many of them failed: an app from before `failed` shows but `done`),
/// the rows with their words in its language, and its Home Screen icon
/// (whose colours its mark is drawn in).
/// Hidden: no titles, no commands.
pub fn activity_state(summary: &Summary, wants: &Wants) -> Value {
    let zh = zh(&wants.lang);
    let rows: Vec<Value> = summary
        .rows
        .iter()
        .take(ACTIVITY_ROWS)
        .map(|r| {
            let title = if wants.hide || r.title.trim().is_empty() { untitled(zh).to_owned() } else { clip(&r.title, 60) };
            let detail = if wants.hide || !r.stage.waiting() { String::new() } else { clip(&r.detail, 120) };
            // An approval's id: the Live Activity answers it (allow, deny).
            let permission = if r.stage == Stage::Permission { r.permission.clone().unwrap_or_default() } else { String::new() };
            let mut row = json!({ "id": r.agent, "stage": r.stage.key(), "label": r.stage.words(zh), "title": title, "mark": mark(&r.provider), "detail": detail, "permission": permission, "at": r.at });
            if let Some(until) = r.until {
                row["until"] = json!(until);
            }
            row
        })
        .collect();
    json!({
        "waiting": summary.count(Stage::waiting),
        "running": summary.count(|s| s == Stage::Running),
        "done": summary.count(|s| s == Stage::Done || s == Stage::Failed),
        "failed": summary.count(|s| s == Stage::Failed),
        "limited": summary.count(|s| s == Stage::Limited),
        "rows": rows,
        "icon": wants.icon,
    })
}

/// What the Live Activity's push does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActivityEvent {
    /// Starts one (with the push-to-start token).
    Start,
    Update,
    /// Ends it: the last word stays on the Lock Screen for a while.
    End,
}

/// The push of a Live Activity (`docs/push.md`, the sealed JSON with
/// `activity`) to the token `token` of a device that `wants` it, from the
/// computer called `host` at the gateway (which the activity keeps, to
/// say which computer it is of). `alert`: a word said aloud with it (a new
/// approval); a start always has one, as Apple asks.
pub fn activity_push(
    host: &str,
    token: &str,
    event: ActivityEvent,
    summary: &Summary,
    wants: &Wants,
    alert: Option<(String, String)>,
    now: i64,
) -> Value {
    let zh = zh(&wants.lang);
    let state = activity_state(summary, wants);
    let mut activity = json!({
        "event": match event { ActivityEvent::Start => "start", ActivityEvent::Update => "update", ActivityEvent::End => "end" },
        "state": state,
        // Not heard from in a quarter of an hour (the Mac off or asleep, the
        // service stopped): the phone shows it as old and stops its count.
        "stale": now + STALE_AFTER,
    });
    let alert = match (event, alert) {
        (_, Some(a)) => Some(a),
        (ActivityEvent::Start, None) => Some(("Aries".to_owned(), start_words(summary, zh))),
        _ => None,
    };
    if let Some((title, body)) = alert {
        let (title, body) = if wants.hide {
            ("Aries".to_owned(), start_words(summary, zh))
        } else {
            (clip(&title, 80), clip(&body, 160))
        };
        activity["alert"] = json!({ "title": title, "body": body });
    }
    match event {
        ActivityEvent::Start => {
            activity["type"] = json!(ACTIVITY_TYPE);
            activity["attributes"] = json!({ "host": host });
        }
        ActivityEvent::End => activity["dismissal"] = json!(now + 15 * 60),
        ActivityEvent::Update => {}
    }
    to_app(
        json!({ "token": token, "env": wants.env, "activity": activity }),
        wants,
    )
}

/// A push, with the app it goes to (`app`, its APNs topic) when the device
/// said; without it the gateway uses its own (an older app's, and an
/// older gateway's way).
fn to_app(mut push: Value, wants: &Wants) -> Value {
    if !wants.app.is_empty() {
        push["app"] = json!(wants.app);
    }
    push
}

/// "2 running, 1 waits for you."
fn start_words(summary: &Summary, zh: bool) -> String {
    let (waiting, running) = (
        summary.count(Stage::waiting),
        summary.count(|s| s == Stage::Running),
    );
    match (zh, waiting) {
        (true, 0) => format!("{running} 个对话运行中"),
        (true, w) => format!("{w} 个对话在等你"),
        (false, 0) => format!("{running} running"),
        (false, w) => format!("{w} waiting for you"),
    }
}

/// The words a new approval or question is said aloud with on the Live
/// Activity: the conversation, and what it asks.
pub fn activity_alert(row: &Row, zh: bool) -> (String, String) {
    let title = if row.title.trim().is_empty() {
        untitled(zh).to_owned()
    } else {
        row.title.clone()
    };
    let body = if row.detail.trim().is_empty() {
        row.stage.words(zh).to_owned()
    } else {
        format!(
            "{}{}{}",
            row.stage.words(zh),
            if zh { "：" } else { ": " },
            row.detail
        )
    };
    (title, body)
}

/// The mark a limit at `percent` has reached: 95, 80, or 0 below them. A
/// push says each once as the use climbs past it.
pub fn limit_mark(percent: f64) -> u32 {
    if percent >= 95.0 {
        95
    } else if percent >= 80.0 {
        80
    } else {
        0
    }
}

/// Whether a limit now at `mark` is news after `told`, the mark known
/// before: a higher one. The first reading (`None`) is not: the app just
/// started, and what it finds was said already or is old.
pub fn limit_news(told: Option<u32>, mark: u32) -> bool {
    told.is_some_and(|told| mark > told)
}

/// `text` on one line in at most `max` characters, with an ellipsis when cut.
pub fn clip(text: &str, max: usize) -> String {
    let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    cut(&one_line, max)
}

/// `text` with its lines kept (each squeezed), in at most `max` characters.
fn clip_lines(text: &str, max: usize) -> String {
    let lines: Vec<String> = text
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect();
    cut(&lines.join("\n"), max)
}

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    text.chars()
        .take(max.saturating_sub(1))
        .chain(['…'])
        .collect()
}

/// A reply's first words for a notification: its text without Markdown's
/// marks (headings, emphasis, code fences, list bullets, links' addresses).
pub fn excerpt(markdown: &str) -> String {
    let mut out = Vec::new();
    let mut headings = Vec::new();
    let mut fence = false;
    for line in markdown.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            fence = !fence;
            continue;
        }
        if fence
            || t.is_empty()
            || t.chars()
                .all(|c| matches!(c, '-' | '*' | '_' | '=' | '|' | ':' | ' '))
        {
            continue;
        }
        // A heading ("## Done") is a label, not what was said: kept only
        // when there is nothing else.
        if t.starts_with('#') {
            headings.push(unmark(t.trim_start_matches('#').trim()));
            continue;
        }
        let t = t.trim_start_matches(['>', ' ']);
        let t = t
            .strip_prefix("- ")
            .or_else(|| t.strip_prefix("* "))
            .unwrap_or(t);
        out.push(unmark(t));
        if out
            .iter()
            .map(|l: &String| l.chars().count())
            .sum::<usize>()
            > 240
        {
            break;
        }
    }
    if out.is_empty() {
        headings.join(" ")
    } else {
        out.join(" ")
    }
}

/// A line without emphasis marks and with links as their words.
fn unmark(line: &str) -> String {
    let mut s = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '*' | '`' => {}
            '_' if s.ends_with(' ')
                || s.is_empty()
                || chars.peek().is_none_or(|n| *n == ' ' || *n == '_') => {}
            // `[words](address)`: the words.
            ']' if chars.peek() == Some(&'(') => {
                for n in chars.by_ref() {
                    if n == ')' {
                        break;
                    }
                }
            }
            '[' => {}
            c => s.push(c),
        }
    }
    s
}

// ----------------------------------------------------------------- actions

/// What a pressed action asks of the computer.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    Permission {
        agent: String,
        permission: String,
        allow: bool,
    },
    Reply {
        agent: String,
        text: String,
    },
    /// Its conversation notifies only of what it asks and its failures from now on.
    Mute {
        agent: String,
    },
    /// The device forgot this computer: its push registration (by the id
    /// it made for itself) goes, and so does its own pairing.
    Forget {
        device: String,
    },
    /// The device's Live Activity of this computer, started by a push while
    /// the app was not open: its token (empty: it ended), plus an optional
    /// APNs device token identifying which paired device sent the report.
    Activity {
        live: String,
        device: Option<String>,
    },
}

/// The action a device sealed to the computer (the sealed JSON of
/// `docs/push.md`), for [`check_act`].
pub fn act_json(token: &str, at: u64, act: &Act) -> Value {
    match act {
        Act::Permission {
            agent,
            permission,
            allow,
        } => {
            json!({ "token": token, "at": at, "kind": "permission", "agent": agent, "permission": permission, "allow": allow })
        }
        Act::Reply { agent, text } => {
            json!({ "token": token, "at": at, "kind": "reply", "agent": agent, "text": text })
        }
        Act::Mute { agent } => {
            json!({ "token": token, "at": at, "kind": "mute", "agent": agent })
        }
        Act::Forget { device } => {
            json!({ "token": token, "at": at, "kind": "forget", "device": device })
        }
        Act::Activity {
            live,
            device: Some(dev),
        } if !dev.is_empty() => {
            json!({ "token": token, "at": at, "kind": "activity", "live": live, "device": dev })
        }
        Act::Activity { live, .. } => {
            json!({ "token": token, "at": at, "kind": "activity", "live": live })
        }
    }
}

/// The action in `sealed`, opened with the bridge's `secret`, when one of
/// `tokens` (the paired devices') made it within the last ten minutes of
/// `now` (seconds). The token it came with, too.
pub fn check_act(
    secret: &[u8; 32],
    sealed: &str,
    tokens: &[String],
    now: u64,
) -> Result<(String, Act), &'static str> {
    check_act_inner(secret, sealed, tokens, now).map(|(token, _, _, act)| (token, act))
}

fn check_act_inner(
    secret: &[u8; 32],
    sealed: &str,
    tokens: &[String],
    now: u64,
) -> Result<(String, u64, [u8; 24], Act), &'static str> {
    let (plain, nonce) = open_with_nonce(secret, sealed).ok_or("not for this computer")?;
    let v: Value = serde_json::from_slice(&plain).map_err(|_| "not an action")?;
    let s = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let token = s("token");
    if token.is_empty() || !tokens.contains(&token) {
        return Err("not a paired device");
    }
    let at = v.get("at").and_then(Value::as_u64).unwrap_or(0);
    if now.abs_diff(at) > ACT_LIFE {
        return Err("too old");
    }
    let act = match s("kind").as_str() {
        "permission" => Act::Permission {
            agent: s("agent"),
            permission: s("permission"),
            allow: v.get("allow").and_then(Value::as_bool).unwrap_or(false),
        },
        "reply" => Act::Reply {
            agent: s("agent"),
            text: s("text"),
        },
        "mute" => Act::Mute { agent: s("agent") },
        "forget" => Act::Forget {
            device: s("device"),
        },
        "activity" => {
            let live = s("live");
            if !live.is_empty() && !hex_token(&live) {
                return Err("incomplete action");
            }
            let dev = s("device");
            let device = if dev.is_empty() {
                None
            } else if hex_token(&dev) {
                Some(dev)
            } else {
                return Err("incomplete action");
            };
            Act::Activity { live, device }
        }
        _ => return Err("unknown action"),
    };
    let complete = match &act {
        Act::Permission {
            agent, permission, ..
        } => !agent.is_empty() && !permission.is_empty(),
        Act::Reply { agent, text } => !agent.is_empty() && !text.trim().is_empty(),
        Act::Mute { agent } => !agent.is_empty(),
        Act::Forget { device } => !device.is_empty(),
        Act::Activity { .. } => true,
    };
    if !complete {
        return Err("incomplete action");
    }
    Ok((token, at, nonce, act))
}

/// Bounded replay-protection cache keyed by authenticated `(pairing_token, aead_nonce)`
/// and retained for each action's full [`ACT_LIFE`] validity window around its authenticated
/// `at` timestamp (covering clock skew in both directions).
///
/// Keying on the AEAD-authenticated nonce + pairing identity rather than the raw wire
/// encoding makes replay detection immune to Curve25519 non-canonical ephemeral public key
/// encodings and base64 re-encoding, and at capacity occupied unexpired entries are never
/// evicted early.
pub struct ActDeduper {
    seen: std::collections::HashMap<(String, [u8; 24]), u64>,
    store: Option<PathBuf>,
    store_healthy: bool,
}

impl Default for ActDeduper {
    fn default() -> Self {
        Self {
            seen: std::collections::HashMap::new(),
            store: None,
            store_healthy: true,
        }
    }
}

impl ActDeduper {
    const MAX_ENTRIES: usize = 1024;

    /// Loads any unexpired persisted replay entries from `path` and atomically persists
    /// future accepted actions there (mode `0o600`), so replay protection survives restarts.
    /// Distinguishes a missing store (`NotFound` -> healthy empty store) from an unreadable
    /// or corrupt store (marks unhealthy and fails closed until repaired).
    pub fn with_store(path: PathBuf, now: u64) -> Self {
        let mut seen = std::collections::HashMap::new();
        let store_healthy = match std::fs::read_to_string(&path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(Value::Array(items)) => {
                    let mut ok = true;
                    for item in items {
                        let (Some(pairing), Some(nonce_b64), Some(at)) = (
                            item.get("p").and_then(Value::as_str),
                            item.get("n").and_then(Value::as_str),
                            item.get("at").and_then(Value::as_u64),
                        ) else {
                            ok = false;
                            break;
                        };
                        let Ok(decoded) = B64.decode(nonce_b64) else {
                            ok = false;
                            break;
                        };
                        let Ok(nonce) = <[u8; 24]>::try_from(decoded.as_slice()) else {
                            ok = false;
                            break;
                        };
                        if now.abs_diff(at) <= ACT_LIFE {
                            seen.insert((pairing.to_owned(), nonce), at);
                        }
                    }
                    ok
                }
                _ => false,
            },
        };
        Self {
            seen,
            store: Some(path),
            store_healthy,
        }
    }

    fn serialize_store(&self) -> Option<(std::path::PathBuf, Option<String>)> {
        let path = self.store.clone()?;
        if self.seen.is_empty() {
            return Some((path, None));
        }
        let rows: Vec<Value> = self
            .seen
            .iter()
            .map(|((pairing, nonce), at)| {
                json!({
                    "p": pairing,
                    "n": B64.encode(nonce),
                    "at": at,
                })
            })
            .collect();
        Some((path, Some(Value::Array(rows).to_string())))
    }

    fn write_store(path: &std::path::Path, data: Option<String>) -> Result<(), &'static str> {
        use std::io::Write;
        let Some(data) = data else {
            return match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err("replay store unavailable"),
            };
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|_| "replay store unavailable")?;
        }
        let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let write_res = (|| -> std::io::Result<()> {
            let mut f = opts.open(&tmp)?;
            f.write_all(data.as_bytes())?;
            f.sync_all()?;
            std::fs::rename(&tmp, path)?;
            #[cfg(unix)]
            if let Some(parent) = path.parent() {
                let dir = std::fs::File::open(parent)?;
                dir.sync_all()?;
            }
            Ok(())
        })();
        if write_res.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err("replay store unavailable");
        }
        Ok(())
    }

    fn persist(&self) -> Result<(), &'static str> {
        let Some((path, data)) = self.serialize_store() else {
            return Ok(());
        };
        Self::write_store(&path, data)
    }

    #[cfg(feature = "gateway")]
    async fn persist_async(&self) -> Result<(), &'static str> {
        let Some((path, data)) = self.serialize_store() else {
            return Ok(());
        };
        tokio::task::spawn_blocking(move || Self::write_store(&path, data))
            .await
            .map_err(|_| "replay store unavailable")?
    }

    pub fn check_fresh(
        &mut self,
        secret: &[u8; 32],
        sealed: &str,
        tokens: &[String],
        now: u64,
    ) -> Result<(String, Act), &'static str> {
        if self.store.is_some() && !self.store_healthy {
            return Err("replay store unavailable");
        }
        let before = self.seen.len();
        self.seen.retain(|_, &mut at| now.abs_diff(at) <= ACT_LIFE);
        let pruned = self.seen.len() != before;
        let (token, at, nonce, act) = match check_act_inner(secret, sealed, tokens, now) {
            Ok(v) => v,
            Err(e) => {
                if pruned {
                    let _ = self.persist();
                }
                return Err(e);
            }
        };
        let key = (token.clone(), nonce);
        if self.seen.contains_key(&key) {
            if pruned {
                let _ = self.persist();
            }
            return Err("replayed action");
        }
        if self.seen.len() >= Self::MAX_ENTRIES {
            if pruned {
                let _ = self.persist();
            }
            return Err("too many actions");
        }
        self.seen.insert(key.clone(), at);
        if let Err(err) = self.persist() {
            self.seen.remove(&key);
            return Err(err);
        }
        Ok((token, act))
    }

    #[cfg(feature = "gateway")]
    pub async fn check_fresh_async(
        &mut self,
        secret: &[u8; 32],
        sealed: &str,
        tokens: &[String],
        now: u64,
    ) -> Result<(String, Act), &'static str> {
        if self.store.is_some() && !self.store_healthy {
            return Err("replay store unavailable");
        }
        let before = self.seen.len();
        self.seen.retain(|_, &mut at| now.abs_diff(at) <= ACT_LIFE);
        let pruned = self.seen.len() != before;
        let (token, at, nonce, act) = match check_act_inner(secret, sealed, tokens, now) {
            Ok(v) => v,
            Err(e) => {
                if pruned {
                    let _ = self.persist_async().await;
                }
                return Err(e);
            }
        };
        let key = (token.clone(), nonce);
        if self.seen.contains_key(&key) {
            if pruned {
                let _ = self.persist_async().await;
            }
            return Err("replayed action");
        }
        if self.seen.len() >= Self::MAX_ENTRIES {
            if pruned {
                let _ = self.persist_async().await;
            }
            return Err("too many actions");
        }
        self.seen.insert(key.clone(), at);
        if let Err(err) = self.persist_async().await {
            self.seen.remove(&key);
            return Err(err);
        }
        Ok((token, act))
    }
}

/// The gateway of a relay endpoint (`host:port`): the same server, over
/// TLS when the relay is. Paseo's own relay has none.
pub fn gateway_url(endpoint: &str, tls: bool, query: &str) -> Option<String> {
    let endpoint = endpoint.trim();
    if endpoint.is_empty() || endpoint.starts_with("relay.paseo.sh") {
        return None;
    }
    Some(format!(
        "{}://{endpoint}/push?{query}",
        if tls { "wss" } else { "ws" }
    ))
}

#[cfg(feature = "gateway")]
pub(crate) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod pbt_tests;
#[cfg(test)]
mod tests;
