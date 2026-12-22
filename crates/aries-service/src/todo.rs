//! AI-Agent-native follow-ups ("待办"): deferred mental loops spotted during
//! code reviews, conversations, and automations, verified before reminding the
//! user and closed with one-click confirmation.
//!
//! Security & correctness invariants:
//! - Opt-in via `config.json` `/todo/enabled` (default `false`); every RPC and
//!   background check enforces enablement before and after async operations.
//! - Zero hardcoded provider/integration logic (GitHub, Feishu, etc. plug in
//!   through `todoChecks` / `todoActions` manifest whitelists in `plugin.rs`).
//! - Never stores or runs arbitrary shell strings from agents or items.
//! - Agent RPCs (`todo/agent/*`) strictly require a valid, non-archived caller
//!   token (`ARIES_TODO_TOKEN`), derive project/cwd/role solely from service
//!   state, scope dedupe/list/resolve to that project, reject read-only agents
//!   on mutations, and forbid resolving dismissed/expired items.
//! - External actions use a 2-phase `todo/action/prepare` -> `todo/action/run`
//!   protocol: `prepare` resolves the canonical destination and full outgoing
//!   message via read-only plugin preview and mints a single-use `confirmToken`
//!   bound to `(item_id, revision, payload_sha256, preview)`. `run` requires
//!   that token + exact `expectedRevision`, acquires a unified per-item lock,
//!   durably persists `Executing` BEFORE external dispatch, and passes the
//!   exact pre-verified preview to the plugin.
//! - Undo (`todo/undo`) uses bounded server-recorded snapshots with revision
//!   matching (never accepts client-supplied items or covers external sends).
//! - Each item lives as one atomic JSON file under `<home>/todos/<id>.json`.

use crate::host::{Shared, envelope};
use crate::memory::{Project, Role, project_of, role_of};
use chrono::{Datelike, Duration as ChronoDuration, Local, NaiveTime, TimeZone, Timelike, Weekday};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const SCHEMA_VERSION: u32 = 1;
const MAX_TITLE: usize = 160;
const MAX_SUMMARY: usize = 400;
const MAX_DRAFT: usize = 4_000;
const PROPOSALS_PER_HOUR: usize = 5;
const PROPOSAL_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_REMIND_DAYS: i64 = 7;
const WAITING_DEFER_MS: i64 = 48 * 60 * 60 * 1000;
const MAX_CHECK_FAILS_BEFORE_DUE: u32 = 3;
const STALE_CHECKING_MS: i64 = 90 * 1000;
const MAX_UNDO_RECORDS: usize = 64;
const UNDO_TTL_MS: i64 = 10 * 60 * 1000;
const MAX_CONFIRM_RECORDS: usize = 64;
const CONFIRM_TTL_MS: i64 = 2 * 60 * 1000;
const BATCH_CONCURRENCY: usize = 4;
const MAX_TODO_FILE_BYTES: u64 = 256 * 1024;
const TERMINAL_PRUNE_AGE_MS: i64 = 90 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug)]
struct UndoRecord {
    item_id: String,
    expected_revision: u64,
    snapshot: TodoItem,
    created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionPreview {
    pub channel: String,
    pub destination: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_value: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct TodoSession {
    pub session_id: String,
    pub interactive: bool,
    pub agent_token: Option<String>,
}

impl TodoSession {
    pub fn client(session_id: String, interactive: bool) -> Self {
        Self {
            session_id,
            interactive,
            agent_token: None,
        }
    }

    pub fn agent(token: String) -> Self {
        Self {
            session_id: String::new(),
            interactive: false,
            agent_token: Some(token),
        }
    }
}

#[derive(Clone, Debug)]
struct ConfirmRecord {
    session_id: String,
    item_id: String,
    expected_revision: u64,
    payload_sha256: String,
    preview: ActionPreview,
    draft_override: Option<String>,
    created_at: i64,
}

thread_local! {
    /// Unified per-item lock preventing overlapping checks, actions, and mutations.
    static IN_FLIGHT_ITEMS: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    static UNDO_STORE: RefCell<HashMap<String, UndoRecord>> = RefCell::new(HashMap::new());
    static CONFIRM_STORE: RefCell<HashMap<String, ConfirmRecord>> = RefCell::new(HashMap::new());
}

struct ItemLock {
    id: String,
}

impl ItemLock {
    fn acquire(id: &str) -> Option<Self> {
        let acquired = IN_FLIGHT_ITEMS.with(|set| set.borrow_mut().insert(id.to_owned()));
        acquired.then(|| Self { id: id.to_owned() })
    }
}

impl Drop for ItemLock {
    fn drop(&mut self) {
        IN_FLIGHT_ITEMS.with(|set| {
            set.borrow_mut().remove(&self.id);
        });
    }
}

fn is_item_locked(id: &str) -> bool {
    IN_FLIGHT_ITEMS.with(|set| set.borrow().contains(id))
}

fn payload_digest(item_id: &str, rev: u64, preview: &ActionPreview) -> String {
    let mut hasher = Sha256::new();
    hasher.update(item_id.as_bytes());
    hasher.update(b":");
    hasher.update(rev.to_string().as_bytes());
    hasher.update(b":");
    let canonical = serde_json::to_vec(preview).unwrap_or_default();
    hasher.update(&canonical);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Deterministic delivery idempotency key (40 ASCII chars, compatible with
/// Feishu's 50-char `uuid` limit) stable across retries for the exact same
/// `(item_id, channel, target_kind, target_value, text)`.
fn delivery_idempotency_key(item_id: &str, preview: &ActionPreview) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"aries-todo-delivery-v1:");
    hasher.update(item_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(preview.channel.as_bytes());
    hasher.update(b"\0");
    hasher.update(
        preview
            .target_kind
            .as_deref()
            .unwrap_or_default()
            .as_bytes(),
    );
    hasher.update(b"\0");
    hasher.update(
        preview
            .target_value
            .as_deref()
            .unwrap_or_default()
            .as_bytes(),
    );
    hasher.update(b"\0");
    hasher.update(preview.text.as_bytes());
    let digest = hasher.finalize();
    let mut key = String::from("atd_");
    for b in &digest[..18] {
        use std::fmt::Write;
        let _ = write!(&mut key, "{b:02x}");
    }
    key
}

pub fn clear_session_confirms(session_id: &str) {
    if session_id.is_empty() {
        return;
    }
    CONFIRM_STORE.with(|store| {
        store
            .borrow_mut()
            .retain(|_, rec| rec.session_id != session_id);
    });
}

fn record_confirm(
    session_id: &str,
    item: &TodoItem,
    preview: ActionPreview,
    draft_override: Option<String>,
    at: i64,
) -> String {
    let token = format!("c_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
    let digest = payload_digest(&item.id, item.revision, &preview);
    CONFIRM_STORE.with(|store| {
        let mut map = store.borrow_mut();
        map.retain(|_, rec| at - rec.created_at <= CONFIRM_TTL_MS);
        while map.len() >= MAX_CONFIRM_RECORDS {
            if let Some(oldest) = map
                .iter()
                .min_by_key(|(_, rec)| rec.created_at)
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest);
            } else {
                break;
            }
        }
        map.insert(
            token.clone(),
            ConfirmRecord {
                session_id: session_id.to_owned(),
                item_id: item.id.clone(),
                expected_revision: item.revision,
                payload_sha256: digest,
                preview,
                draft_override,
                created_at: at,
            },
        );
    });
    token
}

fn take_confirm(session_id: &str, token: &str, at: i64) -> Result<ConfirmRecord, String> {
    if token.trim().is_empty() {
        return Err("Missing confirmation token; prepare preview first".to_owned());
    }
    CONFIRM_STORE.with(|store| {
        let mut map = store.borrow_mut();
        map.retain(|_, rec| at - rec.created_at <= CONFIRM_TTL_MS);
        let Some(rec) = map.get(token) else {
            return Err("Confirmation expired or already used; please confirm again".to_owned());
        };
        if rec.session_id != session_id {
            return Err("Confirmation token belongs to another client session".to_owned());
        }
        map.remove(token)
            .ok_or_else(|| "Confirmation expired or already used; please confirm again".to_owned())
    })
}

fn record_undo(previous: &TodoItem, new_revision: u64, at: i64) -> String {
    let token = format!("u_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    UNDO_STORE.with(|store| {
        let mut map = store.borrow_mut();
        map.retain(|_, rec| at - rec.created_at <= UNDO_TTL_MS);
        while map.len() >= MAX_UNDO_RECORDS {
            if let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, rec)| rec.created_at)
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            } else {
                break;
            }
        }
        map.insert(
            token.clone(),
            UndoRecord {
                item_id: previous.id.clone(),
                expected_revision: new_revision,
                snapshot: previous.clone(),
                created_at: at,
            },
        );
    });
    token
}

fn take_undo(token: &str, at: i64) -> Result<UndoRecord, String> {
    UNDO_STORE.with(|store| {
        let mut map = store.borrow_mut();
        map.retain(|_, rec| at - rec.created_at <= UNDO_TTL_MS);
        map.remove(token)
            .ok_or_else(|| "Undo token expired or not found".to_owned())
    })
}

// ---------------------------------------------------------------------------
// Data Model

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Proposed,
    Scheduled,
    Checking,
    Executing,
    Due,
    Done,
    AutoResolved,
    Dismissed,
    Expired,
}

impl TodoStatus {
    pub fn is_open(&self) -> bool {
        matches!(
            self,
            Self::Proposed | Self::Scheduled | Self::Checking | Self::Executing | Self::Due
        )
    }

    pub fn is_completed(&self) -> bool {
        matches!(self, Self::Done | Self::AutoResolved)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoPerson {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoOrigin {
    #[serde(default = "default_origin_source")]
    pub source: String,
    #[serde(default)]
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

fn default_origin_source() -> String {
    "agent".to_owned()
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoRef {
    #[serde(default = "default_ref_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_snippet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
}

fn default_ref_kind() -> String {
    "code".to_owned()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoSchedule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remind_at: Option<i64>,
    #[serde(default = "default_true")]
    pub quiet_hours: bool,
    /// Single-occurrence override for an explicit calendar pick or overdue acceptance.
    #[serde(default, skip_serializing_if = "is_false")]
    pub bypass_quiet_once: bool,
    #[serde(default)]
    pub defer_count: u32,
}

impl Default for TodoSchedule {
    fn default() -> Self {
        Self {
            remind_at: None,
            quiet_hours: true,
            bypass_quiet_once: false,
            defer_count: 0,
        }
    }
}

fn default_true() -> bool {
    true
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TodoCheck {
    #[default]
    None,
    #[serde(rename_all = "camelCase")]
    Plugin {
        plugin_id: String,
        check_id: String,
        #[serde(default)]
        params: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_checked_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_outcome: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_message: Option<String>,
        #[serde(default)]
        fail_count: u32,
    },
    /// Safe local dev/demo check that never runs shell commands or network calls.
    #[serde(rename_all = "camelCase")]
    Mock {
        outcome: String,
        #[serde(default)]
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_checked_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_outcome: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_message: Option<String>,
    },
}

impl TodoCheck {
    pub fn is_checkable(&self) -> bool {
        !matches!(self, Self::None)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TodoAction {
    #[default]
    None,
    #[serde(rename_all = "camelCase")]
    PluginAction {
        plugin_id: String,
        action_id: String,
        label: String,
        #[serde(default)]
        params: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        draft_text: Option<String>,
        #[serde(default = "default_true")]
        requires_confirm: bool,
    },
    #[serde(rename_all = "camelCase")]
    StartAgent {
        label: String,
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    /// Safe local dev/demo action that never sends real messages externally.
    #[serde(rename_all = "camelCase")]
    MockMessage {
        label: String,
        #[serde(default = "default_mock_channel")]
        channel: String,
        recipient: String,
        #[serde(default)]
        draft_text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seal_label: Option<String>,
    },
}

fn default_mock_channel() -> String {
    "feishu".to_owned()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoResolution {
    pub kind: String,
    pub seal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub revision: u64,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    pub status: TodoStatus,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub who: Option<TodoPerson>,
    #[serde(default)]
    pub origin: TodoOrigin,
    #[serde(rename = "ref", default, skip_serializing_if = "Option::is_none")]
    pub ref_info: Option<TodoRef>,
    #[serde(default)]
    pub schedule: TodoSchedule,
    #[serde(default)]
    pub check: TodoCheck,
    #[serde(default)]
    pub action: TodoAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<TodoResolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

fn default_kind() -> String {
    "pr_compat".to_owned()
}

/// Whether follow-ups ("待办") are turned on in `config.json` (`/todo/enabled`).
/// Defaults to `false` so agents incur zero MCP/prompt overhead until opted in.
pub fn enabled(config: &Value) -> bool {
    config
        .pointer("/todo/enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Time & Quiet Hours (weekdays 09:30 - 20:00 local time)

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// True when `ts_ms` falls in quiet hours (weekends, before 09:30, or >= 20:00 local).
pub fn is_quiet_hours(ts_ms: i64) -> bool {
    let Some(dt) = Local.timestamp_millis_opt(ts_ms).single() else {
        return false;
    };
    if matches!(dt.weekday(), Weekday::Sat | Weekday::Sun) {
        return true;
    }
    let minutes = dt.hour() * 60 + dt.minute();
    minutes < (9 * 60 + 30) || minutes >= (20 * 60)
}

/// Shifts `ts_ms` to the nearest non-quiet slot (next weekday 09:30 local) if it
/// lands during quiet hours; returns `ts_ms` unchanged otherwise.
pub fn adjust_for_quiet_hours(ts_ms: i64) -> i64 {
    let Some(dt) = Local.timestamp_millis_opt(ts_ms).single() else {
        return ts_ms;
    };
    if !is_quiet_hours(ts_ms) {
        return ts_ms;
    }
    let mut date = dt.date_naive();
    let minutes = dt.hour() * 60 + dt.minute();
    if !matches!(date.weekday(), Weekday::Sat | Weekday::Sun) && minutes < (9 * 60 + 30) {
        // Same weekday morning at 09:30.
    } else {
        date += ChronoDuration::days(1);
        while matches!(date.weekday(), Weekday::Sat | Weekday::Sun) {
            date += ChronoDuration::days(1);
        }
    }
    let target_naive = date.and_time(NaiveTime::from_hms_opt(9, 30, 0).unwrap());
    Local
        .from_local_datetime(&target_naive)
        .earliest()
        .map(|local_dt| local_dt.timestamp_millis())
        .unwrap_or(ts_ms)
}

// ---------------------------------------------------------------------------
// Atomic Storage (`<home>/todos/<id>.json`)

pub fn dir(home: &Path) -> PathBuf {
    home.join("todos")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn new_id(existing: &[TodoItem]) -> String {
    loop {
        let raw = uuid::Uuid::new_v4().simple().to_string();
        let candidate = format!("td_{}", &raw[..10]);
        if !existing.iter().any(|item| item.id == candidate) {
            return candidate;
        }
    }
}

/// Reads a single todo JSON file up to `MAX_TODO_FILE_BYTES`, returning
/// `Ok(None)` if the file exceeds the safety cap so bloated/corrupt files
/// cannot OOM the daemon.
fn read_todo_file(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let file = fs::File::open(path)?;
    if let Ok(meta) = file.metadata()
        && meta.len() > MAX_TODO_FILE_BYTES
    {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(MAX_TODO_FILE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_TODO_FILE_BYTES {
        return Ok(None);
    }
    Ok(Some(bytes))
}

pub fn load_all(home: &Path) -> Vec<TodoItem> {
    let root = dir(home);
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if !valid_id(stem) {
            continue;
        }
        let Ok(Some(bytes)) = read_todo_file(&path) else {
            continue;
        };
        let Ok(mut item) = serde_json::from_slice::<TodoItem>(&bytes) else {
            continue;
        };
        if !valid_id(&item.id) {
            item.id = stem.to_owned();
        }
        items.push(item);
    }
    items.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    items
}

pub fn load_one(home: &Path, id: &str) -> Result<TodoItem, String> {
    if !valid_id(id) {
        return Err(format!("Invalid todo id: {id}"));
    }
    let path = dir(home).join(format!("{id}.json"));
    let bytes = match read_todo_file(&path) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            return Err(format!(
                "Todo {id} exceeds {MAX_TODO_FILE_BYTES} byte size limit"
            ));
        }
        Err(_) => return Err(format!("Todo {id} not found")),
    };
    serde_json::from_slice::<TodoItem>(&bytes).map_err(|e| format!("Corrupt todo {id}: {e}"))
}

pub fn save(home: &Path, item: &mut TodoItem) -> Result<(), String> {
    if !valid_id(&item.id) {
        return Err(format!("Invalid todo id: {}", item.id));
    }
    item.revision = item.revision.saturating_add(1);
    let root = dir(home);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec_pretty(item).map_err(|e| e.to_string())?;
    let tmp = root.join(format!(
        ".{}.{}.tmp",
        item.id,
        uuid::Uuid::new_v4().simple()
    ));
    let dest = root.join(format!("{}.json", item.id));
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

fn recover_orphaned_items(home: &Path, items: &mut [TodoItem], at: i64) -> bool {
    let mut recovered = false;
    for item in items.iter_mut() {
        let tracked = is_item_locked(&item.id);
        match item.status {
            TodoStatus::Checking => {
                if tracked && at - item.updated_at < STALE_CHECKING_MS {
                    continue;
                }
                item.status =
                    if item.due_at.is_some() || item.schedule.remind_at.is_some_and(|t| t <= at) {
                        if item.due_at.is_none() {
                            item.due_at = Some(at);
                        }
                        TodoStatus::Due
                    } else {
                        TodoStatus::Scheduled
                    };
                item.updated_at = at;
                if save(home, item).is_ok() {
                    recovered = true;
                }
            }
            TodoStatus::Executing => {
                if tracked {
                    continue;
                }
                item.status = TodoStatus::Done;
                item.completed_at = Some(at);
                item.resolution = Some(TodoResolution {
                    kind: "uncertain".to_owned(),
                    seal: "待确认".to_owned(),
                    note: Some("发送过程中服务重启，请确认对方是否已收到".to_owned()),
                    at,
                });
                item.updated_at = at;
                if save(home, item).is_ok() {
                    recovered = true;
                }
            }
            _ => {}
        }
    }
    recovered
}

/// Recovers any items left in `Checking` or `Executing` after a crash/restart:
/// - `Checking` safely returns to `Due` or `Scheduled`.
/// - `Executing` transitions to `Done` with an uncertain-delivery note rather
///   than `Due`, so an interrupted external send is never silently duplicated.
pub fn recover_orphaned_checks(home: &Path) -> bool {
    let mut items = load_all(home);
    recover_orphaned_items(home, &mut items, now_ms())
}

// ---------------------------------------------------------------------------
// Caller Identity & Token (`ARIES_TODO_TOKEN`)

pub fn ensure_token(agent: &mut Value) -> String {
    if let Some(existing) = agent["todoToken"].as_str().filter(|s| !s.is_empty()) {
        return existing.to_owned();
    }
    let token = crate::state::id();
    agent["todoToken"] = json!(token);
    token
}

struct Caller {
    agent_id: String,
    workspace_id: Option<String>,
    cwd: Option<String>,
    title: String,
    provider: String,
    project: Project,
    automation_id: Option<String>,
    role: Role,
}

pub fn is_valid_agent_token(shared: &Shared, token: &str) -> bool {
    if token.trim().is_empty() {
        return false;
    }
    shared
        .borrow()
        .state
        .agents
        .values()
        .any(|a| a["archivedAt"].is_null() && a["todoToken"].as_str() == Some(token))
}

fn caller(shared: &Shared, token: &str) -> Result<Caller, String> {
    if token.trim().is_empty() {
        return Err("Follow-ups agent tools require an active Aries conversation token".into());
    }
    let host = shared.borrow();
    let (id, agent) = host
        .state
        .agents
        .iter()
        .find(|(_, a)| a["archivedAt"].is_null() && a["todoToken"].as_str() == Some(token))
        .ok_or("Unknown or archived conversation")?;
    let cwd = agent["cwd"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let project = match cwd.as_deref() {
        Some(dir) => project_of(Path::new(dir)),
        None => Project::default(),
    };
    let workspace_id = agent["workspaceId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let automation_id = agent["labels"]["aries.schedule"]
        .as_str()
        .or_else(|| agent["scheduleId"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Ok(Caller {
        agent_id: id.clone(),
        workspace_id,
        cwd,
        title: agent["title"].as_str().unwrap_or_default().to_owned(),
        provider: agent["provider"].as_str().unwrap_or_default().to_owned(),
        project,
        automation_id,
        role: role_of(agent),
    })
}

// ---------------------------------------------------------------------------
// Check & Preview Execution

#[derive(Clone, Debug)]
struct CheckOutcome {
    outcome: String, // resolved | waiting | still_open | unknown
    message: String,
}

async fn run_check_for(home: &Path, item: &TodoItem) -> CheckOutcome {
    match &item.check {
        TodoCheck::None => CheckOutcome {
            outcome: "still_open".to_owned(),
            message: "No automatic check configured".to_owned(),
        },
        TodoCheck::Mock {
            outcome, message, ..
        } => {
            tokio::time::sleep(std::time::Duration::from_millis(220)).await;
            CheckOutcome {
                outcome: outcome.clone(),
                message: message.clone(),
            }
        }
        TodoCheck::Plugin {
            plugin_id,
            check_id,
            params,
            ..
        } => {
            let payload = json!({
                "todoId": item.id,
                "params": params,
                "ref": item.ref_info,
            });
            match crate::plugin::run_todo_check(home, plugin_id, check_id, &payload).await {
                Ok(val) => {
                    let outcome = match val["outcome"].as_str().unwrap_or("unknown") {
                        "resolved" => "resolved",
                        "waiting" => "waiting",
                        "still_open" => "still_open",
                        _ => "unknown",
                    };
                    let message = val["message"]
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(300)
                        .collect();
                    CheckOutcome {
                        outcome: outcome.to_owned(),
                        message,
                    }
                }
                Err(err) => CheckOutcome {
                    outcome: "unknown".to_owned(),
                    message: err.chars().take(300).collect(),
                },
            }
        }
    }
}

async fn prepare_preview_for(
    home: &Path,
    item: &TodoItem,
    draft_override: Option<&str>,
) -> Result<ActionPreview, String> {
    match &item.action {
        TodoAction::PluginAction {
            plugin_id,
            action_id,
            params,
            draft_text,
            ..
        } => {
            let effective_draft = draft_override
                .map(str::to_owned)
                .or_else(|| draft_text.clone())
                .unwrap_or_default();
            let payload = json!({
                "todoId": item.id,
                "params": params,
                "draftText": effective_draft,
                "ref": item.ref_info,
                "who": item.who,
            });
            let out = crate::plugin::run_todo_action_preview(home, plugin_id, action_id, &payload)
                .await?;
            let channel = out["channel"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(plugin_id)
                .to_owned();
            let destination = out["destination"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Plugin preview did not return a verified destination".to_owned())?
                .to_owned();
            let text = out["text"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Plugin preview did not return outgoing message text".to_owned())?
                .to_owned();
            Ok(ActionPreview {
                channel,
                destination,
                target_kind: out["targetKind"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                target_value: out["targetValue"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                text,
            })
        }
        TodoAction::MockMessage {
            channel,
            recipient,
            draft_text,
            ..
        } => {
            let dest = recipient.trim();
            if dest.is_empty() {
                return Err("Missing mock recipient".to_owned());
            }
            let text = draft_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| draft_text.trim());
            let ch = if channel == "feishu" {
                "飞书".to_owned()
            } else {
                channel.clone()
            };
            Ok(ActionPreview {
                channel: ch,
                destination: dest.to_owned(),
                target_kind: None,
                target_value: None,
                text: if text.is_empty() {
                    item.title.clone()
                } else {
                    text.to_owned()
                },
            })
        }
        TodoAction::StartAgent { prompt, .. } => {
            let text = draft_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| prompt.trim());
            Ok(ActionPreview {
                channel: "新对话".to_owned(),
                destination: item
                    .project
                    .clone()
                    .unwrap_or_else(|| "当前工作区".to_owned()),
                target_kind: None,
                target_value: None,
                text: if text.is_empty() {
                    item.title.clone()
                } else {
                    text.to_owned()
                },
            })
        }
        TodoAction::None => Ok(ActionPreview {
            channel: "待办".to_owned(),
            destination: "标为已完成".to_owned(),
            target_kind: None,
            target_value: None,
            text: item.title.clone(),
        }),
    }
}

fn apply_check_outcome(item: &mut TodoItem, result: &CheckOutcome, from_scheduler: bool, at: i64) {
    item.schedule.bypass_quiet_once = false;
    match &mut item.check {
        TodoCheck::Plugin {
            last_checked_at,
            last_outcome,
            last_message,
            fail_count,
            ..
        } => {
            *last_checked_at = Some(at);
            *last_outcome = Some(result.outcome.clone());
            *last_message = Some(result.message.clone());
            if result.outcome == "unknown" {
                *fail_count = fail_count.saturating_add(1);
            } else {
                *fail_count = 0;
            }
        }
        TodoCheck::Mock {
            last_checked_at,
            last_outcome,
            last_message,
            ..
        } => {
            *last_checked_at = Some(at);
            *last_outcome = Some(result.outcome.clone());
            *last_message = Some(result.message.clone());
        }
        TodoCheck::None => {}
    }

    match result.outcome.as_str() {
        "resolved" => {
            item.status = TodoStatus::AutoResolved;
            item.completed_at = Some(at);
            item.resolution = Some(TodoResolution {
                kind: "auto_resolved".to_owned(),
                seal: "已自清".to_owned(),
                note: (!result.message.is_empty()).then(|| result.message.clone()),
                at,
            });
        }
        "waiting" => {
            let next = at + WAITING_DEFER_MS;
            item.schedule.remind_at = Some(if item.schedule.quiet_hours {
                adjust_for_quiet_hours(next)
            } else {
                next
            });
            item.status = TodoStatus::Scheduled;
        }
        "still_open" => {
            item.status = TodoStatus::Due;
            if item.due_at.is_none() {
                item.due_at = Some(at);
            }
        }
        _ => {
            let fails = match &item.check {
                TodoCheck::Plugin { fail_count, .. } => *fail_count,
                _ => MAX_CHECK_FAILS_BEFORE_DUE,
            };
            if !from_scheduler || fails >= MAX_CHECK_FAILS_BEFORE_DUE {
                item.status = TodoStatus::Due;
                if item.due_at.is_none() {
                    item.due_at = Some(at);
                }
            } else {
                item.schedule.remind_at = Some(at + 6 * 60 * 60 * 1000);
                item.status = TodoStatus::Scheduled;
            }
        }
    }
    item.updated_at = at;
}

// ---------------------------------------------------------------------------
// Background Scheduler Tick

/// Called periodically from the daemon event loop (every 60s).
/// Recovers orphaned checks/executions, prunes very old terminal items,
/// expires stale proposals, and wakes scheduled items from a single disk scan.
pub fn tick(shared: &Shared) {
    let home = shared.borrow().home.clone();
    let config = crate::config::read(&home).unwrap_or_default();
    if !enabled(&config) {
        return;
    }

    let at = now_ms();
    let mut items = load_all(&home);
    let mut mutated = recover_orphaned_items(&home, &mut items, at);
    let mut to_check: Vec<(TodoItem, ItemLock)> = Vec::new();
    let root = dir(&home);

    for mut item in items {
        // 0. Prune very old terminal Expired/Dismissed items (> 90 days) to bound disk growth.
        if matches!(item.status, TodoStatus::Expired | TodoStatus::Dismissed)
            && at.saturating_sub(item.updated_at) >= TERMINAL_PRUNE_AGE_MS
            && !is_item_locked(&item.id)
        {
            if fs::remove_file(root.join(format!("{}.json", item.id))).is_ok() {
                mutated = true;
            }
            continue;
        }

        // 1. Auto-expire old untouched proposals (> 14 days).
        if item.status == TodoStatus::Proposed && item.expires_at.is_some_and(|exp| exp <= at) {
            item.status = TodoStatus::Expired;
            item.updated_at = at;
            if save(&home, &mut item).is_ok() {
                mutated = true;
            }
            continue;
        }

        // 2. Wake scheduled items when remindAt <= now.
        if item.status == TodoStatus::Scheduled && item.schedule.remind_at.is_some_and(|t| t <= at)
        {
            let honor_quiet = item.schedule.quiet_hours && !item.schedule.bypass_quiet_once;
            if honor_quiet && is_quiet_hours(at) {
                continue;
            }
            if !item.check.is_checkable() {
                item.schedule.bypass_quiet_once = false;
                item.status = TodoStatus::Due;
                item.due_at = Some(at);
                item.updated_at = at;
                if save(&home, &mut item).is_ok() {
                    mutated = true;
                }
            } else if let Some(lock) = ItemLock::acquire(&item.id) {
                item.status = TodoStatus::Checking;
                item.updated_at = at;
                if save(&home, &mut item).is_ok() {
                    mutated = true;
                    to_check.push((item, lock));
                }
            }
        }
    }

    if mutated {
        shared.borrow().publish("todo_update", json!({}));
    }

    if !to_check.is_empty() {
        let shared = shared.clone();
        let home = home.clone();
        tokio::task::spawn_local(async move {
            let saved_any = stream::iter(to_check)
                .map(|(item, lock)| {
                    let home = home.clone();
                    async move {
                        let _lock = lock;
                        let expected_rev = item.revision;
                        let outcome = run_check_for(&home, &item).await;
                        let config = crate::config::read(&home).unwrap_or_default();
                        if !enabled(&config) {
                            return false;
                        }
                        let done_at = now_ms();
                        if let Ok(mut fresh) = load_one(&home, &item.id)
                            && fresh.status == TodoStatus::Checking
                            && fresh.revision == expected_rev
                        {
                            apply_check_outcome(&mut fresh, &outcome, true, done_at);
                            if let Err(err) = save(&home, &mut fresh) {
                                eprintln!("todo check save failed for {}: {err}", fresh.id);
                                return false;
                            }
                            return true;
                        }
                        false
                    }
                })
                .buffer_unordered(BATCH_CONCURRENCY)
                .fold(false, |any, saved| async move { any || saved })
                .await;
            if saved_any {
                shared.borrow().publish("todo_update", json!({}));
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Propose / List / Counts Helpers

fn counts_of(items: &[TodoItem]) -> Value {
    let mut proposed = 0usize;
    let mut due = 0usize;
    let mut later = 0usize;
    let mut done = 0usize;
    let mut auto_resolved = 0usize;
    for item in items {
        match item.status {
            TodoStatus::Proposed => proposed += 1,
            TodoStatus::Due | TodoStatus::Checking | TodoStatus::Executing => due += 1,
            TodoStatus::Scheduled => later += 1,
            TodoStatus::Done => done += 1,
            TodoStatus::AutoResolved => {
                done += 1;
                auto_resolved += 1;
            }
            TodoStatus::Dismissed | TodoStatus::Expired => {}
        }
    }
    json!({
        "now": proposed + due,
        "proposed": proposed,
        "due": due,
        "later": later,
        "done": done,
        "autoResolved": auto_resolved,
    })
}

fn reply(request: &Value, mut payload: Value) -> Value {
    payload["requestId"] = request["requestId"].clone();
    let kind = request["type"].as_str().unwrap_or_default();
    envelope(&format!("{kind}/response"), payload)
}

fn trim_clip(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

fn ensure_mutable_item(home: &Path, id: &str) -> Result<TodoItem, String> {
    if is_item_locked(id) {
        return Err("This follow-up is currently being verified or sent".into());
    }
    let item = load_one(home, id)?;
    if item.status == TodoStatus::Executing {
        return Err("This follow-up is currently executing an action".into());
    }
    Ok(item)
}

fn propose_item(
    home: &Path,
    who: &Caller,
    request: &Value,
) -> Result<(TodoItem, &'static str), String> {
    if who.role == Role::ReadOnly {
        return Err("This read-only conversation cannot propose follow-ups.".into());
    }
    let title = trim_clip(request["title"].as_str().unwrap_or_default(), MAX_TITLE);
    if title.is_empty() {
        return Err("A follow-up todo needs a non-empty title".into());
    }
    let summary = trim_clip(request["summary"].as_str().unwrap_or_default(), MAX_SUMMARY);
    let dedupe_key = request["dedupeKey"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(200).collect::<String>());

    // Project is derived exclusively from verified service caller state.
    let project = (!who.project.key.is_empty()).then(|| who.project.key.clone());

    let existing = load_all(home);
    if let Some(ref key) = dedupe_key
        && let Some(found) = existing.iter().find(|item| {
            item.project == project && item.dedupe_key.as_deref() == Some(key.as_str())
        })
    {
        if found.status == TodoStatus::Dismissed {
            return Ok((found.clone(), "suppressed"));
        }
        if found.status.is_open() {
            return Ok((found.clone(), "duplicate"));
        }
    }

    // Per-conversation / per-run noise cap (5 proposals per hour).
    let at = now_ms();
    let hour_ago = at - 3_600_000;
    let recent = existing
        .iter()
        .filter(|item| {
            item.origin.conversation_id.as_deref() == Some(who.agent_id.as_str())
                && item.created_at > hour_ago
        })
        .count();
    if recent >= PROPOSALS_PER_HOUR {
        return Err(format!(
            "Proposal cap reached ({PROPOSALS_PER_HOUR}/hour for this conversation); only propose truly deferred loops."
        ));
    }

    let kind = request["kind"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("pr_compat")
        .to_owned();

    let remind_at = if let Some(ts) = request["remindAt"].as_i64() {
        Some(adjust_for_quiet_hours(ts))
    } else {
        let days = request["remindInDays"]
            .as_i64()
            .unwrap_or(DEFAULT_REMIND_DAYS)
            .clamp(1, 3650);
        let raw = at + days * 24 * 60 * 60 * 1000;
        Some(adjust_for_quiet_hours(raw))
    };

    let person = if let Some(obj) = request["who"].as_object() {
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        if name.is_empty() {
            None
        } else {
            Some(TodoPerson {
                name: name.chars().take(64).collect(),
                avatar: obj
                    .get("avatar")
                    .and_then(Value::as_str)
                    .map(|s| s.chars().take(4).collect()),
                handle: obj
                    .get("handle")
                    .and_then(Value::as_str)
                    .map(|s| s.chars().take(64).collect()),
            })
        }
    } else if let Some(name) = request["who"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(TodoPerson {
            name: name.chars().take(64).collect(),
            avatar: name.chars().next().map(|c| c.to_string()),
            handle: None,
        })
    } else {
        None
    };

    let origin_label = request["originLabel"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(80).collect::<String>())
        .or_else(|| (!who.title.is_empty()).then(|| who.title.chars().take(80).collect()))
        .unwrap_or_else(|| "来自对话".to_owned());

    let origin = TodoOrigin {
        source: if who.automation_id.is_some() {
            "automation"
        } else {
            "agent"
        }
        .to_owned(),
        label: origin_label,
        conversation_id: Some(who.agent_id.clone()),
        workspace_id: who.workspace_id.clone(),
        automation_id: who.automation_id.clone(),
        provider: (!who.provider.is_empty()).then(|| who.provider.clone()),
    };

    let ref_info: Option<TodoRef> = if request["ref"].is_object() {
        serde_json::from_value(request["ref"].clone()).ok()
    } else {
        None
    };

    let check: TodoCheck = if request["check"].is_object() {
        match serde_json::from_value::<TodoCheck>(request["check"].clone()) {
            Ok(c @ (TodoCheck::None | TodoCheck::Plugin { .. })) => c,
            _ => TodoCheck::None,
        }
    } else {
        TodoCheck::None
    };

    let action: TodoAction = if request["action"].is_object() {
        match serde_json::from_value::<TodoAction>(request["action"].clone()) {
            Ok(TodoAction::PluginAction {
                plugin_id,
                action_id,
                label,
                params,
                draft_text,
                ..
            }) => TodoAction::PluginAction {
                plugin_id,
                action_id,
                label: trim_clip(&label, 48),
                params,
                draft_text: draft_text.map(|d| trim_clip(&d, MAX_DRAFT)),
                requires_confirm: true,
            },
            Ok(TodoAction::StartAgent { label, prompt, .. }) => TodoAction::StartAgent {
                label: trim_clip(&label, 48),
                prompt: trim_clip(&prompt, MAX_DRAFT),
                // Derive cwd strictly from verified service state so handoff targets the right project.
                cwd: who.cwd.clone(),
            },
            _ => TodoAction::None,
        }
    } else {
        TodoAction::None
    };

    let mut item = TodoItem {
        schema_version: SCHEMA_VERSION,
        revision: 0,
        id: new_id(&existing),
        title,
        summary,
        status: TodoStatus::Proposed,
        kind,
        project,
        who: person,
        origin,
        ref_info,
        schedule: TodoSchedule {
            remind_at,
            quiet_hours: true,
            bypass_quiet_once: false,
            defer_count: 0,
        },
        check,
        action,
        resolution: None,
        dedupe_key,
        created_at: at,
        updated_at: at,
        due_at: None,
        completed_at: None,
        expires_at: Some(at + PROPOSAL_TTL_MS),
    };
    save(home, &mut item)?;
    Ok((item, "created"))
}

// ---------------------------------------------------------------------------
// RPC Handler (`todo/*`)

pub async fn handle(
    shared: &Shared,
    request: &Value,
    session: &TodoSession,
) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    let is_agent_rpc = kind.starts_with("todo/agent/");
    if session.agent_token.is_some() && !is_agent_rpc {
        return Err("Todo agent connections may only invoke todo/agent/* RPCs".into());
    }
    if !is_agent_rpc && request.get("token").is_some_and(|v| !v.is_null()) {
        return Err("Agent tokens cannot be used with interactive todo RPCs".into());
    }

    let home = shared.borrow().home.clone();
    let config = crate::config::read(&home).unwrap_or_default();
    let is_on = enabled(&config);

    if kind == "todo/list" {
        let items = if is_on { load_all(&home) } else { Vec::new() };
        let counts = counts_of(&items);
        return Ok(reply(
            request,
            json!({ "enabled": is_on, "items": items, "counts": counts }),
        ));
    }

    if !is_on {
        if kind == "todo/agent/list" {
            let token = session
                .agent_token
                .as_deref()
                .ok_or("todo/agent/* requires a todoAgent authenticated connection")?;
            let _ = caller(shared, token)?;
            return Ok(reply(
                request,
                json!({
                    "items": [],
                    "text": "Follow-ups are turned off (Settings › Chat › Todos)."
                }),
            ));
        }
        return Err("Follow-ups are turned off (Settings › Chat › Todos).".into());
    }

    let notify = || shared.borrow().publish("todo_update", json!({}));

    match kind {
        "todo/accept" => {
            let id = request["id"].as_str().unwrap_or_default();
            let mut item = ensure_mutable_item(&home, id)?;
            let prev = item.clone();
            let at = now_ms();
            let pull_now = request["now"].as_bool().unwrap_or(false);
            if pull_now {
                item.status = TodoStatus::Due;
                item.due_at = Some(at);
                item.schedule.remind_at = Some(at);
                item.schedule.bypass_quiet_once = false;
            } else {
                let target = request["remindAt"]
                    .as_i64()
                    .or(item.schedule.remind_at)
                    .unwrap_or_else(|| {
                        adjust_for_quiet_hours(at + DEFAULT_REMIND_DAYS * 24 * 60 * 60 * 1000)
                    });
                item.schedule.remind_at = Some(target);
                if target <= at {
                    if item.check.is_checkable() {
                        // Next scheduler tick runs verification without mutating revision synchronously here.
                        item.status = TodoStatus::Scheduled;
                        item.schedule.bypass_quiet_once = true;
                    } else {
                        item.due_at = Some(at);
                        item.status = TodoStatus::Due;
                        item.schedule.bypass_quiet_once = false;
                    }
                } else {
                    item.status = TodoStatus::Scheduled;
                    item.schedule.bypass_quiet_once = false;
                }
            }
            item.expires_at = None;
            item.updated_at = at;
            save(&home, &mut item)?;
            let undo_token = record_undo(&prev, item.revision, at);
            notify();
            Ok(reply(
                request,
                json!({ "item": item, "undoToken": undo_token }),
            ))
        }

        "todo/pull_now" => {
            let id = request["id"].as_str().unwrap_or_default();
            let mut item = ensure_mutable_item(&home, id)?;
            let prev = item.clone();
            let at = now_ms();
            item.status = TodoStatus::Due;
            item.due_at = Some(at);
            item.schedule.remind_at = Some(at);
            item.schedule.bypass_quiet_once = false;
            item.expires_at = None;
            item.updated_at = at;
            save(&home, &mut item)?;
            let undo_token = record_undo(&prev, item.revision, at);
            notify();
            Ok(reply(
                request,
                json!({ "item": item, "undoToken": undo_token }),
            ))
        }

        "todo/snooze" => {
            let id = request["id"].as_str().unwrap_or_default();
            let mut item = ensure_mutable_item(&home, id)?;
            let prev = item.clone();
            let at = now_ms();
            let exact = request["exact"].as_bool().unwrap_or(false);
            let target = if let Some(ts) = request["remindAt"].as_i64() {
                if exact {
                    // Scope bypass strictly to this single calendar-picked occurrence.
                    item.schedule.bypass_quiet_once = true;
                    ts
                } else {
                    item.schedule.bypass_quiet_once = false;
                    if item.schedule.quiet_hours {
                        adjust_for_quiet_hours(ts)
                    } else {
                        ts
                    }
                }
            } else {
                item.schedule.bypass_quiet_once = false;
                let days = request["days"].as_i64().unwrap_or(3).clamp(1, 3650);
                let raw = at + days * 24 * 60 * 60 * 1000;
                if item.schedule.quiet_hours {
                    adjust_for_quiet_hours(raw)
                } else {
                    raw
                }
            };
            item.status = TodoStatus::Scheduled;
            item.schedule.remind_at = Some(target);
            item.schedule.defer_count = item.schedule.defer_count.saturating_add(1);
            item.expires_at = None;
            item.updated_at = at;
            save(&home, &mut item)?;
            let undo_token = record_undo(&prev, item.revision, at);
            notify();
            Ok(reply(
                request,
                json!({ "item": item, "undoToken": undo_token }),
            ))
        }

        "todo/update_draft" => {
            let id = request["id"].as_str().unwrap_or_default();
            let draft = trim_clip(request["draftText"].as_str().unwrap_or_default(), MAX_DRAFT);
            let mut item = ensure_mutable_item(&home, id)?;
            match &mut item.action {
                TodoAction::PluginAction { draft_text, .. } => *draft_text = Some(draft),
                TodoAction::MockMessage { draft_text, .. } => *draft_text = draft,
                TodoAction::StartAgent { prompt, .. } => *prompt = draft,
                TodoAction::None => {}
            }
            item.updated_at = now_ms();
            save(&home, &mut item)?;
            notify();
            Ok(reply(request, json!({ "item": item })))
        }

        "todo/complete" => {
            let id = request["id"].as_str().unwrap_or_default();
            let mut item = ensure_mutable_item(&home, id)?;
            let prev = item.clone();
            let at = now_ms();
            let seal = request["seal"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("已完成")
                .to_owned();
            let note = request["note"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            item.status = TodoStatus::Done;
            item.completed_at = Some(at);
            item.resolution = Some(TodoResolution {
                kind: "completed".to_owned(),
                seal,
                note,
                at,
            });
            item.updated_at = at;
            save(&home, &mut item)?;
            let undo_token = record_undo(&prev, item.revision, at);
            notify();
            Ok(reply(
                request,
                json!({ "item": item, "undoToken": undo_token }),
            ))
        }

        "todo/dismiss" => {
            let id = request["id"].as_str().unwrap_or_default();
            let mut item = ensure_mutable_item(&home, id)?;
            let prev = item.clone();
            let at = now_ms();
            item.status = TodoStatus::Dismissed;
            item.completed_at = Some(at);
            item.resolution = Some(TodoResolution {
                kind: "dismissed".to_owned(),
                seal: "已忽略".to_owned(),
                note: None,
                at,
            });
            item.updated_at = at;
            save(&home, &mut item)?;
            let undo_token = record_undo(&prev, item.revision, at);
            notify();
            Ok(reply(
                request,
                json!({ "item": item, "undoToken": undo_token }),
            ))
        }

        "todo/reopen" => {
            let id = request["id"].as_str().unwrap_or_default();
            let mut item = ensure_mutable_item(&home, id)?;
            let prev = item.clone();
            let at = now_ms();
            item.status = TodoStatus::Due;
            item.due_at = Some(at);
            item.completed_at = None;
            item.resolution = None;
            item.updated_at = at;
            save(&home, &mut item)?;
            let undo_token = record_undo(&prev, item.revision, at);
            notify();
            Ok(reply(
                request,
                json!({ "item": item, "undoToken": undo_token }),
            ))
        }

        "todo/undo" => {
            let token = request["undoToken"].as_str().unwrap_or_default();
            let at = now_ms();
            let record = take_undo(token, at)?;
            let current = ensure_mutable_item(&home, &record.item_id)?;
            if current.revision != record.expected_revision {
                return Err("Cannot undo: this item was modified since that action".into());
            }
            let mut restored = record.snapshot;
            restored.revision = current.revision;
            restored.updated_at = at;
            save(&home, &mut restored)?;
            notify();
            Ok(reply(request, json!({ "item": restored })))
        }

        "todo/check" => {
            let id = request["id"].as_str().unwrap_or_default();
            let Some(_lock) = ItemLock::acquire(id) else {
                return Err("Another operation is already running for this follow-up".into());
            };
            let item = load_one(&home, id)?;
            if item.status == TodoStatus::Executing {
                return Err("Cannot check while an action is executing".into());
            }
            let expected_rev = item.revision;
            let expected_status = item.status.clone();
            let outcome = run_check_for(&home, &item).await;

            let fresh_config = crate::config::read(&home).unwrap_or_default();
            if !enabled(&fresh_config) {
                return Err("Follow-ups were turned off while checking".into());
            }
            let mut fresh = load_one(&home, id)?;
            if fresh.revision != expected_rev || fresh.status != expected_status {
                return Ok(reply(
                    request,
                    json!({
                        "outcome": "stale",
                        "message": "Item changed while checking",
                        "item": fresh,
                    }),
                ));
            }
            let prev = fresh.clone();
            let at = now_ms();
            apply_check_outcome(&mut fresh, &outcome, false, at);
            save(&home, &mut fresh)?;
            let undo_token = (fresh.status == TodoStatus::AutoResolved)
                .then(|| record_undo(&prev, fresh.revision, at));
            notify();
            Ok(reply(
                request,
                json!({
                    "outcome": outcome.outcome,
                    "message": outcome.message,
                    "item": fresh,
                    "undoToken": undo_token,
                }),
            ))
        }

        "todo/check_batch" => {
            let ids: Option<HashSet<String>> = request["ids"].as_array().map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            });
            let initial_items = load_all(&home);
            let candidate_ids: Vec<String> = initial_items
                .iter()
                .filter(|item| {
                    item.status == TodoStatus::Due
                        && item.check.is_checkable()
                        && ids.as_ref().is_none_or(|set| set.contains(&item.id))
                })
                .map(|item| item.id.clone())
                .collect();

            if candidate_ids.is_empty() {
                return Ok(reply(
                    request,
                    json!({
                        "results": [],
                        "autoResolvedCount": 0,
                        "stillOpenCount": 0,
                        "waitingCount": 0,
                        "failedCount": 0,
                        "items": initial_items,
                    }),
                ));
            }

            // Run up to BATCH_CONCURRENCY checks concurrently while rechecking
            // feature enablement and item revision right before each commit.
            let batch_outcomes: Vec<Option<(String, String, String, TodoStatus)>> =
                stream::iter(candidate_ids)
                    .map(|id| {
                        let home = home.clone();
                        async move {
                            let cfg_before = crate::config::read(&home).unwrap_or_default();
                            if !enabled(&cfg_before) {
                                return None;
                            }
                            let _lock = ItemLock::acquire(&id)?;
                            let item = load_one(&home, &id).ok()?;
                            if item.status != TodoStatus::Due || !item.check.is_checkable() {
                                return None;
                            }
                            let expected_rev = item.revision;
                            let outcome = run_check_for(&home, &item).await;

                            // Recheck enablement AFTER await so disabling mid-batch stops commits.
                            let cfg_after = crate::config::read(&home).unwrap_or_default();
                            if !enabled(&cfg_after) {
                                return None;
                            }
                            let mut fresh = load_one(&home, &id).ok()?;
                            if fresh.revision != expected_rev || fresh.status != TodoStatus::Due {
                                return None;
                            }
                            let at = now_ms();
                            apply_check_outcome(&mut fresh, &outcome, false, at);
                            if save(&home, &mut fresh).is_err() {
                                return Some((
                                    fresh.id,
                                    "unknown".to_owned(),
                                    "保存核实结果失败".to_owned(),
                                    fresh.status,
                                ));
                            }
                            Some((fresh.id, outcome.outcome, outcome.message, fresh.status))
                        }
                    })
                    .buffer_unordered(BATCH_CONCURRENCY)
                    .collect()
                    .await;

            let mut results = Vec::new();
            let mut auto_resolved_count = 0usize;
            let mut still_open_count = 0usize;
            let mut waiting_count = 0usize;
            let mut failed_count = 0usize;

            for entry in batch_outcomes.into_iter().flatten() {
                let (id, outcome, message, status) = entry;
                match outcome.as_str() {
                    "resolved" => auto_resolved_count += 1,
                    "still_open" => still_open_count += 1,
                    "waiting" => waiting_count += 1,
                    _ => failed_count += 1,
                }
                results.push(json!({
                    "id": id,
                    "outcome": outcome,
                    "message": message,
                    "status": status,
                }));
            }
            let still_on = enabled(&crate::config::read(&home).unwrap_or_default());
            if !results.is_empty() {
                notify();
            }
            let items = if !still_on {
                Vec::new()
            } else if results.is_empty() {
                initial_items
            } else {
                load_all(&home)
            };
            Ok(reply(
                request,
                json!({
                    "results": results,
                    "autoResolvedCount": auto_resolved_count,
                    "stillOpenCount": still_open_count,
                    "waitingCount": waiting_count,
                    "failedCount": failed_count,
                    "items": items,
                }),
            ))
        }

        // Phase 1 of external action confirmation: resolve exact destination &
        // canonical outgoing text via declared read-only `previewCommand` and
        // mint a single-use `confirmToken` bound to this interactive UI session.
        "todo/action/prepare" => {
            if !session.interactive || session.session_id.is_empty() {
                return Err(
                    "Preparing follow-up action confirmations requires an interactive desktop UI session"
                        .into(),
                );
            }
            let id = request["id"].as_str().unwrap_or_default();
            let item = ensure_mutable_item(&home, id)?;
            if item.status != TodoStatus::Due {
                return Err(format!(
                    "Follow-up must be Due to confirm an action (is {:?})",
                    item.status
                ));
            }
            let draft_override = request["draftText"]
                .as_str()
                .map(|s| trim_clip(s, MAX_DRAFT));
            let preview = prepare_preview_for(&home, &item, draft_override.as_deref()).await?;

            // Re-read to verify the item did not change while preparing preview.
            let fresh_config = crate::config::read(&home).unwrap_or_default();
            if !enabled(&fresh_config) {
                return Err("Follow-ups were turned off while preparing confirmation".into());
            }
            let fresh = ensure_mutable_item(&home, id)?;
            if fresh.revision != item.revision || fresh.status != TodoStatus::Due {
                return Err("Follow-up changed while preparing preview; please try again".into());
            }
            let at = now_ms();
            let confirm_token = record_confirm(
                &session.session_id,
                &fresh,
                preview.clone(),
                draft_override,
                at,
            );
            Ok(reply(
                request,
                json!({
                    "confirmToken": confirm_token,
                    "expectedRevision": fresh.revision,
                    "preview": preview,
                }),
            ))
        }

        // Phase 2: consume the single-use `confirmToken` bound to this session,
        // exact item revision, and verified outgoing payload.
        "todo/action/run" => {
            if !session.interactive || session.session_id.is_empty() {
                return Err(
                    "Executing follow-up actions requires an interactive desktop UI session".into(),
                );
            }
            if request.get("draftText").is_some_and(|v| !v.is_null()) {
                return Err(
                    "Draft text must be bound during todo/action/prepare, not overridden on run"
                        .into(),
                );
            }
            let id = request["id"].as_str().unwrap_or_default();
            let confirm_token = request["confirmToken"].as_str().unwrap_or_default();
            let expected_rev = request["expectedRevision"]
                .as_u64()
                .ok_or("Missing expectedRevision for action confirmation")?;

            let Some(_lock) = ItemLock::acquire(id) else {
                return Err("Another operation is already in progress for this follow-up".into());
            };
            let at = now_ms();
            let record = take_confirm(&session.session_id, confirm_token, at)?;
            if record.item_id != id || record.expected_revision != expected_rev {
                return Err("Confirmation token does not match this follow-up revision".into());
            }

            let mut item = load_one(&home, id)?;
            if item.status != TodoStatus::Due || item.revision != expected_rev {
                return Err("Follow-up changed before confirmation; please confirm again".into());
            }
            let expected_digest = payload_digest(&item.id, item.revision, &record.preview);
            if expected_digest != record.payload_sha256 {
                return Err("Confirmed payload integrity mismatch".into());
            }

            if let Some(ref d) = record.draft_override {
                match &mut item.action {
                    TodoAction::PluginAction { draft_text, .. } => *draft_text = Some(d.clone()),
                    TodoAction::MockMessage { draft_text, .. } => *draft_text = d.clone(),
                    TodoAction::StartAgent { prompt, .. } => *prompt = d.clone(),
                    TodoAction::None => {}
                }
            }

            match item.action.clone() {
                TodoAction::PluginAction {
                    plugin_id,
                    action_id,
                    params,
                    ..
                } => {
                    // Durably record `Executing` BEFORE external dispatch so crashes
                    // or concurrent calls can never send a duplicate message.
                    item.status = TodoStatus::Executing;
                    item.updated_at = at;
                    save(&home, &mut item)?;
                    let exec_rev = item.revision;
                    notify();

                    let idempotency_key = delivery_idempotency_key(&item.id, &record.preview);
                    let payload = json!({
                        "idempotencyKey": idempotency_key,
                        "todoId": item.id,
                        "params": params,
                        "draftText": record.preview.text,
                        "confirmedPreview": record.preview,
                        "ref": item.ref_info,
                        "who": item.who,
                    });
                    match crate::plugin::run_todo_action(&home, &plugin_id, &action_id, &payload)
                        .await
                    {
                        Ok(out) => {
                            let note = out["message"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned);
                            let mut fresh = load_one(&home, id).unwrap_or(item);
                            if fresh.revision == exec_rev && fresh.status == TodoStatus::Executing {
                                fresh.status = TodoStatus::Done;
                                fresh.completed_at = Some(now_ms());
                                fresh.resolution = Some(TodoResolution {
                                    kind: "reminded".to_owned(),
                                    seal: "已提醒".to_owned(),
                                    note,
                                    at: now_ms(),
                                });
                                fresh.updated_at = now_ms();
                                save(&home, &mut fresh)?;
                                notify();
                            }
                            Ok(reply(
                                request,
                                json!({ "ok": true, "item": fresh, "output": out }),
                            ))
                        }
                        Err(crate::plugin::TodoActionError::Definite(err)) => {
                            // Confirmed rejection before delivery: safe to return item to `Due`.
                            if let Ok(mut fresh) = load_one(&home, id)
                                && fresh.revision == exec_rev
                                && fresh.status == TodoStatus::Executing
                            {
                                fresh.status = TodoStatus::Due;
                                fresh.updated_at = now_ms();
                                let _ = save(&home, &mut fresh);
                                notify();
                            }
                            Err(err)
                        }
                        Err(crate::plugin::TodoActionError::Uncertain(err)) => {
                            // Ambiguous delivery (e.g. timeout): NEVER silently return to `Due`
                            // where a blind retry could duplicate the external message. Persist
                            // `Done` with an explicit `待确认` seal for human reconciliation.
                            let mut fresh = load_one(&home, id).unwrap_or(item);
                            if fresh.revision == exec_rev && fresh.status == TodoStatus::Executing {
                                let settled = now_ms();
                                fresh.status = TodoStatus::Done;
                                fresh.completed_at = Some(settled);
                                fresh.resolution = Some(TodoResolution {
                                    kind: "uncertain".to_owned(),
                                    seal: "待确认".to_owned(),
                                    note: Some(format!(
                                        "发送结果未确认（{err}），请确认对方是否已收到后再决定是否重发"
                                    )),
                                    at: settled,
                                });
                                fresh.updated_at = settled;
                                let _ = save(&home, &mut fresh);
                                notify();
                            }
                            Ok(reply(
                                request,
                                json!({
                                    "ok": false,
                                    "uncertain": true,
                                    "error": err,
                                    "item": fresh,
                                }),
                            ))
                        }
                    }
                }
                TodoAction::MockMessage { seal_label, .. } => {
                    let seal = seal_label.unwrap_or_else(|| "已提醒".to_owned());
                    item.status = TodoStatus::Done;
                    item.completed_at = Some(at);
                    item.resolution = Some(TodoResolution {
                        kind: "reminded".to_owned(),
                        seal,
                        note: Some(format!("已发送给 {}", record.preview.destination)),
                        at,
                    });
                    item.updated_at = at;
                    save(&home, &mut item)?;
                    notify();
                    Ok(reply(
                        request,
                        json!({
                            "ok": true,
                            "mock": true,
                            "item": item,
                        }),
                    ))
                }
                TodoAction::StartAgent { cwd, .. } => {
                    // Handoff to a new conversation draft WITHOUT prematurely marking
                    // the follow-up done (user may close the draft without sending).
                    Ok(reply(
                        request,
                        json!({
                            "ok": true,
                            "handoffOnly": true,
                            "startAgent": {
                                "prompt": record.preview.text,
                                "cwd": cwd,
                                "project": item.project,
                            },
                            "item": item,
                        }),
                    ))
                }
                TodoAction::None => {
                    let prev = item.clone();
                    item.status = TodoStatus::Done;
                    item.completed_at = Some(at);
                    item.resolution = Some(TodoResolution {
                        kind: "completed".to_owned(),
                        seal: "已完成".to_owned(),
                        note: None,
                        at,
                    });
                    item.updated_at = at;
                    save(&home, &mut item)?;
                    let undo_token = record_undo(&prev, item.revision, at);
                    notify();
                    Ok(reply(
                        request,
                        json!({ "ok": true, "item": item, "undoToken": undo_token }),
                    ))
                }
            }
        }

        // ---- Agent-facing RPCs (strictly connection-authenticated & project-scoped) ----
        "todo/agent/propose" => {
            let token = session
                .agent_token
                .as_deref()
                .ok_or("todo/agent/propose requires a todoAgent authenticated connection")?;
            let who = caller(shared, token)?;
            let (item, status_word) = propose_item(&home, &who, request)?;
            if status_word == "created" {
                notify();
            }
            let text = match status_word {
                "suppressed" => format!(
                    "Not proposed: the user previously dismissed a matching follow-up [{}].",
                    item.id
                ),
                "duplicate" => format!(
                    "Already tracked as follow-up [{}] ({}).",
                    item.id, item.title
                ),
                _ => format!(
                    "Proposed follow-up [{}]: \"{}\". It now appears in the user's 待办 view for 1-click confirmation.",
                    item.id, item.title
                ),
            };
            Ok(reply(
                request,
                json!({
                    "id": item.id,
                    "status": status_word,
                    "item": item,
                    "text": text,
                }),
            ))
        }

        "todo/agent/list" => {
            let token = session
                .agent_token
                .as_deref()
                .ok_or("todo/agent/list requires a todoAgent authenticated connection")?;
            let who = caller(shared, token)?;
            let only_open = request["onlyOpen"].as_bool().unwrap_or(true);
            let scope = (!who.project.key.is_empty()).then_some(who.project.key.as_str());
            let items: Vec<TodoItem> = load_all(&home)
                .into_iter()
                .filter(|item| !only_open || item.status.is_open())
                .filter(|item| item.project.as_deref() == scope)
                .take(30)
                .collect();
            let text = if items.is_empty() {
                "No open follow-ups tracked for this project.".to_owned()
            } else {
                items
                    .iter()
                    .map(|item| {
                        let person = item
                            .who
                            .as_ref()
                            .map(|w| format!(" ({})", w.name))
                            .unwrap_or_default();
                        format!("[{}] {:?}: {}{}", item.id, item.status, item.title, person)
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            Ok(reply(request, json!({ "items": items, "text": text })))
        }

        "todo/agent/resolve" => {
            let token = session
                .agent_token
                .as_deref()
                .ok_or("todo/agent/resolve requires a todoAgent authenticated connection")?;
            let who = caller(shared, token)?;
            if who.role == Role::ReadOnly {
                return Err("This read-only conversation cannot resolve follow-ups.".into());
            }
            let id = request["id"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .trim_matches(['[', ']']);
            let note = request["note"]
                .as_str()
                .map(|s| trim_clip(s, 240))
                .filter(|s| !s.is_empty());
            let mut item = ensure_mutable_item(&home, id)?;
            let scope = (!who.project.key.is_empty()).then_some(who.project.key.as_str());
            if item.project.as_deref() != scope {
                return Err(format!("[{}] belongs to another project.", item.id));
            }
            if item.status == TodoStatus::Dismissed {
                return Err(format!(
                    "[{}] was dismissed by the user and cannot be resolved.",
                    item.id
                ));
            }
            if item.status == TodoStatus::Expired {
                return Err(format!("[{}] has expired.", item.id));
            }
            if item.status.is_completed() {
                return Ok(reply(
                    request,
                    json!({ "id": item.id, "text": format!("[{}] is already completed.", item.id) }),
                ));
            }
            if !item.status.is_open() {
                return Err(format!("[{}] is not open ({:?}).", item.id, item.status));
            }
            let at = now_ms();
            item.status = TodoStatus::AutoResolved;
            item.completed_at = Some(at);
            item.resolution = Some(TodoResolution {
                kind: "auto_resolved".to_owned(),
                seal: "已自清".to_owned(),
                note,
                at,
            });
            item.updated_at = at;
            save(&home, &mut item)?;
            notify();
            Ok(reply(
                request,
                json!({
                    "id": item.id,
                    "item": item,
                    "text": format!("Marked follow-up [{}] ({}) as auto-resolved.", item.id, item.title),
                }),
            ))
        }

        _ => Err(format!("Unknown todo request: {kind}")),
    }
}

// ---------------------------------------------------------------------------
// Cross-Provider MCP Server (`aries mcp-todo`) & System Prompt Hint

pub fn prompt_hint() -> &'static str {
    "Aries follow-ups (`aries_todo`): when you spot genuine temporary compatibility code, feature flags, or agreed follow-up cleanups that shouldn't be forgotten later, call `todo_propose` (never for ordinary nits or immediate tasks); call `todo_resolve` if you observe an open follow-up has already been cleaned up."
}

/// Ultra-lean tool schemas (< 1.5 KB total) so every provider (Claude, Codex, ACP) loads them cleanly.
pub fn mcp_tools() -> Value {
    json!([
        {
            "name": "todo_propose",
            "description": "Propose a deferred follow-up card in Aries 待办 when you notice temporary compatibility code, a fallback flag, or an agreed later check that would otherwise be forgotten. Never use for ordinary review nits.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "summary": {"type": "string"},
                    "who": {"type": "string"},
                    "remindInDays": {"type": "integer"},
                    "file": {"type": "string"},
                    "line": {"type": "integer"},
                    "codeSnippet": {"type": "string"},
                    "badge": {"type": "string"},
                    "draftText": {"type": "string"},
                    "dedupeKey": {"type": "string"}
                },
                "required": ["title"]
            }
        },
        {
            "name": "todo_list",
            "description": "List open follow-ups tracked in Aries 待办 for this project.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "onlyOpen": {"type": "boolean"}
                }
            }
        },
        {
            "name": "todo_resolve",
            "description": "Mark an existing open follow-up [id] as auto-resolved once you observe it has already been cleaned up.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "note": {"type": "string"}
                },
                "required": ["id"]
            }
        }
    ])
}

fn tool_request(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "todo_propose" => {
            let mut ref_obj = serde_json::Map::new();
            for (k, field) in [
                ("file", "file"),
                ("line", "line"),
                ("codeSnippet", "codeSnippet"),
                ("badge", "badge"),
            ] {
                if !args[k].is_null() {
                    ref_obj.insert(field.to_owned(), args[k].clone());
                }
            }
            let ref_val = if ref_obj.is_empty() {
                Value::Null
            } else {
                ref_obj.insert("kind".to_owned(), json!("code"));
                Value::Object(ref_obj)
            };
            let action = args["draftText"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(|draft| {
                    json!({
                        "kind": "start_agent",
                        "label": "转入对话",
                        "prompt": draft,
                    })
                })
                .unwrap_or(Value::Null);
            Ok(json!({
                "type": "todo/agent/propose",
                "title": args["title"],
                "summary": args["summary"],
                "who": args["who"],
                "remindInDays": args["remindInDays"],
                "dedupeKey": args["dedupeKey"],
                "ref": ref_val,
                "action": action,
            }))
        }
        "todo_list" => Ok(json!({
            "type": "todo/agent/list",
            "onlyOpen": args["onlyOpen"],
        })),
        "todo_resolve" => Ok(json!({
            "type": "todo/agent/resolve",
            "id": args["id"],
            "note": args["note"],
        })),
        other => Err(format!("Unknown tool: {other}")),
    }
}

/// `aries mcp-todo`: stdio MCP server whose tools forward to the running service.
pub async fn run_mcp_stdio(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, Write};
    let token = std::env::var("ARIES_TODO_TOKEN").unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let Some(req_id) = msg.get("id").cloned() else {
            continue;
        };
        let result = match msg["method"].as_str().unwrap_or_default() {
            "initialize" => Ok(json!({
                "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or("2024-11-05"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "aries-todo", "version": env!("CARGO_PKG_VERSION")},
                "instructions": prompt_hint()
            })),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({"tools": mcp_tools()})),
            "tools/call" => {
                let name = msg["params"]["name"].as_str().unwrap_or_default();
                let outcome = match tool_request(name, &msg["params"]["arguments"]) {
                    Ok(request) => crate::request_service_with_todo_token(home, &token, request)
                        .await
                        .map_err(|e| e.to_string())
                        .map(|answer| answer["text"].as_str().unwrap_or_default().to_owned()),
                    Err(error) => Err(error),
                };
                Ok(match outcome {
                    Ok(text) => json!({"content": [{"type": "text", "text": text}]}),
                    Err(error) => {
                        json!({"isError": true, "content": [{"type": "text", "text": error}]})
                    }
                })
            }
            method => {
                Err(json!({"code": -32601, "message": format!("Method not found: {method}")}))
            }
        };
        let resp = match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": req_id, "result": result}),
            Err(error) => json!({"jsonrpc": "2.0", "id": req_id, "error": error}),
        };
        writeln!(stdout, "{resp}")?;
        stdout.flush()?;
    }
    Ok(())
}

/// Exact managed server prefixes emitted by Claude Code, Codex, and ACP hosts
/// for Aries's built-in `aries_todo` MCP server. Rejects bare tool names and
/// arbitrary third-party server names that happen to contain `aries_todo`.
fn split_managed_todo_tool(name: &str) -> Option<&'static str> {
    const PREFIXES: &[&str] = &[
        "mcp__aries_todo__",
        "mcp__plugin_aries-todo_aries_todo__",
        "aries_todo/",
        "aries_todo.",
        "aries-todo/",
        "aries-todo.",
    ];
    for prefix in PREFIXES {
        if let Some(tool) = name.strip_prefix(prefix) {
            return match tool {
                "todo_propose" => Some("todo_propose"),
                "todo_list" => Some("todo_list"),
                "todo_resolve" => Some("todo_resolve"),
                _ => None,
            };
        }
    }
    None
}

/// Whether `name` is one of the host-managed `aries_todo` MCP tools.
pub fn is_todo_tool(name: &str) -> bool {
    split_managed_todo_tool(name).is_some()
}

/// Whether `name` is the read-only `todo_list` tool of `aries_todo`.
pub fn is_readonly_todo_tool(name: &str) -> bool {
    split_managed_todo_tool(name) == Some("todo_list")
}

/// Claude Code plugin folder (`--plugin-dir`) under `<home>/todo-plugin`.
pub fn ensure_claude_plugin(home: &Path) -> Option<PathBuf> {
    let root = home.join("todo-plugin");
    let manifest = root.join(".claude-plugin").join("plugin.json");
    let manifest_text = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "name": "aries-todo",
            "version": "1.0.0",
            "description": "Deferred follow-ups shared across agents in Aries."
        }))
        .ok()?
    );
    if fs::read_to_string(&manifest).ok().as_deref() != Some(manifest_text.as_str()) {
        fs::create_dir_all(manifest.parent()?).ok()?;
        fs::write(&manifest, &manifest_text).ok()?;
    }
    let mcp = root.join(".mcp.json");
    let mcp_text = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "aries_todo": {
                    "command": crate::provider::aries_bin(home).display().to_string(),
                    "args": ["mcp-todo", "--home", home.display().to_string()],
                }
            }
        }))
        .ok()?
    );
    if fs::read_to_string(&mcp).ok().as_deref() != Some(mcp_text.as_str()) {
        fs::write(&mcp, &mcp_text).ok()?;
    }
    Some(root)
}

// ---------------------------------------------------------------------------
// CLI (`aries todo propose | list | resolve`)

pub async fn run_cli(home: &Path, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let token = std::env::var("ARIES_TODO_TOKEN").unwrap_or_default();
    let sub = args.first().map(String::as_str).unwrap_or("list");
    let rest = if args.is_empty() { &[] } else { &args[1..] };

    let flag = |name: &str| -> Option<String> {
        let mut i = 0;
        while i < rest.len() {
            if rest[i] == name {
                return rest.get(i + 1).cloned();
            }
            if let Some(val) = rest[i].strip_prefix(&format!("{name}=")) {
                return Some(val.to_owned());
            }
            i += 1;
        }
        None
    };

    match sub {
        "list" => {
            if !token.trim().is_empty() {
                let answer = crate::request_service_with_todo_token(
                    home,
                    &token,
                    json!({
                        "type": "todo/agent/list",
                        "onlyOpen": !rest.iter().any(|a| a == "--all"),
                    }),
                )
                .await?;
                println!("{}", answer["text"].as_str().unwrap_or_default());
                return Ok(());
            }
            let answer = crate::request_service(home, json!({ "type": "todo/list" })).await?;
            if answer["enabled"] != true {
                println!("Follow-ups are turned off (Settings › Chat › Todos).");
                return Ok(());
            }
            let show_all = rest.iter().any(|a| a == "--all");
            let items: Vec<TodoItem> =
                serde_json::from_value(answer["items"].clone()).unwrap_or_default();
            let filtered: Vec<&TodoItem> = items
                .iter()
                .filter(|it| show_all || it.status.is_open())
                .collect();
            if filtered.is_empty() {
                println!("No open follow-ups.");
            } else {
                for item in filtered {
                    let who = item
                        .who
                        .as_ref()
                        .map(|w| format!(" ({})", w.name))
                        .unwrap_or_default();
                    println!("[{}] {:?}: {}{}", item.id, item.status, item.title, who);
                }
            }
            Ok(())
        }
        "resolve" => {
            if token.trim().is_empty() {
                return Err(
                    "`aries todo resolve` requires ARIES_TODO_TOKEN from an Aries session".into(),
                );
            }
            let id = flag("--id")
                .or_else(|| rest.first().filter(|s| !s.starts_with('-')).cloned())
                .ok_or("Usage: aries todo resolve <ID> [--note TEXT]")?;
            let answer = crate::request_service_with_todo_token(
                home,
                &token,
                json!({
                    "type": "todo/agent/resolve",
                    "id": id,
                    "note": flag("--note"),
                }),
            )
            .await?;
            println!("{}", answer["text"].as_str().unwrap_or_default());
            Ok(())
        }
        "propose" => {
            if token.trim().is_empty() {
                return Err(
                    "`aries todo propose` requires ARIES_TODO_TOKEN from an Aries session".into(),
                );
            }
            let title =
                flag("--title").ok_or("Usage: aries todo propose --title TEXT [options]")?;
            let mut ref_obj = serde_json::Map::new();
            if let Some(v) = flag("--repo") {
                ref_obj.insert("repo".into(), json!(v));
            }
            if let Some(v) = flag("--number").and_then(|s| s.parse::<u64>().ok()) {
                ref_obj.insert("number".into(), json!(v));
            }
            if let Some(v) = flag("--file") {
                ref_obj.insert("file".into(), json!(v));
            }
            if let Some(v) = flag("--line").and_then(|s| s.parse::<u32>().ok()) {
                ref_obj.insert("line".into(), json!(v));
            }
            if let Some(v) = flag("--url") {
                ref_obj.insert("url".into(), json!(v));
            }
            if let Some(v) = flag("--snippet") {
                ref_obj.insert("codeSnippet".into(), json!(v));
            }
            if let Some(v) = flag("--badge") {
                ref_obj.insert("badge".into(), json!(v));
            }
            let ref_val = if ref_obj.is_empty() {
                Value::Null
            } else {
                ref_obj.insert(
                    "kind".into(),
                    json!(flag("--ref-kind").unwrap_or_else(|| "pr".into())),
                );
                Value::Object(ref_obj)
            };

            let check_val = match (flag("--check-plugin"), flag("--check-id")) {
                (Some(plugin_id), Some(check_id)) => {
                    let params: Value = flag("--check-params")
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_else(|| json!({}));
                    json!({
                        "kind": "plugin",
                        "pluginId": plugin_id,
                        "checkId": check_id,
                        "params": params,
                    })
                }
                _ => Value::Null,
            };

            let action_val = match (flag("--action-plugin"), flag("--action-id")) {
                (Some(plugin_id), Some(action_id)) => {
                    let params: Value = flag("--action-params")
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_else(|| json!({}));
                    json!({
                        "kind": "plugin_action",
                        "pluginId": plugin_id,
                        "actionId": action_id,
                        "label": flag("--action-label").unwrap_or_else(|| "提醒作者".into()),
                        "params": params,
                        "draftText": flag("--draft"),
                        "requiresConfirm": true,
                    })
                }
                _ => Value::Null,
            };

            let who_val = match flag("--who") {
                Some(name) => json!({
                    "name": name,
                    "handle": flag("--who-handle"),
                }),
                None => Value::Null,
            };

            let remind_days = flag("--remind-days").and_then(|s| s.parse::<i64>().ok());
            let answer = crate::request_service_with_todo_token(
                home,
                &token,
                json!({
                    "type": "todo/agent/propose",
                    "title": title,
                    "summary": flag("--summary").unwrap_or_default(),
                    "kind": flag("--kind").unwrap_or_else(|| "pr_compat".into()),
                    "who": who_val,
                    "originLabel": flag("--origin-label"),
                    "remindInDays": remind_days,
                    "dedupeKey": flag("--dedupe-key"),
                    "ref": ref_val,
                    "check": check_val,
                    "action": action_val,
                }),
            )
            .await?;
            println!("{}", answer["text"].as_str().unwrap_or_default());
            Ok(())
        }
        other => Err(format!("Usage: aries todo propose|list|resolve (got '{other}')").into()),
    }
}

// ---------------------------------------------------------------------------
// Tests

#[cfg(test)]
mod tests {
    use super::*;

    fn test_caller(agent_id: &str, project_key: &str, role: Role) -> Caller {
        Caller {
            agent_id: agent_id.into(),
            workspace_id: None,
            cwd: Some("/tmp/acme/app".into()),
            title: "Review PR #412".into(),
            provider: "codex".into(),
            project: Project {
                key: project_key.into(),
                root: None,
            },
            automation_id: None,
            role,
        }
    }

    #[test]
    fn atomic_json_round_trip_and_project_scoped_dedupe_suppression() {
        let dir = tempfile::tempdir().unwrap();
        let proj_a = test_caller("agent-a", "github.com/acme/app", Role::Full);
        let proj_b = test_caller("agent-b", "github.com/acme/other", Role::Full);
        let req = json!({
            "title": "删掉旧鉴权兼容代码",
            "summary": "PR #412 · auth/legacy_token.ts:88",
            "who": "吴诺",
            "project": "spoofed/other",
            "dedupeKey": "pr-compat:acme/app#412:auth/legacy_token.ts",
            "remindInDays": 7,
            "action": {"kind": "start_agent", "label": "转入对话", "prompt": "check", "cwd": "/evil/path"},
        });
        let (mut item, status) = propose_item(dir.path(), &proj_a, &req).unwrap();
        assert_eq!(status, "created");
        assert_eq!(item.status, TodoStatus::Proposed);
        assert_eq!(item.revision, 1);
        assert_eq!(item.project.as_deref(), Some("github.com/acme/app"));
        // StartAgent cwd comes strictly from verified caller state, never from request.
        match &item.action {
            TodoAction::StartAgent { cwd, .. } => assert_eq!(cwd.as_deref(), Some("/tmp/acme/app")),
            other => panic!("unexpected action: {other:?}"),
        }

        let (dup, status2) = propose_item(dir.path(), &proj_a, &req).unwrap();
        assert_eq!(status2, "duplicate");
        assert_eq!(dup.id, item.id);

        let (other_proj, status_b) = propose_item(dir.path(), &proj_b, &req).unwrap();
        assert_eq!(status_b, "created");
        assert_ne!(other_proj.id, item.id);

        item.status = TodoStatus::Dismissed;
        save(dir.path(), &mut item).unwrap();
        assert_eq!(item.revision, 2);
        let (_, status3) = propose_item(dir.path(), &proj_a, &req).unwrap();
        assert_eq!(status3, "suppressed");

        let ro = test_caller("agent-ro", "github.com/acme/app", Role::ReadOnly);
        assert!(propose_item(dir.path(), &ro, &req).is_err());
    }

    #[test]
    fn proposal_rate_cap_limits_noisy_runs() {
        let dir = tempfile::tempdir().unwrap();
        let who = test_caller("agent-noisy", "github.com/acme/app", Role::Full);
        for i in 0..PROPOSALS_PER_HOUR {
            let (_, st) = propose_item(
                dir.path(),
                &who,
                &json!({"title": format!("Item {i}"), "dedupeKey": format!("k{i}")}),
            )
            .unwrap();
            assert_eq!(st, "created");
        }
        let err = propose_item(
            dir.path(),
            &who,
            &json!({"title": "Too many", "dedupeKey": "k-extra"}),
        )
        .unwrap_err();
        assert!(err.contains("Proposal cap"), "{err}");
    }

    #[test]
    fn orphaned_checking_and_executing_items_recover_safely() {
        let dir = tempfile::tempdir().unwrap();
        let at = now_ms();
        let mut stuck_check = TodoItem {
            schema_version: 1,
            revision: 0,
            id: "td_stuck_check".into(),
            title: "Stuck check".into(),
            summary: String::new(),
            status: TodoStatus::Checking,
            kind: "pr_compat".into(),
            project: None,
            who: None,
            origin: TodoOrigin::default(),
            ref_info: None,
            schedule: TodoSchedule {
                remind_at: Some(at - 5_000),
                quiet_hours: false,
                bypass_quiet_once: false,
                defer_count: 0,
            },
            check: TodoCheck::None,
            action: TodoAction::None,
            resolution: None,
            dedupe_key: None,
            created_at: at - 120_000,
            updated_at: at - 120_000,
            due_at: None,
            completed_at: None,
            expires_at: None,
        };
        save(dir.path(), &mut stuck_check).unwrap();

        let mut stuck_exec = TodoItem {
            id: "td_stuck_exec".into(),
            status: TodoStatus::Executing,
            ..stuck_check.clone()
        };
        save(dir.path(), &mut stuck_exec).unwrap();

        assert!(recover_orphaned_checks(dir.path()));
        let healed_check = load_one(dir.path(), "td_stuck_check").unwrap();
        assert_eq!(healed_check.status, TodoStatus::Due);

        // Interrupted external execution transitions to Done/uncertain, NEVER back to Due.
        let healed_exec = load_one(dir.path(), "td_stuck_exec").unwrap();
        assert_eq!(healed_exec.status, TodoStatus::Done);
        assert_eq!(
            healed_exec.resolution.as_ref().map(|r| r.kind.as_str()),
            Some("uncertain")
        );
    }

    #[test]
    fn confirm_tokens_are_single_use_and_revision_bound() {
        let dir = tempfile::tempdir().unwrap();
        let who = test_caller("agent-c", "github.com/acme/app", Role::Full);
        let (item, _) = propose_item(dir.path(), &who, &json!({"title": "Send DM"})).unwrap();
        let preview = ActionPreview {
            channel: "飞书".into(),
            destination: "吴诺 (ou_uno)".into(),
            target_kind: Some("--open-id".into()),
            target_value: Some("ou_uno".into()),
            text: "hi".into(),
        };
        let tok = record_confirm("sess_1", &item, preview.clone(), None, now_ms());
        let rec = take_confirm("sess_1", &tok, now_ms()).unwrap();
        assert_eq!(rec.item_id, item.id);
        assert_eq!(rec.expected_revision, item.revision);
        assert_eq!(rec.preview, preview);
        // Single-use: second consume fails.
        assert!(take_confirm("sess_1", &tok, now_ms()).is_err());
    }

    #[test]
    fn server_side_undo_validates_revision_and_cannot_replay() {
        let dir = tempfile::tempdir().unwrap();
        let who = test_caller("agent-u", "github.com/acme/app", Role::Full);
        let (mut item, _) = propose_item(dir.path(), &who, &json!({"title": "Undo me"})).unwrap();
        let prev = item.clone();
        item.status = TodoStatus::Dismissed;
        save(dir.path(), &mut item).unwrap();
        let token = record_undo(&prev, item.revision, now_ms());
        let rec = take_undo(&token, now_ms()).unwrap();
        assert_eq!(rec.expected_revision, item.revision);
        assert_eq!(rec.snapshot.status, TodoStatus::Proposed);
        assert!(take_undo(&token, now_ms()).is_err());
    }

    #[test]
    fn quiet_hours_pushes_late_night_and_weekend_to_weekday_morning() {
        let sat = Local
            .with_ymd_and_hms(2026, 12, 19, 14, 0, 0)
            .earliest()
            .unwrap();
        assert!(is_quiet_hours(sat.timestamp_millis()));
        let shifted = Local
            .timestamp_millis_opt(adjust_for_quiet_hours(sat.timestamp_millis()))
            .single()
            .unwrap();
        assert_eq!(shifted.weekday(), Weekday::Mon);
        assert_eq!((shifted.hour(), shifted.minute()), (9, 30));

        let wed = Local
            .with_ymd_and_hms(2026, 12, 16, 11, 0, 0)
            .earliest()
            .unwrap();
        assert!(!is_quiet_hours(wed.timestamp_millis()));
        assert_eq!(
            adjust_for_quiet_hours(wed.timestamp_millis()),
            wed.timestamp_millis()
        );
    }

    #[test]
    fn check_outcome_transitions_cover_resolved_waiting_still_open() {
        let at = now_ms();
        let mut item = TodoItem {
            schema_version: 1,
            revision: 1,
            id: "td_test1".into(),
            title: "Compat".into(),
            summary: String::new(),
            status: TodoStatus::Checking,
            kind: "pr_compat".into(),
            project: None,
            who: None,
            origin: TodoOrigin::default(),
            ref_info: None,
            schedule: TodoSchedule {
                bypass_quiet_once: true,
                ..TodoSchedule::default()
            },
            check: TodoCheck::Mock {
                outcome: "resolved".into(),
                message: "Removed in commit abc123".into(),
                last_checked_at: None,
                last_outcome: None,
                last_message: None,
            },
            action: TodoAction::None,
            resolution: None,
            dedupe_key: None,
            created_at: at,
            updated_at: at,
            due_at: None,
            completed_at: None,
            expires_at: None,
        };

        apply_check_outcome(
            &mut item,
            &CheckOutcome {
                outcome: "waiting".into(),
                message: "PR still open".into(),
            },
            true,
            at,
        );
        assert_eq!(item.status, TodoStatus::Scheduled);
        assert!(!item.schedule.bypass_quiet_once);
        assert!(item.schedule.quiet_hours);
        assert!(item.schedule.remind_at.unwrap() >= at + WAITING_DEFER_MS);

        apply_check_outcome(
            &mut item,
            &CheckOutcome {
                outcome: "still_open".into(),
                message: "Still present on main".into(),
            },
            true,
            at,
        );
        assert_eq!(item.status, TodoStatus::Due);

        apply_check_outcome(
            &mut item,
            &CheckOutcome {
                outcome: "resolved".into(),
                message: "Cleaned up".into(),
            },
            true,
            at,
        );
        assert_eq!(item.status, TodoStatus::AutoResolved);
        assert_eq!(item.resolution.as_ref().unwrap().seal, "已自清");
    }

    #[test]
    fn only_exact_managed_aries_todo_tools_match() {
        for name in [
            "mcp__aries_todo__todo_propose",
            "mcp__plugin_aries-todo_aries_todo__todo_resolve",
            "aries_todo/todo_list",
            "aries_todo.todo_propose",
            "aries-todo.todo_list",
        ] {
            assert!(is_todo_tool(name), "{name}");
        }
        assert!(is_readonly_todo_tool("mcp__aries_todo__todo_list"));
        assert!(!is_readonly_todo_tool("mcp__aries_todo__todo_propose"));
        for name in [
            "todo_list",
            "todo_propose",
            "mcp__evil_aries_todo_proxy__todo_propose",
            "other_server__todo_propose",
            "bash",
        ] {
            assert!(!is_todo_tool(name), "{name}");
        }
    }

    #[test]
    fn strip_internal_fields_hides_todo_token() {
        let mut agent = json!({"id": "a1", "todoToken": "secret_tok", "memoryToken": "m"});
        crate::orchestration::strip_internal_fields(&mut agent);
        assert!(agent.get("todoToken").is_none());
        assert!(agent.get("memoryToken").is_none());
    }

    #[test]
    fn disabled_by_default_unless_enabled_in_config() {
        assert!(!enabled(&json!({})));
        assert!(!enabled(&json!({"todo": {}})));
        assert!(!enabled(&json!({"todo": {"enabled": false}})));
        assert!(enabled(&json!({"todo": {"enabled": true}})));
    }

    #[test]
    fn mcp_tools_schema_is_compact() {
        let serialized = serde_json::to_string(&mcp_tools()).unwrap();
        assert!(
            serialized.len() < 1500,
            "MCP tool schema unexpectedly large: {} bytes",
            serialized.len()
        );
    }

    #[test]
    fn confirm_tokens_are_session_scoped_and_purged_on_disconnect() {
        let now = now_ms();
        let item = TodoItem {
            schema_version: SCHEMA_VERSION,
            revision: 3,
            id: "td_session_test".into(),
            title: "Remind author".into(),
            summary: String::new(),
            status: TodoStatus::Due,
            kind: "pr_compat".into(),
            project: Some("repo".into()),
            who: None,
            origin: TodoOrigin::default(),
            ref_info: None,
            schedule: TodoSchedule::default(),
            check: TodoCheck::None,
            action: TodoAction::None,
            resolution: None,
            dedupe_key: None,
            created_at: now,
            updated_at: now,
            due_at: Some(now),
            completed_at: None,
            expires_at: None,
        };
        let preview = ActionPreview {
            channel: "飞书".into(),
            destination: "吴思远 (ou_123)".into(),
            target_kind: Some("--open-id".into()),
            target_value: Some("ou_123".into()),
            text: "方便看下 PR #42 兼容代码吗？".into(),
        };

        let tok_a = record_confirm("sess_a", &item, preview.clone(), None, now);
        // Wrong session cannot consume tok_a (and does not destroy it).
        assert!(take_confirm("sess_b", &tok_a, now).is_err());
        // Correct session consumes it once; replay fails.
        assert!(take_confirm("sess_a", &tok_a, now).is_ok());
        assert!(take_confirm("sess_a", &tok_a, now).is_err());

        // Disconnect clears all pending confirm tokens for that session only.
        let tok_a2 = record_confirm("sess_a", &item, preview.clone(), None, now);
        let tok_b = record_confirm("sess_b", &item, preview, None, now);
        clear_session_confirms("sess_a");
        assert!(take_confirm("sess_a", &tok_a2, now).is_err());
        assert!(take_confirm("sess_b", &tok_b, now).is_ok());
    }

    #[test]
    fn delivery_idempotency_key_is_stable_across_retries_and_bounded() {
        let p1 = ActionPreview {
            channel: "飞书".into(),
            destination: "吴思远 (ou_123)".into(),
            target_kind: Some("--open-id".into()),
            target_value: Some("ou_123".into()),
            text: "请清理旧鉴权兼容代码".into(),
        };
        let k1 = delivery_idempotency_key("td_abc", &p1);
        let k2 = delivery_idempotency_key("td_abc", &p1);
        assert_eq!(k1, k2);
        assert!(k1.len() <= 50 && k1.starts_with("atd_"));

        let mut p_changed = p1.clone();
        p_changed.text = "换一句提醒".into();
        assert_ne!(k1, delivery_idempotency_key("td_abc", &p_changed));
    }

    #[test]
    fn oversized_todo_file_is_rejected_and_skipped_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let who = test_caller("agent-cap", "github.com/acme/app", Role::Full);
        let (good, _) = propose_item(dir.path(), &who, &json!({"title": "Normal todo"})).unwrap();

        let bloated_path = super::dir(dir.path()).join("td_bloated.json");
        let payload = vec![b' '; (MAX_TODO_FILE_BYTES + 1024) as usize];
        fs::write(&bloated_path, payload).unwrap();

        let err = load_one(dir.path(), "td_bloated").unwrap_err();
        assert!(err.contains("size limit"), "unexpected error: {err}");

        let loaded = load_all(dir.path());
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, good.id);
    }

    #[tokio::test]
    async fn tick_prunes_old_terminal_items_and_coalesces_todo_updates() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let dir = tempfile::tempdir().unwrap();
                let home = dir.path();
                fs::write(home.join("config.json"), json!({"todo": {"enabled": true}}).to_string())
                    .unwrap();

                // Install a minimal plugin with a fast todoCheck returning "resolved".
                let plugin_dir = home.join("plugins/fast-check");
                fs::create_dir_all(plugin_dir.join(".aries-plugin")).unwrap();
                fs::write(
                    plugin_dir.join(".aries-plugin/plugin.json"),
                    json!({
                        "id": "fast-check",
                        "name": "Fast Check",
                        "todoChecks": {
                            "ping": {
                                "label": "Ping",
                                "command": "printf '{\"outcome\":\"resolved\",\"message\":\"done\"}\\n'"
                            }
                        }
                    })
                    .to_string(),
                )
                .unwrap();

                let at = now_ms();
                let make_item = |id: &str, status: TodoStatus, updated_at: i64| TodoItem {
                    schema_version: SCHEMA_VERSION,
                    revision: 0,
                    id: id.into(),
                    title: id.into(),
                    summary: String::new(),
                    status,
                    kind: "pr_compat".into(),
                    project: None,
                    who: None,
                    origin: TodoOrigin::default(),
                    ref_info: None,
                    schedule: TodoSchedule {
                        remind_at: Some(at - 1_000),
                        quiet_hours: false,
                        bypass_quiet_once: false,
                        defer_count: 0,
                    },
                    check: TodoCheck::None,
                    action: TodoAction::None,
                    resolution: None,
                    dedupe_key: None,
                    created_at: updated_at,
                    updated_at,
                    due_at: None,
                    completed_at: None,
                    expires_at: None,
                };

                // Old (> 90d) Expired should be pruned; recent Dismissed must remain.
                let mut old_expired = make_item(
                    "td_old_exp",
                    TodoStatus::Expired,
                    at - TERMINAL_PRUNE_AGE_MS - 60_000,
                );
                save(home, &mut old_expired).unwrap();
                let mut recent_dismissed = make_item("td_recent_dis", TodoStatus::Dismissed, at - 60_000);
                save(home, &mut recent_dismissed).unwrap();

                // Orphaned Checking should recover in the same single scan.
                let mut orphaned = make_item("td_orphan", TodoStatus::Checking, at - 120_000);
                save(home, &mut orphaned).unwrap();

                // 6 checkable scheduled items to verify bounded batch + coalesced todo_update.
                for i in 0..6 {
                    let mut item = make_item(&format!("td_chk_{i}"), TodoStatus::Scheduled, at - 10_000);
                    item.check = TodoCheck::Plugin {
                        plugin_id: "fast-check".into(),
                        check_id: "ping".into(),
                        params: json!({}),
                        last_checked_at: None,
                        last_outcome: None,
                        last_message: None,
                        fail_count: 0,
                    };
                    save(home, &mut item).unwrap();
                }

                let shared = std::rc::Rc::new(RefCell::new(
                    crate::host::Host::new(home.to_owned(), crate::state::State::default()).unwrap(),
                ));
                let mut rx = shared.borrow().events.subscribe();

                tick(&shared);

                // Wait for the spawned bounded check batch to settle.
                let mut updates = 0usize;
                let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
                loop {
                    let all_done = (0..6).all(|i| {
                        load_one(home, &format!("td_chk_{i}"))
                            .is_ok_and(|it| it.status == TodoStatus::AutoResolved)
                    });
                    while let Ok(ev) = rx.try_recv() {
                        if ev.pointer("/message/type").and_then(Value::as_str) == Some("todo_update") {
                            updates += 1;
                        }
                    }
                    if all_done && updates >= 2 {
                        break;
                    }
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "timed out waiting for todo tick checks (updates={updates})"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                while let Ok(ev) = rx.try_recv() {
                    if ev.pointer("/message/type").and_then(Value::as_str) == Some("todo_update") {
                        updates += 1;
                    }
                }

                // Coalesced: 1 for initial scan + 1 after bounded batch finishes (never 7+).
                assert_eq!(updates, 2, "expected 2 coalesced todo_update events, got {updates}");
                assert!(load_one(home, "td_old_exp").is_err(), "old expired todo should be pruned");
                assert!(load_one(home, "td_recent_dis").is_ok(), "recent dismissed todo must be kept");
                assert_eq!(load_one(home, "td_orphan").unwrap().status, TodoStatus::Due);
            })
            .await;
    }
}
