use crate::{
    provider::{self, Command, Event, FailureKind, Outcome},
    state::{State, id},
    timeline::Timeline,
};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::{Notify, Semaphore, broadcast, mpsc::UnboundedSender};
use tokio_tungstenite::tungstenite::Utf8Bytes;

pub type Shared = Rc<RefCell<Host>>;

const MAX_WARM_TIMELINES: usize = 48;
const MAX_ARTIFACT_CACHE: usize = 256;
const CHECKOUT_WATCH_CONCURRENCY: usize = 6;
const IO_COALESCE_DELAY: Duration = Duration::from_millis(250);
const AUTOMATION_OUTPUT_LIMIT: usize = 4000;

pub struct EventFrame {
    pub kind: String,
    pub agent_id: Option<String>,
    pub is_timeline: bool,
    pub lent_place: Option<String>,
    pub has_non_completed_compaction: bool,
    pub text: Utf8Bytes,
}

impl EventFrame {
    pub fn new(state: &State, kind: &str, payload: Value) -> Arc<Self> {
        let is_timeline = kind == "agent_stream"
            && payload.pointer("/event/type").and_then(Value::as_str) == Some("timeline");
        let agent_id = payload["agentId"].as_str().map(str::to_owned);
        let lent_place = crate::lens::place(state, &payload);
        let has_non_completed_compaction = kind == "agent_stream"
            && payload.pointer("/event/item/type").and_then(Value::as_str) == Some("compaction")
            && payload
                .pointer("/event/item/status")
                .and_then(Value::as_str)
                != Some("completed");
        let text = Utf8Bytes::from(envelope(kind, payload).to_string());
        Arc::new(Self {
            kind: kind.to_owned(),
            agent_id,
            is_timeline,
            lent_place,
            has_non_completed_compaction,
            text,
        })
    }
}

#[derive(Clone, Default, PartialEq, Eq)]
struct FileStamp {
    exists: bool,
    modified: Option<SystemTime>,
    size: u64,
}

impl FileStamp {
    fn read(path: &Path) -> Self {
        match std::fs::metadata(path) {
            Ok(meta) => Self {
                exists: true,
                modified: meta.modified().ok(),
                size: meta.len(),
            },
            Err(_) => Self::default(),
        }
    }
}

struct CachedAgentArtifacts {
    cuts: u64,
    timeline_rev: Option<(u64, usize)>,
    timeline_stamp: FileStamp,
    transcript_stamp: Option<FileStamp>,
    cwd: String,
    since: Option<i64>,
    candidates: Vec<(String, &'static str)>,
}

#[derive(Default)]
struct IoDiskState {
    written_gen: u64,
    synced_gen: u64,
    timeline_gen: HashMap<PathBuf, u64>,
    timeline_dir_gen: HashMap<PathBuf, u64>,
}

impl IoDiskState {
    fn effective_timeline_gen(&self, path: &Path) -> u64 {
        let file_gen = self.timeline_gen.get(path).copied().unwrap_or(0);
        let dir_gen = path
            .parent()
            .and_then(|parent| self.timeline_dir_gen.get(parent))
            .copied()
            .unwrap_or(0);
        file_gen.max(dir_gen)
    }

    fn record_timeline_gen(&mut self, path: PathBuf, io_gen: u64) {
        let entry = self.timeline_gen.entry(path).or_insert(0);
        if io_gen > *entry {
            *entry = io_gen;
        }
    }

    fn record_timeline_dir_gen(&mut self, dir: PathBuf, io_gen: u64) {
        let entry = self.timeline_dir_gen.entry(dir).or_insert(0);
        if io_gen > *entry {
            *entry = io_gen;
        }
    }
}

enum StateFlushOutcome {
    None,
    WrittenAndSynced(u64),
    Synced(u64),
    Failed,
}

enum TimelineFlushOutcome {
    Written,
    Superseded,
    Failed,
}

fn save_timeline_with(
    io_lock: &std::sync::Mutex<IoDiskState>,
    next_gen: &Cell<u64>,
    timeline: &mut Timeline,
) -> io::Result<()> {
    let Some(batch) = timeline.snapshot_unsaved_log() else {
        return Ok(());
    };
    let io_gen = next_gen.get().wrapping_add(1);
    next_gen.set(io_gen);
    {
        let mut disk = io_lock.lock().unwrap_or_else(|p| p.into_inner());
        if io_gen > disk.effective_timeline_gen(&batch.path) {
            Timeline::append_log(&batch.path, &batch.bytes, false)?;
            disk.record_timeline_gen(batch.path, io_gen);
        }
    }
    timeline.ack_saved(&batch.rows);
    Ok(())
}

fn cut_timeline_with(
    io_lock: &std::sync::Mutex<IoDiskState>,
    next_gen: &Cell<u64>,
    timeline: &mut Timeline,
    message: &str,
) -> io::Result<bool> {
    let io_gen = next_gen.get().wrapping_add(1);
    next_gen.set(io_gen);
    let mut disk = io_lock.lock().unwrap_or_else(|p| p.into_inner());
    let changed = timeline.cut(message)?;
    if changed {
        disk.record_timeline_gen(timeline.path().to_path_buf(), io_gen);
    }
    Ok(changed)
}

fn remove_timeline_with(
    io_lock: &std::sync::Mutex<IoDiskState>,
    next_gen: &Cell<u64>,
    home: &Path,
    agent: &str,
) -> io::Result<()> {
    let io_gen = next_gen.get().wrapping_add(1);
    next_gen.set(io_gen);
    let mut disk = io_lock.lock().unwrap_or_else(|p| p.into_inner());
    let result = crate::timeline::remove(home, agent);
    if crate::pictures::named(agent) {
        let dir = home.join("timelines");
        disk.record_timeline_gen(dir.join(format!("{agent}.jsonl")), io_gen);
        disk.record_timeline_dir_gen(dir.join(format!("{agent}.subs")), io_gen);
    }
    result
}

pub(crate) struct DiffWatcher {
    subscribers: usize,
    tx: broadcast::Sender<Utf8Bytes>,
    task: tokio::task::JoinHandle<()>,
}

/// How long after a turn ended its CLI may still be writing its record:
/// what it writes then is of that turn.
const SETTLES: Duration = Duration::from_secs(5);

/// How much of why a turn failed is kept on the agent's record.
const LAST_ERROR: usize = 300;

/// Continuation instruction sent on the same native provider session when a
/// turn fails mid-flight (after tool calls or output) due to a transient
/// network error. Never appended as a user message in the timeline.
const RECOVERY_CONTINUE_PROMPT: &str = "The previous turn was interrupted by a transient network issue before completion. Continue seamlessly from where you left off without repeating work you already completed.";

const DEFAULT_RECOVERY_MAX_ATTEMPTS: u32 = 3;
const DEFAULT_RECOVERY_BASE_MS: u64 = 3_000;
const DEFAULT_RECOVERY_MAX_DELAY_MS: u64 = 30_000;
const DEFAULT_RECOVERY_WINDOW_MS: u64 = 5 * 60 * 1_000;
const DEFAULT_RECOVERY_PROBE_MS: u64 = 4_000;

/// Per-agent state of the turn currently underway, used by the host-level
/// transient network recovery state machine.
struct ActiveTurn {
    message_id: String,
    provider_prompt: String,
    images: Vec<Value>,
    /// True once this turn has executed a tool call or emitted non-empty
    /// assistant text, meaning the provider session already holds partial work.
    progressed: bool,
    /// Host-initiated recovery attempts already dispatched without fresh progress.
    recovery_attempts: u32,
    /// When the current recovery episode started (bounds total offline wait).
    recovery_started: Option<Instant>,
    /// Generation counter for cancelling pending async recovery tasks.
    recovery_gen: u64,
    /// True while a recovery task is waiting on backoff or network reachability.
    recovering: bool,
    /// Optional wake handle for immediate manual retry (`retry_agent_request`).
    wake: Option<Rc<Notify>>,
    /// Exact monotonic timestamp of the latest live forward activity on this turn,
    /// used by inactivity timeout enforcement without throttle drift.
    last_activity: Instant,
    /// Last time `record["timeoutBaseAt"]` was formatted to RFC3339 on activity.
    last_timeout_bump: Option<Instant>,
}

/// How an agent stands to its CLI's record, before the record is read for
/// what was said outside Aries (`Host::outside`).
#[derive(PartialEq)]
struct Outside {
    family: &'static str,
    settings: Value,
    session: String,
    /// The byte the record was read to, when it is where the conversation
    /// here comes from: nothing ran here since. `None` when the last turn
    /// ran here.
    read_to: Option<usize>,
    /// When the last turn here ended.
    ended: chrono::DateTime<chrono::FixedOffset>,
    /// The person's messages that are here, by their ids.
    known: HashSet<String>,
}

impl Outside {
    fn record(&self) -> Option<PathBuf> {
        crate::history::record(self.family, &self.settings, &self.session)
    }

    /// What the record says after what is here, and where it was read to.
    fn read(&self, path: &std::path::Path) -> io::Result<(Vec<Value>, usize)> {
        let (mut said, end) = crate::history::since(self.family, path, self.read_to.unwrap_or(0))?;
        if self.read_to.is_none() {
            // What ran here is in the record too, told a little otherwise:
            // what did not begins with a message later than all of that.
            let begins = said.iter().position(|item| {
                item["type"] == "user_message"
                    && item["messageId"]
                        .as_str()
                        .is_none_or(|id| !self.known.contains(id))
                    && item["at"]
                        .as_str()
                        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                        .is_some_and(|at| at > self.ended)
            });
            said = begins.map(|at| said.split_off(at)).unwrap_or_default();
        }
        Ok((said, end))
    }
}

/// Reads what was said in the agent's conversation outside Aries into it.
/// A long one's record is tens of megabytes: read off this thread.
async fn follow(shared: &Shared, agent: &str) -> Result<(), String> {
    let Some(outside) = shared.borrow_mut().outside(agent) else {
        return Ok(());
    };
    let (outside, read) = tokio::task::spawn_blocking(move || {
        let read = outside.record().map(|path| outside.read(&path));
        (outside, read)
    })
    .await
    .map_err(|error| error.to_string())?;
    let Some(read) = read else { return Ok(()) };
    let (said, end) = read.map_err(|error| error.to_string())?;
    let mut host = shared.borrow_mut();
    // Something happened here meanwhile: it is looked at again next time.
    if host.outside(agent).as_ref() != Some(&outside) {
        return Ok(());
    }
    host.went_on(agent, said, end)
}

/// A live provider session owned by [`Host`], pairing its command channel with
/// the spawned `LocalSet` task and a monotonically increasing generation counter
/// so stale events after `drop_session` / respawn are ignored and dropping the
/// session immediately aborts any in-flight startup or turn.
struct LiveSession {
    experiments: crate::experiments::LiveExperiments,
    commands: UnboundedSender<Command>,
    session_commands: Option<Value>,
    task: tokio::task::JoinHandle<()>,
    generation: u64,
}

// The displayed prediction and any request still in flight refer to the
// same turn. Invalidate both when the conversation changes.
fn clear_prediction(record: &mut Value, live: Option<&LiveSession>) {
    record["promptSuggestion"] = Value::Null;
    if let Some(live) = live {
        live.experiments.awaiting_user.set(false);
    }
}

impl Drop for LiveSession {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct Host {
    pub home: PathBuf,
    pub state: State,
    pub events: broadcast::Sender<Arc<EventFrame>>,
    pub(crate) models: crate::models::watch::Watch,
    sessions: HashMap<String, LiveSession>,
    next_session_gen: u64,
    stopping: HashSet<String>,
    creating: HashSet<String>,
    background: HashMap<String, Value>,
    rewinds: HashMap<String, (Value, String, bool)>,
    pub restart: bool,
    commands: HashMap<(String, String), (Instant, Value)>,
    timelines: HashMap<String, Timeline>,
    timeline_lru: HashMap<String, u64>,
    timeline_tick: u64,
    watched_agents: HashMap<String, usize>,
    dirty_timelines: HashSet<String>,
    in_flight_timelines: HashSet<String>,
    timeline_io_gen: Cell<u64>,
    artifact_cache: HashMap<String, CachedAgentArtifacts>,
    persist_dirty_gen: Cell<u64>,
    persist_written_gen: Cell<u64>,
    persist_synced_gen: Cell<u64>,
    io_notify: Rc<Notify>,
    io_background_active: Cell<bool>,
    io_flusher_stop: Option<tokio::sync::watch::Sender<bool>>,
    io_flusher_task: Option<tokio::task::JoinHandle<()>>,
    io_lock: Arc<std::sync::Mutex<IoDiskState>>,
    checkout_watch_sem: Arc<Semaphore>,
    diff_watchers: HashMap<String, DiffWatcher>,
    pub terminals: crate::terminal::Terminals,
    pub probing: HashSet<String>,
    counted: HashSet<String>,
    stale: HashSet<String>,
    counting: HashSet<String>,
    behind: HashSet<String>,
    active_turns: HashMap<String, ActiveTurn>,
    pub push: crate::push::Pusher,
    pub(crate) inbox_retry: HashMap<String, (u32, Instant)>,
    pub(crate) pending_worker_spawns: HashMap<(String, Option<String>), usize>,
    pub(crate) settling_workers: HashSet<String>,
    pub(crate) worker_notify: Rc<Notify>,
    pub(crate) active_waiters: HashMap<String, usize>,
    compacted_agents: HashSet<String>,
    pub(crate) review_patches:
        std::collections::VecDeque<(String, String, crate::git::ReviewPatch)>,
    last_keepalive: Instant,
    pub(crate) worktree_sweep_running: bool,
    agent_meta_epoch: Cell<u64>,
    usage_meta: HashMap<String, CachedUsageMeta>,
}

struct CachedUsageMeta {
    epoch: u64,
    config_rev: crate::models::Revision,
    waiting: usize,
    orch_stats: Option<Value>,
    features: Option<Vec<Value>>,
    provider: Option<String>,
    cwd: Option<String>,
    feature_values: Value,
}

/// Keeps the workspaces' branch and uncommitted lines (`gitRuntime.
/// currentBranch`, `diffStat`) as the line under the composer shows them,
/// at Lody's pace: counted once a workspace is known (the service started,
/// or it is new) and when a turn in it begins or ends; nothing is polled.
/// An edit or a checkout made outside an agent shows at its next turn.
pub fn watch_checkouts(shared: &Shared) {
    let (due, sem): (Vec<(String, String)>, Arc<Semaphore>) = {
        let mut host = shared.borrow_mut();
        let open: Vec<(String, String)> = host
            .state
            .workspaces
            .iter()
            .filter(|(_, w)| w["archivedAt"].is_null())
            .filter_map(|(id, w)| {
                let dir = w["workspaceDirectory"]
                    .as_str()
                    .or(w["projectRootPath"].as_str())?;
                Some((id.clone(), dir.to_owned()))
            })
            .collect();
        let mut due = Vec::new();
        for (id, dir) in open {
            let new = !host.counted.contains(&id);
            if (new || host.stale.contains(&id)) && !host.counting.contains(&id) {
                host.stale.remove(&id);
                host.counted.insert(id.clone());
                host.counting.insert(id.clone());
                due.push((id, dir));
            }
        }
        (due, host.checkout_watch_sem.clone())
    };
    for (id, dir) in due {
        let shared = shared.clone();
        let sem = sem.clone();
        tokio::task::spawn_local(async move {
            let Ok(_permit) = sem.acquire_owned().await else {
                shared.borrow_mut().counting.remove(&id);
                return;
            };
            let summary = crate::git::summary(&dir).await;
            let mut host = shared.borrow_mut();
            host.counting.remove(&id);
            let Some((branch, added, removed)) = summary else {
                return;
            };
            let Some(record) = host.state.workspaces.get_mut(&id) else {
                return;
            };
            let stat = json!({"additions":added,"deletions":removed});
            let branch = (!branch.is_empty()).then_some(branch);
            if record["diffStat"] == stat
                && record["gitRuntime"]["currentBranch"].as_str() == branch.as_deref()
            {
                return;
            }
            record["diffStat"] = stat;
            if !record["gitRuntime"].is_object() {
                record["gitRuntime"] = json!({});
            }
            record["gitRuntime"]["currentBranch"] = json!(branch);
            let record = record.clone();
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":record}),
            );
        });
    }
}

pub fn start_background_flusher(shared: &Shared) {
    let (notify, mut stop_rx) = {
        let mut host = shared.borrow_mut();
        if host.io_flusher_task.is_some() {
            return;
        }
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        host.io_background_active.set(true);
        host.io_flusher_stop = Some(stop_tx);
        (host.io_notify.clone(), stop_rx)
    };
    let shared_task = shared.clone();
    let handle = tokio::task::spawn_local(async move {
        loop {
            tokio::select! {
                biased;
                _ = stop_rx.wait_for(|&stopped| stopped) => break,
                () = notify.notified() => {}
            }
            tokio::select! {
                biased;
                _ = stop_rx.wait_for(|&stopped| stopped) => break,
                () = tokio::time::sleep(IO_COALESCE_DELAY) => {}
            }
            if *stop_rx.borrow() {
                break;
            }
            let had_error = flush_pending_io(&shared_task).await;
            if had_error && !*stop_rx.borrow() {
                tokio::select! {
                    biased;
                    _ = stop_rx.wait_for(|&stopped| stopped) => break,
                    () = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
                if !*stop_rx.borrow() {
                    notify.notify_one();
                }
            }
        }
    });
    shared.borrow_mut().io_flusher_task = Some(handle);
}

fn flush_disk_batch(
    home: &Path,
    io_lock: &std::sync::Mutex<IoDiskState>,
    timeline_batches: Vec<(String, u64, crate::timeline::UnsavedLog)>,
    state_bytes: Option<Vec<u8>>,
    state_sync_only: bool,
    target_gen: u64,
) -> (
    Vec<(String, Vec<(u64, u64)>, TimelineFlushOutcome)>,
    StateFlushOutcome,
) {
    let mut disk = io_lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut tl_outcomes = Vec::with_capacity(timeline_batches.len());
    for (key, io_gen, batch) in timeline_batches {
        let outcome = if io_gen <= disk.effective_timeline_gen(&batch.path) {
            TimelineFlushOutcome::Superseded
        } else {
            match Timeline::append_log(&batch.path, &batch.bytes, true) {
                Ok(()) => {
                    disk.record_timeline_gen(batch.path, io_gen);
                    TimelineFlushOutcome::Written
                }
                Err(error) => {
                    eprintln!("Flushing timeline {}: {error}", batch.path.display());
                    TimelineFlushOutcome::Failed
                }
            }
        };
        tl_outcomes.push((key, batch.rows, outcome));
    }
    let state_outcome = if let Some(bytes) = state_bytes {
        if target_gen > disk.written_gen {
            match crate::state::write(home, "state.json", &bytes) {
                Ok(()) => {
                    disk.written_gen = target_gen;
                    disk.synced_gen = disk.synced_gen.max(target_gen);
                    StateFlushOutcome::WrittenAndSynced(target_gen)
                }
                Err(error) => {
                    eprintln!("Flushing state.json: {error}");
                    StateFlushOutcome::Failed
                }
            }
        } else if disk.synced_gen < disk.written_gen {
            match crate::state::sync_file(&home.join("state.json")) {
                Ok(()) => {
                    let synced = disk.written_gen;
                    disk.synced_gen = synced;
                    StateFlushOutcome::Synced(synced)
                }
                Err(error) => {
                    eprintln!("Syncing state.json: {error}");
                    StateFlushOutcome::Failed
                }
            }
        } else {
            StateFlushOutcome::Synced(disk.synced_gen)
        }
    } else if state_sync_only {
        if disk.synced_gen < disk.written_gen {
            match crate::state::sync_file(&home.join("state.json")) {
                Ok(()) => {
                    let synced = disk.written_gen;
                    disk.synced_gen = synced;
                    StateFlushOutcome::Synced(synced)
                }
                Err(error) => {
                    eprintln!("Syncing state.json: {error}");
                    StateFlushOutcome::Failed
                }
            }
        } else {
            StateFlushOutcome::Synced(disk.synced_gen)
        }
    } else {
        StateFlushOutcome::None
    };
    (tl_outcomes, state_outcome)
}

async fn flush_pending_io(shared: &Shared) -> bool {
    let (
        home,
        io_lock,
        timeline_batches,
        in_flight_keys,
        state_bytes,
        state_sync_only,
        target_gen,
        serialize_failed,
    ) = {
        let mut host = shared.borrow_mut();
        let dirty_keys: Vec<String> = host.dirty_timelines.drain().collect();
        let mut timeline_batches = Vec::new();
        let mut in_flight_keys = Vec::new();
        for key in dirty_keys {
            if let Some(batch) = host
                .timelines
                .get(&key)
                .and_then(Timeline::snapshot_unsaved_log)
            {
                let io_gen = host.timeline_io_gen.get().wrapping_add(1);
                host.timeline_io_gen.set(io_gen);
                host.in_flight_timelines.insert(key.clone());
                in_flight_keys.push(key.clone());
                timeline_batches.push((key, io_gen, batch));
            }
        }
        let dirty_gen = host.persist_dirty_gen.get();
        let written_gen = host.persist_written_gen.get();
        let synced_gen = host.persist_synced_gen.get();
        let (state_bytes, state_sync_only, serialize_failed) = if dirty_gen > written_gen {
            match serde_json::to_vec(&host.state) {
                Ok(bytes) => (Some(bytes), false, false),
                Err(error) => {
                    eprintln!("Serializing state: {error}");
                    (None, false, true)
                }
            }
        } else if dirty_gen > synced_gen {
            (None, true, false)
        } else {
            (None, false, false)
        };
        if timeline_batches.is_empty() && state_bytes.is_none() && !state_sync_only {
            return serialize_failed;
        }
        (
            host.home.clone(),
            host.io_lock.clone(),
            timeline_batches,
            in_flight_keys,
            state_bytes,
            state_sync_only,
            dirty_gen,
            serialize_failed,
        )
    };
    let result = tokio::task::spawn_blocking(move || {
        flush_disk_batch(
            &home,
            &io_lock,
            timeline_batches,
            state_bytes,
            state_sync_only,
            target_gen,
        )
    })
    .await;
    let mut host = shared.borrow_mut();
    let mut had_error = serialize_failed;
    let had_timelines = !in_flight_keys.is_empty();
    match result {
        Ok((tl_outcomes, state_outcome)) => {
            for (key, rows, outcome) in tl_outcomes {
                host.in_flight_timelines.remove(&key);
                match outcome {
                    TimelineFlushOutcome::Written => {
                        if let Some(tl) = host.timelines.get_mut(&key) {
                            tl.ack_saved(&rows);
                        }
                    }
                    TimelineFlushOutcome::Superseded => {}
                    TimelineFlushOutcome::Failed => {
                        had_error = true;
                        if host.timelines.contains_key(&key) {
                            host.dirty_timelines.insert(key);
                        }
                    }
                }
            }
            match state_outcome {
                StateFlushOutcome::WrittenAndSynced(io_gen) => {
                    if host.persist_written_gen.get() < io_gen {
                        host.persist_written_gen.set(io_gen);
                    }
                    if host.persist_synced_gen.get() < io_gen {
                        host.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Synced(io_gen) => {
                    if host.persist_synced_gen.get() < io_gen {
                        host.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Failed => {
                    had_error = true;
                }
                StateFlushOutcome::None => {}
            }
        }
        Err(_) => {
            had_error = true;
            for key in in_flight_keys {
                host.in_flight_timelines.remove(&key);
                if host.timelines.contains_key(&key) {
                    host.dirty_timelines.insert(key);
                }
            }
        }
    }
    if had_timelines {
        host.evict_idle_timelines("");
    }
    had_error
}

pub async fn flush_all_on_shutdown(shared: &Shared) {
    let flusher = {
        let mut host = shared.borrow_mut();
        host.io_background_active.set(false);
        if let Some(stop_tx) = host.io_flusher_stop.take() {
            let _ = stop_tx.send(true);
        }
        host.io_flusher_task.take()
    };
    if let Some(handle) = flusher {
        let _ = handle.await;
    }
    let (home, io_lock, timeline_batches, in_flight_keys, state_bytes, sync_only, target_gen) = {
        let mut host = shared.borrow_mut();
        host.dirty_timelines.clear();
        let mut timeline_batches = Vec::new();
        let mut in_flight_keys = Vec::new();
        let keys: Vec<String> = host.timelines.keys().cloned().collect();
        for key in keys {
            if let Some(batch) = host
                .timelines
                .get(&key)
                .and_then(Timeline::snapshot_unsaved_log)
            {
                let io_gen = host.timeline_io_gen.get().wrapping_add(1);
                host.timeline_io_gen.set(io_gen);
                host.in_flight_timelines.insert(key.clone());
                in_flight_keys.push(key.clone());
                timeline_batches.push((key, io_gen, batch));
            }
        }
        let dirty_gen = host.persist_dirty_gen.get();
        let written_gen = host.persist_written_gen.get();
        let synced_gen = host.persist_synced_gen.get();
        let (state_bytes, sync_only) = if dirty_gen > written_gen {
            (serde_json::to_vec(&host.state).ok(), false)
        } else if dirty_gen > synced_gen {
            (None, true)
        } else {
            (None, false)
        };
        if timeline_batches.is_empty() && state_bytes.is_none() && !sync_only {
            return;
        }
        (
            host.home.clone(),
            host.io_lock.clone(),
            timeline_batches,
            in_flight_keys,
            state_bytes,
            sync_only,
            dirty_gen,
        )
    };
    let result = tokio::task::spawn_blocking(move || {
        flush_disk_batch(
            &home,
            &io_lock,
            timeline_batches,
            state_bytes,
            sync_only,
            target_gen,
        )
    })
    .await;
    let mut host = shared.borrow_mut();
    match result {
        Ok((tl_outcomes, state_outcome)) => {
            for (key, rows, outcome) in tl_outcomes {
                host.in_flight_timelines.remove(&key);
                if matches!(outcome, TimelineFlushOutcome::Written)
                    && let Some(tl) = host.timelines.get_mut(&key)
                {
                    tl.ack_saved(&rows);
                }
            }
            match state_outcome {
                StateFlushOutcome::WrittenAndSynced(io_gen) => {
                    if host.persist_written_gen.get() < io_gen {
                        host.persist_written_gen.set(io_gen);
                    }
                    if host.persist_synced_gen.get() < io_gen {
                        host.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Synced(io_gen) => {
                    if host.persist_synced_gen.get() < io_gen {
                        host.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Failed | StateFlushOutcome::None => {}
            }
        }
        Err(_) => {
            for key in in_flight_keys {
                host.in_flight_timelines.remove(&key);
            }
        }
    }
}

pub fn watch_diff(
    shared: &Shared,
    cwd: &str,
    initial_digest: Option<Vec<u8>>,
) -> broadcast::Receiver<Utf8Bytes> {
    let mut host = shared.borrow_mut();
    if let Some(watcher) = host.diff_watchers.get_mut(cwd) {
        watcher.subscribers += 1;
        return watcher.tx.subscribe();
    }
    let (tx, rx) = broadcast::channel(16);
    let cwd_owned = cwd.to_owned();
    let tx_task = tx.clone();
    let task = tokio::task::spawn_local(async move {
        let mut last_digest = initial_digest;
        let mut refresh = tokio::time::interval(Duration::from_secs(3));
        refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        refresh.tick().await;
        loop {
            refresh.tick().await;
            let Ok(digest) = crate::git::diff_digest(&cwd_owned).await else {
                continue;
            };
            if last_digest.as_deref() == Some(digest.as_slice()) {
                continue;
            }
            let Ok(payload) =
                crate::git::execute("subscribe_checkout_diff_request", &cwd_owned, &Value::Null)
                    .await
            else {
                continue;
            };
            last_digest = Some(digest);
            let frame = Utf8Bytes::from(envelope("checkout_diff_update", payload).to_string());
            let _ = tx_task.send(frame);
        }
    });
    host.diff_watchers.insert(
        cwd.to_owned(),
        DiffWatcher {
            subscribers: 1,
            tx,
            task,
        },
    );
    rx
}

pub fn unwatch_diff(shared: &Shared, cwd: &str) {
    let mut host = shared.borrow_mut();
    let remove = if let Some(watcher) = host.diff_watchers.get_mut(cwd) {
        watcher.subscribers = watcher.subscribers.saturating_sub(1);
        watcher.subscribers == 0
    } else {
        false
    };
    if remove && let Some(watcher) = host.diff_watchers.remove(cwd) {
        watcher.task.abort();
    }
}

struct ArtifactJob {
    id: String,
    cwd: String,
    since: Option<i64>,
    cuts: u64,
    timeline_rev: Option<(u64, usize)>,
    timeline_stamp: FileStamp,
    transcript_stamp: Option<FileStamp>,
    candidates: Option<Vec<(String, &'static str)>>,
    timeline_path: PathBuf,
    transcript_path: Option<PathBuf>,
    family: Option<&'static str>,
    settings: Value,
    session: Option<String>,
}

pub(crate) async fn artifacts_request_async(
    shared: &Shared,
    request: &Value,
) -> Result<Value, String> {
    let scope = request["scope"].clone();
    let is_all = scope == "all";
    let agent_opt = if is_all {
        None
    } else {
        Some(text(request, "agentId")?.to_owned())
    };
    let jobs: Vec<ArtifactJob> = {
        let host = shared.borrow();
        let (mut agents, limit) = if is_all {
            let list: Vec<(String, Value)> = host
                .state
                .agents
                .iter()
                .filter(|(_, a)| a["archivedAt"].is_null())
                .map(|(id, a)| (id.clone(), a.clone()))
                .collect();
            (list, 150usize)
        } else {
            let agent = agent_opt.as_deref().unwrap_or_default();
            (host.artifact_agents(agent, scope == "project")?, 60usize)
        };
        agents.sort_by(|a, b| b.1["updatedAt"].as_str().cmp(&a.1["updatedAt"].as_str()));
        agents.truncate(limit);
        let mut config_cache: Option<Value> = None;
        let mut jobs = Vec::with_capacity(agents.len());
        for (id, record) in agents {
            if id.is_empty()
                || !id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            {
                continue;
            }
            let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
            let since = record["createdAt"]
                .as_str()
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .map(|at| at.timestamp_millis());
            let (cuts, timeline_rev, timeline_stamp, transcript_path, transcript_stamp) =
                host.artifact_revision(&id, &record, &mut config_cache);
            let cached_hit = host.artifact_cache.get(&id).and_then(|cached| {
                (cached.cuts == cuts
                    && cached.timeline_rev == timeline_rev
                    && cached.timeline_stamp == timeline_stamp
                    && cached.transcript_stamp == transcript_stamp
                    && cached.cwd == cwd
                    && cached.since == since)
                    .then(|| cached.candidates.clone())
            });
            let candidates = match cached_hit {
                Some(c) => Some(c),
                None => host
                    .timelines
                    .get(&id)
                    .map(|tl| crate::artifacts::candidates(tl.items())),
            };
            let (family, settings, session) = if candidates.is_none() {
                let sess = record
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let prov = record["provider"].as_str();
                if let (Some(prov), Some(sess)) = (prov, sess) {
                    let config = config_cache
                        .get_or_insert_with(|| crate::config::read(&host.home).unwrap_or_default());
                    let s = config["providers"][prov].clone();
                    let fam = provider::family(prov, &s);
                    (fam, s, Some(sess))
                } else {
                    (None, Value::Null, None)
                }
            } else {
                (None, Value::Null, None)
            };
            jobs.push(ArtifactJob {
                timeline_path: host.home.join("timelines").join(format!("{id}.jsonl")),
                id,
                cwd,
                since,
                cuts,
                timeline_rev,
                timeline_stamp,
                transcript_stamp,
                candidates,
                transcript_path,
                family,
                settings,
                session,
            });
        }
        jobs
    };

    let (artifacts, updates) = tokio::task::spawn_blocking(move || {
        let mut artifacts: Vec<Value> = Vec::new();
        let mut seen_paths: HashSet<String> = HashSet::new();
        let mut updates: Vec<(String, CachedAgentArtifacts)> = Vec::new();
        for job in jobs {
            let need_cache = job.candidates.is_none();
            let candidates = match job.candidates {
                Some(c) => c,
                None => {
                    let mut items = Timeline::read_items(&job.timeline_path).unwrap_or_default();
                    if items.is_empty()
                        && let (Some(family), Some(session)) = (job.family, job.session.as_deref())
                    {
                        items = match job.transcript_path {
                            Some(record_path) => crate::history::since(family, &record_path, 0)
                                .map(|(said, _)| said)
                                .unwrap_or_default(),
                            None => crate::history::read(family, &job.settings, session),
                        };
                    }
                    crate::artifacts::candidates(items.iter())
                }
            };
            for artifact in crate::artifacts::existing(&candidates, &job.cwd, job.since, &job.id) {
                if let Some(path) = artifact["path"].as_str()
                    && seen_paths.insert(path.to_owned())
                {
                    artifacts.push(artifact);
                }
            }
            if need_cache {
                updates.push((
                    job.id,
                    CachedAgentArtifacts {
                        cuts: job.cuts,
                        timeline_rev: job.timeline_rev,
                        timeline_stamp: job.timeline_stamp,
                        transcript_stamp: job.transcript_stamp,
                        cwd: job.cwd,
                        since: job.since,
                        candidates,
                    },
                ));
            }
        }
        artifacts.sort_by_key(|a| std::cmp::Reverse(a["modifiedAt"].as_i64().unwrap_or(0)));
        artifacts.truncate(300);
        (artifacts, updates)
    })
    .await
    .map_err(|error| error.to_string())?;

    if !updates.is_empty() {
        let mut host = shared.borrow_mut();
        for (id, entry) in updates {
            if !host.state.agents.contains_key(&id) {
                continue;
            }
            if host.artifact_cache.len() >= MAX_ARTIFACT_CACHE
                && !host.artifact_cache.contains_key(&id)
            {
                host.artifact_cache.clear();
            }
            host.artifact_cache.insert(id, entry);
        }
    }

    if is_all {
        Ok(json!({"scope":"all","artifacts":artifacts}))
    } else {
        Ok(json!({"agentId":agent_opt.unwrap_or_default(),"scope":scope,"artifacts":artifacts}))
    }
}

impl Host {
    fn experiments_changed(&mut self, config: &Value) -> Result<(), String> {
        let habit_enabled = crate::habits::Settings::from_config(config).enabled;
        if !habit_enabled {
            crate::habits::cancel_all(&self.home);
        }
        let mut cleared = Vec::new();
        for (id, agent) in &mut self.state.agents {
            let mut agent_cleared = false;
            if !habit_enabled && crate::habits::clear_for_agent(&self.home, id, agent) {
                agent_cleared = true;
            }
            let live = self.sessions.get(id);
            if live.is_none() && !agent["promptSuggestion"].is_string() {
                if agent_cleared {
                    cleared.push(id.clone());
                }
                continue;
            }
            let Some(name) = agent["provider"].as_str() else {
                if agent_cleared {
                    cleared.push(id.clone());
                }
                continue;
            };
            let Some(family) = provider::family(name, &config["providers"][name]) else {
                if agent_cleared {
                    cleared.push(id.clone());
                }
                continue;
            };
            let next = crate::experiments::Experiments::for_agent(config, agent, family);
            if let Some(live) = live {
                let previous = live.experiments.settings.replace(next);
                // Only settings read at CLI startup need a fresh process.
                // Resume on the next safe turn, leaving work in flight alone.
                if previous.background_compaction != next.background_compaction
                    || (family == "claude" && previous.suggestions != next.suggestions)
                {
                    self.behind.insert(id.clone());
                }
            }
            if !next.suggestions {
                if agent["promptSuggestion"].is_string() {
                    agent_cleared = true;
                }
                clear_prediction(agent, live);
            }
            if agent_cleared {
                cleared.push(id.clone());
            }
        }
        if !cleared.is_empty() {
            self.persist().map_err(|error| error.to_string())?;
            self.update_agents(&cleared);
        }
        self.publish(
            "experiments_update",
            json!({"experiments":config["experiments"]}),
        );
        Ok(())
    }

    pub(crate) fn cli_changed(&mut self, provider: &str) {
        self.commands.retain(|(name, _), _| name != provider);
        for id in self.sessions.keys() {
            if self
                .state
                .agents
                .get(id)
                .is_some_and(|agent| agent["provider"] == provider)
            {
                self.behind.insert(id.clone());
            }
        }
    }

    /// A session has its provider's settings and the user's variables as
    /// they were when it started; those with nothing underway start again
    /// (going on with their conversation) with these at their next turn.
    pub fn restart_idle_sessions(&mut self) {
        let agents = &self.state.agents;
        let busy: HashSet<String> = self
            .sessions
            .keys()
            .filter(|agent| {
                agents
                    .get(*agent)
                    .is_some_and(|record| record["status"] == "running")
            })
            .cloned()
            .collect();
        self.sessions.retain(|agent, _| busy.contains(agent));
    }
}

pub fn envelope(kind: &str, payload: Value) -> Value {
    json!({"type":"session","message":{"type":kind,"payload":payload}})
}

/// A read of a file a conversation made, wherever it is (`artifactOf`: the
/// conversation; `cwd`: the file's folder, `path` its name): one file's
/// contents, and only when it is among that conversation's artifacts.
pub fn artifact_read(host: &mut Host, cwd: &str, request: &Value) -> bool {
    let (Some(agent), Some(name)) = (request["artifactOf"].as_str(), request["path"].as_str())
    else {
        return false;
    };
    let dir = std::path::Path::new(cwd);
    request["type"] == "file_explorer_request"
        && request["mode"] == "file"
        && dir.is_absolute()
        && std::path::Path::new(name)
            .file_name()
            .and_then(|n| n.to_str())
            == Some(name)
        && host.is_artifact(agent, &dir.join(name))
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}

fn now() -> Value {
    json!(chrono::Utc::now().to_rfc3339())
}

/// What is told a provider that keeps a list of its own threads
/// (Codex's app lists them, by name, and hides those archived).
#[derive(Clone)]
enum Told {
    Archived(bool),
    Named(String),
}

/// The agents archived, restored or renamed told to their providers,
/// where those keep such a list: in the background, as what is done here
/// does not wait on them.
fn tell_codex(host: &Host, agents: &[String], told: &Told) {
    let Ok(config) = crate::config::read(&host.home) else {
        return;
    };
    let mut threads = Vec::new();
    for agent in agents.iter().filter_map(|id| host.state.agents.get(id)) {
        let Some(provider) = agent["provider"].as_str() else {
            continue;
        };
        let settings = config["providers"][provider].clone();
        if provider::family(provider, &settings) != Some("codex") {
            continue;
        }
        let Some(thread) = agent
            .pointer("/persistence/sessionId")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            continue;
        };
        threads.push((settings, thread));
    }
    if threads.is_empty() {
        return;
    }
    let told = told.clone();
    // One after another: each starts a Codex to tell, and there may be many.
    tokio::task::spawn_local(async move {
        for (settings, thread) in threads {
            let done = match &told {
                Told::Archived(archived) => {
                    provider::codex::archive(&settings, &thread, *archived).await
                }
                Told::Named(name) => provider::codex::rename(&settings, &thread, name).await,
            };
            if let Err(error) = done {
                let what = match told {
                    Told::Archived(true) => "Archiving",
                    Told::Archived(false) => "Unarchiving",
                    Told::Named(_) => "Naming",
                };
                eprintln!("{what} Codex thread {thread}: {error}");
            }
        }
    });
}

/// What a workspace's agents add up to, the most pressing first.
fn standing<'a>(agents: impl Iterator<Item = &'a Value> + Clone) -> &'static str {
    let any = |test: fn(&Value) -> bool| agents.clone().any(test);
    if any(|agent| {
        agent["pendingPermissions"]
            .as_array()
            .is_some_and(|asked| !asked.is_empty())
    }) {
        "needs_input"
    } else if any(|agent| agent["status"] == "running") {
        "running"
    } else if any(|agent| {
        agent["status"] == "error"
            && agent["requiresAttention"] == true
            && !agent["continueAt"].is_string()
    }) {
        "failed"
    } else if any(|agent| agent["continueAt"].is_string()) {
        // Stopped by the plan's usage limit: it goes on by itself once that lifts.
        "waiting"
    } else if any(|agent| agent["requiresAttention"] == true) {
        "attention"
    } else {
        "done"
    }
}

impl Host {
    /// A host over `state` as it was saved: nothing in it is running
    /// (whatever was, its process went with the service that ran it),
    /// and each agent has the modes its provider gives.
    pub fn new(home: PathBuf, mut state: State) -> io::Result<Self> {
        state.reconcile();
        let config = crate::config::read(&home)?;
        let mut interrupted_deliveries: Vec<(String, Value)> = Vec::new();
        let mut legacy_peer_deliveries: Vec<(String, Value)> = Vec::new();
        for (agent_id, agent) in state.agents.iter_mut() {
            let legacy_inbox = agent
                .as_object_mut()
                .and_then(|record| record.remove("peerInbox"));
            if let Some(items) = legacy_inbox.as_ref().and_then(Value::as_array).cloned() {
                for item in items {
                    if let (Some(from), Some(text)) = (item["from"].as_str(), item["text"].as_str())
                    {
                        legacy_peer_deliveries.push((
                            agent_id.clone(),
                            json!({
                                "kind": "peer",
                                "from": from,
                                "text": text,
                                "at": now(),
                            }),
                        ));
                    }
                }
            }
            crate::orchestration::execution::ensure(agent);
            if let Some(route) = crate::orchestration::execution::return_route(agent) {
                crate::orchestration::execution::set_return_route(
                    agent,
                    &route.to,
                    &route.message_id,
                );
            }
            if let Some(record) = agent.as_object_mut() {
                record.remove("peerReturn");
            }
            let cut_short = agent["status"] == "running" || agent["status"] == "initializing";
            let is_active_notifying = cut_short
                && agent["archivedAt"].is_null()
                && crate::orchestration::is_notifying_worker(agent);
            if cut_short {
                let restart_failure = crate::provider::Outcome::failed(
                    "The Aries service restarted while this agent was running",
                );
                if is_active_notifying {
                    agent["status"] = json!("error");
                    agent["requiresAttention"] = json!(true);
                    agent["attentionReason"] = json!("error");
                    crate::orchestration::execution::finish_turn(agent, &restart_failure, None);
                    if let Some(parent_id) = agent
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        interrupted_deliveries.push((
                            parent_id,
                            json!({
                                "id": id(),
                                "workerId": agent_id,
                                "provider": agent["provider"],
                                "model": agent["model"],
                                "role": agent.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
                                "label": agent.pointer("/lineage/label").cloned().unwrap_or_else(|| agent["title"].clone()),
                                "isolation": agent.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
                                "wakeGroupId": agent.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
                                "worktreeBranch": agent.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
                                "status": "failed",
                                "error": "The Aries service restarted while this worker was running",
                                "reply": "",
                                "at": now(),
                            }),
                        ));
                    }
                } else {
                    agent["status"] = json!("idle");
                    crate::orchestration::execution::finish_turn(agent, &restart_failure, None);
                }
            }
            if let Some(lineage) = agent["lineage"].as_object_mut() {
                // A worker may have been persisted after entering settlement
                // and before its diff/artifact delivery reached the parent.
                // Keep the marker so the orchestration reconciler can replay
                // the standard settlement path after a daemon restart.
                lineage.remove("cleaning");
            }
            if let Some(obj) = agent.as_object_mut() {
                obj.remove("turnStartedAt");
                obj.remove("timeoutBaseAt");
            }
            agent["pendingPermissions"] = json!([]);
            let provider = agent["provider"].as_str().unwrap_or_default();
            if let Some(family) = provider::family(provider, &config["providers"][provider]) {
                let wanted = agent["currentModeId"]
                    .as_str()
                    .or(agent.pointer("/config/modeId").and_then(Value::as_str));
                agent["currentModeId"] = json!(provider::mode(family, wanted));
                agent["availableModes"] = provider::modes(family);
                // The turn ended with the service. Codex's record has its
                // message under an id of its own: only the time says it is
                // of that turn, and not said outside Aries (`Outside`).
                if cut_short && family == "codex" {
                    agent["updatedAt"] = now();
                }
            }
        }
        crate::orchestration::operation::fail_active_operations_on_restart(&mut state);
        state.inbox.retain(|parent_id, items| {
            !items.is_empty()
                && state
                    .agents
                    .get(parent_id)
                    .is_some_and(|parent| parent["archivedAt"].is_null())
        });
        for (parent_id, delivery) in interrupted_deliveries {
            if state
                .agents
                .get(&parent_id)
                .is_some_and(|parent| parent["archivedAt"].is_null())
            {
                let queue = state.inbox.entry(parent_id).or_default();
                queue.push(delivery);
                if queue.len() > crate::orchestration::MAX_INBOX_PER_PARENT {
                    let excess = queue.len() - crate::orchestration::MAX_INBOX_PER_PARENT;
                    queue.drain(0..excess);
                }
            }
        }
        for (parent_id, delivery) in legacy_peer_deliveries {
            if state
                .agents
                .get(&parent_id)
                .is_some_and(|parent| parent["archivedAt"].is_null())
            {
                state.inbox.entry(parent_id).or_default().push(delivery);
            }
        }
        let home_for_push = home.clone();
        let mut host = Self {
            models: crate::models::watch::Watch::new(&home),
            home,
            state,
            events: broadcast::channel(4096).0,
            sessions: HashMap::new(),
            next_session_gen: 0,
            stopping: HashSet::new(),
            creating: HashSet::new(),
            commands: HashMap::new(),
            background: HashMap::new(),
            rewinds: HashMap::new(),
            restart: false,
            timelines: HashMap::new(),
            timeline_lru: HashMap::new(),
            timeline_tick: 0,
            watched_agents: HashMap::new(),
            dirty_timelines: HashSet::new(),
            in_flight_timelines: HashSet::new(),
            timeline_io_gen: Cell::new(0),
            artifact_cache: HashMap::new(),
            persist_dirty_gen: Cell::new(0),
            persist_written_gen: Cell::new(0),
            persist_synced_gen: Cell::new(0),
            io_notify: Rc::new(Notify::new()),
            io_background_active: Cell::new(false),
            io_flusher_stop: None,
            io_flusher_task: None,
            io_lock: Arc::new(std::sync::Mutex::new(IoDiskState::default())),
            checkout_watch_sem: Arc::new(Semaphore::new(CHECKOUT_WATCH_CONCURRENCY)),
            diff_watchers: HashMap::new(),
            terminals: Default::default(),
            probing: HashSet::new(),
            counted: HashSet::new(),
            stale: HashSet::new(),
            counting: HashSet::new(),
            behind: HashSet::new(),
            active_turns: HashMap::new(),
            push: crate::push::Pusher::new(home_for_push),
            inbox_retry: HashMap::new(),
            pending_worker_spawns: HashMap::new(),
            settling_workers: HashSet::new(),
            worker_notify: Rc::new(Notify::new()),
            active_waiters: HashMap::new(),
            compacted_agents: HashSet::new(),
            review_patches: Default::default(),
            last_keepalive: Instant::now(),
            worktree_sweep_running: false,
            agent_meta_epoch: std::cell::Cell::new(0),
            usage_meta: HashMap::new(),
        };
        // A run the last service left underway ended with it: it would
        // count as at work for good, and its automation start nothing.
        // What caused it was not dealt with: its event is forgotten, so
        // the automation's next look starts it again (a probe says again
        // what is still there). A service that starts again for an
        // update would else drop whatever it was in the middle of.
        let mut again = Vec::new();
        for (schedule, runs) in &mut host.state.runs {
            for run in runs {
                if run["status"] == "running" {
                    run["status"] = json!("failed");
                    run["error"] = json!("The service stopped while it ran");
                    run["endedAt"] = now();
                    if let Some(event) = run["event"]["id"].as_str() {
                        again.push((schedule.clone(), event.to_owned()));
                    }
                }
            }
        }
        for (schedule, event) in again {
            if let Some(seen) = host.state.seen.get_mut(&schedule) {
                seen.retain(|known| *known != event);
            }
        }
        for started in host.state.subagents.values_mut().flatten() {
            if started["status"] == "running" {
                started["status"] = json!("canceled");
            }
        }
        // A project added before its folder's workspace came with it has
        // none: it gets one now, as one added today does.
        let bare: Vec<Value> = host
            .state
            .projects
            .values()
            .filter(|project| {
                project["archivedAt"].is_null()
                    && !host
                        .state
                        .workspaces
                        .values()
                        .any(|workspace| workspace["projectId"] == project["projectId"])
            })
            .cloned()
            .collect();
        for project in bare {
            host.state.workspace(&project);
        }
        for (agent, rows) in std::mem::take(&mut host.state.history) {
            if rows.is_empty() || !host.state.agents.contains_key(&agent) {
                continue;
            }
            let populated = {
                let timeline = host.timeline(&agent).map_err(io::Error::other)?;
                if timeline.page(&agent, &json!({"limit":1}))["entries"] == json!([]) {
                    for row in &rows {
                        timeline.push(row);
                    }
                    true
                } else {
                    false
                }
            };
            if populated {
                let timeline = host.timelines.get_mut(&agent).unwrap();
                save_timeline_with(&host.io_lock, &host.timeline_io_gen, timeline)?;
            }
        }
        host.persist()?;
        Ok(host)
    }

    pub(crate) fn persist(&self) -> io::Result<()> {
        self.agent_meta_epoch
            .set(self.agent_meta_epoch.get().wrapping_add(1));
        let target_gen = self.persist_dirty_gen.get().wrapping_add(1);
        self.persist_dirty_gen.set(target_gen);
        let bytes = serde_json::to_vec(&self.state)?;
        let write_res = {
            let mut disk = self.io_lock.lock().unwrap_or_else(|p| p.into_inner());
            if target_gen > disk.written_gen {
                let res = crate::state::write_atomic_nosync(&self.home, "state.json", &bytes);
                if res.is_ok() {
                    disk.written_gen = target_gen;
                }
                res
            } else {
                Ok(())
            }
        };
        if write_res.is_ok() && self.persist_written_gen.get() < target_gen {
            self.persist_written_gen.set(target_gen);
        }
        if self.io_background_active.get() {
            self.io_notify.notify_one();
        }
        write_res
    }

    pub(crate) fn persist_coalesced(&self) -> io::Result<()> {
        self.agent_meta_epoch
            .set(self.agent_meta_epoch.get().wrapping_add(1));
        let target_gen = self.persist_dirty_gen.get().wrapping_add(1);
        self.persist_dirty_gen.set(target_gen);
        if self.io_background_active.get() {
            self.io_notify.notify_one();
            return Ok(());
        }
        let bytes = serde_json::to_vec(&self.state)?;
        let write_res = {
            let mut disk = self.io_lock.lock().unwrap_or_else(|p| p.into_inner());
            if target_gen > disk.written_gen {
                let res = crate::state::write_atomic_nosync(&self.home, "state.json", &bytes);
                if res.is_ok() {
                    disk.written_gen = target_gen;
                }
                res
            } else {
                Ok(())
            }
        };
        if write_res.is_ok() && self.persist_written_gen.get() < target_gen {
            self.persist_written_gen.set(target_gen);
        }
        write_res
    }

    fn load_timeline_locked(&self, path: PathBuf) -> io::Result<Timeline> {
        let _disk = self.io_lock.lock().unwrap_or_else(|p| p.into_inner());
        Timeline::load(path)
    }

    pub(crate) fn watch_agents(&mut self, ids: &[String]) {
        for id in ids {
            *self.watched_agents.entry(id.clone()).or_insert(0) += 1;
        }
    }

    pub(crate) fn unwatch_agents(&mut self, ids: &[String]) {
        for id in ids {
            if let Some(count) = self.watched_agents.get_mut(id) {
                if *count <= 1 {
                    self.watched_agents.remove(id);
                } else {
                    *count -= 1;
                }
            }
        }
    }

    fn touch_timeline(&mut self, key: &str) {
        self.timeline_tick = self.timeline_tick.wrapping_add(1);
        self.timeline_lru.insert(key.to_owned(), self.timeline_tick);
    }

    fn is_timeline_pinned(&self, key: &str) -> bool {
        if self.in_flight_timelines.contains(key) {
            return true;
        }
        let owner = key.split('/').next().unwrap_or(key);
        self.sessions.contains_key(owner)
            || self.active_turns.contains_key(owner)
            || self.watched_agents.contains_key(owner)
            || self.state.agents.get(owner).is_some_and(|agent| {
                matches!(agent["status"].as_str(), Some("running" | "initializing"))
            })
    }

    fn evict_idle_timelines(&mut self, keep_key: &str) {
        let mut failed: HashSet<String> = HashSet::new();
        while self.timelines.len() > MAX_WARM_TIMELINES {
            let victim = self
                .timelines
                .keys()
                .filter(|key| {
                    key.as_str() != keep_key
                        && !failed.contains(key.as_str())
                        && !self.is_timeline_pinned(key)
                })
                .min_by_key(|key| self.timeline_lru.get(*key).copied().unwrap_or(0))
                .cloned();
            let Some(victim) = victim else {
                break;
            };
            let save_err = if let Some(tl) = self.timelines.get_mut(&victim)
                && tl.has_unsaved()
            {
                save_timeline_with(&self.io_lock, &self.timeline_io_gen, tl).err()
            } else {
                None
            };
            if let Some(error) = save_err {
                eprintln!("Saving timeline {victim} before eviction: {error}");
                self.dirty_timelines.insert(victim.clone());
                failed.insert(victim);
                continue;
            }
            self.dirty_timelines.remove(&victim);
            self.timelines.remove(&victim);
            self.timeline_lru.remove(&victim);
        }
    }

    fn insert_timeline(&mut self, key: String, timeline: Timeline) {
        self.timelines.insert(key.clone(), timeline);
        self.touch_timeline(&key);
        self.evict_idle_timelines(&key);
    }

    pub(crate) fn publish(&self, kind: &str, payload: Value) {
        if self.events.receiver_count() == 0 {
            return;
        }
        let _ = self
            .events
            .send(EventFrame::new(&self.state, kind, payload));
    }

    pub(crate) fn notify_worker_waiters(&self) {
        self.worker_notify.notify_waiters();
    }

    pub(crate) fn has_live_session(&self, id: &str) -> bool {
        self.sessions.contains_key(id)
    }

    /// Archives an active workspace along with its active agents and unpromoted
    /// child workers, persists state, and publishes updates. Returns the
    /// archived workspace record and any archived child worker ids.
    pub(crate) fn archive_workspace_now(&mut self, id: &str) -> Option<(Value, Vec<String>)> {
        let workspace = self.state.workspaces.get_mut(id)?;
        if !workspace["archivedAt"].is_null() {
            return None;
        }
        let at = now();
        workspace["archivedAt"] = at.clone();
        let workspace = workspace.clone();
        let ids = HashSet::from([id.to_owned()]);
        let (changed, children) = archive_workspace_agents(self, &ids, &at);
        if self.persist().is_err() {
            return None;
        }
        tell_codex(self, &changed, &Told::Archived(true));
        self.update_agents(&changed);
        self.publish("workspace_update", json!({"kind":"remove","id":id}));
        Some((workspace, children))
    }

    pub(crate) fn drop_session(&mut self, agent: &str) {
        self.review_patches.retain(|(worker, ..)| worker != agent);
        if let Some(session) = self.sessions.remove(agent) {
            session.task.abort();
        }
        if let Some(active) = self.active_turns.remove(agent)
            && let Some(wake) = active.wake
        {
            wake.notify_one();
        }
    }

    pub(crate) fn mark_workspace_stale(&mut self, workspace: &str) {
        self.stale.insert(workspace.to_owned());
    }

    /// Stops one running agent. Returns `true` when it had to be force-finished
    /// synchronously (so the caller should invoke `orchestration::on_finished`
    /// once the `Host` borrow is released).
    pub(crate) fn cancel_single(&mut self, agent: &str) -> bool {
        if self
            .active_turns
            .get(agent)
            .is_some_and(|active| active.recovering)
        {
            if let Some(active) = self.active_turns.remove(agent)
                && let Some(wake) = active.wake
            {
                wake.notify_one();
            }
            self.finished(agent, &Outcome::Canceled);
            return true;
        }
        if self.state.agents.get(agent).is_some_and(|record| {
            matches!(record["status"].as_str(), Some("running" | "initializing"))
        }) {
            let told = !self.stopping.contains(agent)
                && self
                    .sessions
                    .get(agent)
                    .is_some_and(|session| session.commands.send(Command::Interrupt).is_ok());
            if told {
                self.stopping.insert(agent.to_owned());
            } else {
                self.drop_session(agent);
                self.finished(agent, &Outcome::Canceled);
                return true;
            }
        }
        false
    }

    pub(crate) fn keepalive_waiting_parents(&mut self) {
        if self.last_keepalive.elapsed() < Duration::from_secs(60) {
            return;
        }
        self.last_keepalive = Instant::now();
        let index = crate::orchestration::AgentIndex::build(&self.state);
        let waiting: Vec<String> = self
            .sessions
            .keys()
            .filter(|id| {
                self.state.agents.get(*id).is_some_and(|agent| {
                    agent["archivedAt"].is_null()
                        && agent["status"] != "running"
                        && index.has_active_notifying_subtree(&self.state, id)
                })
            })
            .cloned()
            .collect();
        for id in waiting {
            if let Some(session) = self.sessions.get(&id) {
                let _ = session.commands.send(Command::KeepAlive);
            }
        }
    }

    fn artifact_agents(
        &self,
        agent: &str,
        project_scope: bool,
    ) -> Result<Vec<(String, Value)>, String> {
        let record = self
            .state
            .agents
            .get(agent)
            .ok_or("Unknown conversation")?
            .clone();
        let project = record["workspaceId"]
            .as_str()
            .and_then(|ws| self.state.workspaces.get(ws))
            .and_then(|ws| ws["projectId"].as_str())
            .map(str::to_owned);
        let agents: Vec<(String, Value)> = if project_scope && project.is_some() {
            let workspaces: HashSet<&str> = self
                .state
                .workspaces
                .iter()
                .filter(|(_, ws)| ws["projectId"].as_str() == project.as_deref())
                .map(|(id, _)| id.as_str())
                .collect();
            self.state
                .agents
                .iter()
                .filter(|(_, a)| a["archivedAt"].is_null())
                .filter(|(_, a)| {
                    a["workspaceId"]
                        .as_str()
                        .is_some_and(|ws| workspaces.contains(ws))
                })
                .map(|(id, a)| (id.clone(), a.clone()))
                .collect()
        } else {
            vec![(agent.to_owned(), record)]
        };
        Ok(agents)
    }

    fn artifact_revision(
        &self,
        id: &str,
        record: &Value,
        config_cache: &mut Option<Value>,
    ) -> (
        u64,
        Option<(u64, usize)>,
        FileStamp,
        Option<PathBuf>,
        Option<FileStamp>,
    ) {
        let cuts = record["cuts"].as_u64().unwrap_or(0);
        if let Some(timeline) = self.timelines.get(id) {
            return (
                cuts,
                Some((timeline.seq(), timeline.rows_len())),
                FileStamp::default(),
                None,
                None,
            );
        }
        let path = self.home.join("timelines").join(format!("{id}.jsonl"));
        let timeline_stamp = FileStamp::read(&path);
        let mut transcript_path = None;
        let mut transcript_stamp = None;
        if (!timeline_stamp.exists || timeline_stamp.size == 0)
            && let Some(session) = record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
            && let Some(provider) = record["provider"].as_str()
        {
            let config = config_cache
                .get_or_insert_with(|| crate::config::read(&self.home).unwrap_or_default());
            let settings = &config["providers"][provider];
            if let Some(family) = provider::family(provider, settings)
                && let Some(record_path) = crate::history::record(family, settings, session)
            {
                transcript_stamp = Some(FileStamp::read(&record_path));
                transcript_path = Some(record_path);
            }
        }
        (
            cuts,
            None,
            timeline_stamp,
            transcript_path,
            transcript_stamp,
        )
    }

    fn ensure_agent_artifact_cache(
        &mut self,
        id: &str,
        record: &Value,
        config_cache: &mut Option<Value>,
    ) -> Option<&mut CachedAgentArtifacts> {
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return None;
        }
        let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
        let since = record["createdAt"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .map(|at| at.timestamp_millis());
        let (cuts, timeline_rev, timeline_stamp, transcript_path, transcript_stamp) =
            self.artifact_revision(id, record, config_cache);
        let hit = self.artifact_cache.get(id).is_some_and(|cached| {
            cached.cuts == cuts
                && cached.timeline_rev == timeline_rev
                && cached.timeline_stamp == timeline_stamp
                && cached.transcript_stamp == transcript_stamp
                && cached.cwd == cwd
                && cached.since == since
        });
        if !hit {
            let candidates = if let Some(timeline) = self.timelines.get(id) {
                crate::artifacts::candidates(timeline.items())
            } else {
                let path = self.home.join("timelines").join(format!("{id}.jsonl"));
                let mut items = Timeline::read_items(&path).unwrap_or_default();
                if items.is_empty()
                    && let Some(session) = record
                        .pointer("/persistence/sessionId")
                        .and_then(Value::as_str)
                    && let Some(provider) = record["provider"].as_str()
                {
                    let config = config_cache
                        .get_or_insert_with(|| crate::config::read(&self.home).unwrap_or_default());
                    let settings = &config["providers"][provider];
                    if let Some(family) = provider::family(provider, settings) {
                        items = match transcript_path {
                            Some(record_path) => crate::history::since(family, &record_path, 0)
                                .map(|(said, _)| said)
                                .unwrap_or_default(),
                            None => crate::history::read(family, settings, session),
                        };
                    }
                }
                crate::artifacts::candidates(items.iter())
            };
            if self.artifact_cache.len() >= MAX_ARTIFACT_CACHE
                && !self.artifact_cache.contains_key(id)
            {
                self.artifact_cache.clear();
            }
            self.artifact_cache.insert(
                id.to_owned(),
                CachedAgentArtifacts {
                    cuts,
                    timeline_rev,
                    timeline_stamp,
                    transcript_stamp,
                    cwd,
                    since,
                    candidates,
                },
            );
        }
        self.artifact_cache.get_mut(id)
    }

    fn agent_has_artifact(
        &mut self,
        id: &str,
        record: &Value,
        real: &Path,
        config_cache: &mut Option<Value>,
    ) -> bool {
        let Some(cached) = self.ensure_agent_artifact_cache(id, record, config_cache) else {
            return false;
        };
        !cached.candidates.is_empty()
            && crate::artifacts::matches_candidate(
                &cached.candidates,
                &cached.cwd,
                cached.since,
                real,
            )
    }

    pub fn artifacts(&mut self, agent: &str, project_scope: bool) -> Result<Vec<Value>, String> {
        let agents = self.artifact_agents(agent, project_scope)?;
        Ok(self.artifacts_of(agents, 60))
    }

    pub fn artifacts_all(&mut self) -> Vec<Value> {
        let agents = self
            .state
            .agents
            .iter()
            .filter(|(_, a)| a["archivedAt"].is_null())
            .map(|(id, a)| (id.clone(), a.clone()))
            .collect();
        self.artifacts_of(agents, 150)
    }

    fn artifacts_of(&mut self, mut agents: Vec<(String, Value)>, limit: usize) -> Vec<Value> {
        agents.sort_by(|a, b| b.1["updatedAt"].as_str().cmp(&a.1["updatedAt"].as_str()));
        agents.truncate(limit);
        let mut artifacts: Vec<Value> = Vec::new();
        let mut seen_paths: HashSet<String> = HashSet::new();
        let mut config_cache: Option<Value> = None;
        for (id, record) in agents {
            let Some(cached) = self.ensure_agent_artifact_cache(&id, &record, &mut config_cache)
            else {
                continue;
            };
            if cached.candidates.is_empty() {
                continue;
            }
            let found = cached.candidates.clone();
            let cwd = cached.cwd.clone();
            let since = cached.since;
            for artifact in crate::artifacts::existing(&found, &cwd, since, &id) {
                if let Some(path) = artifact["path"].as_str()
                    && seen_paths.insert(path.to_owned())
                {
                    artifacts.push(artifact);
                }
            }
        }
        artifacts.sort_by_key(|a| std::cmp::Reverse(a["modifiedAt"].as_i64().unwrap_or(0)));
        artifacts.truncate(300);
        artifacts
    }

    pub fn is_artifact(&mut self, agent: &str, path: &std::path::Path) -> bool {
        let Ok(real) = std::fs::canonicalize(path) else {
            return false;
        };
        let Some(record) = self.state.agents.get(agent).cloned() else {
            return false;
        };
        let mut config_cache: Option<Value> = None;
        if self.agent_has_artifact(agent, &record, &real, &mut config_cache) {
            return true;
        }
        let Ok(mut siblings) = self.artifact_agents(agent, true) else {
            return false;
        };
        siblings.sort_by(|a, b| b.1["updatedAt"].as_str().cmp(&a.1["updatedAt"].as_str()));
        siblings.truncate(60);
        for (id, rec) in siblings {
            if id == agent {
                continue;
            }
            if self.agent_has_artifact(&id, &rec, &real, &mut config_cache) {
                return true;
            }
        }
        false
    }

    pub(crate) fn timeline(&mut self, agent: &str) -> Result<&mut Timeline, String> {
        if !self.state.agents.contains_key(agent) {
            return Err("Unknown conversation".into());
        }
        if !self.timelines.contains_key(agent) {
            if agent.is_empty()
                || !agent
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            {
                return Err("Unknown conversation".into());
            }
            let path = self.home.join("timelines").join(format!("{agent}.jsonl"));
            let mut timeline = self
                .load_timeline_locked(path)
                .map_err(|error| error.to_string())?;
            let record = &self.state.agents[agent];
            if timeline.is_empty()
                && timeline.seq() == 0
                && let Some(session) = record
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                && let Some(provider) = record["provider"].as_str()
            {
                let config = crate::config::read(&self.home).map_err(|error| error.to_string())?;
                let settings = &config["providers"][provider];
                if let Some(family) = provider::family(provider, settings) {
                    let (said, end) = match crate::history::record(family, settings, session) {
                        Some(path) => crate::history::since(family, &path, 0).unwrap_or_default(),
                        None => (crate::history::read(family, settings, session), 0),
                    };
                    for item in &said {
                        timeline.push(item);
                    }
                    save_timeline_with(&self.io_lock, &self.timeline_io_gen, &mut timeline)
                        .map_err(|error| error.to_string())?;
                    if end > 0 && !said.is_empty() {
                        self.state.agents.get_mut(agent).unwrap()["readTo"] = json!(end);
                        self.persist().map_err(|error| error.to_string())?;
                    }
                }
            }
            if !self.sessions.contains_key(agent) {
                for item in timeline.unfinished("canceled") {
                    timeline.push(&item);
                }
                save_timeline_with(&self.io_lock, &self.timeline_io_gen, &mut timeline)
                    .map_err(|error| error.to_string())?;
            }
            self.insert_timeline(agent.to_owned(), timeline);
        } else {
            self.touch_timeline(agent);
        }
        Ok(self.timelines.get_mut(agent).unwrap())
    }

    /// How `agent` stands to its CLI's record. `None` when there is nothing
    /// to read of it: a turn is running here, it has no session yet, its CLI
    /// keeps no record read here, or it was never opened (its whole record
    /// is read when it is).
    fn outside(&mut self, agent: &str) -> Option<Outside> {
        let record = self.state.agents.get(agent)?;
        if record["status"] == "running" {
            return None;
        }
        let session = record
            .pointer("/persistence/sessionId")?
            .as_str()?
            .to_owned();
        let provider = record["provider"].as_str()?;
        let settings = crate::config::read(&self.home).ok()?["providers"][provider].clone();
        let family = provider::family(provider, &settings)
            .filter(|family| matches!(*family, "claude" | "codex"))?;
        let ended = chrono::DateTime::parse_from_rfc3339(record["updatedAt"].as_str()?).ok()?;
        let read_to = record["readTo"].as_u64().map(|end| end as usize);
        if !self.timelines.contains_key(agent)
            && !self
                .home
                .join("timelines")
                .join(format!("{agent}.jsonl"))
                .exists()
        {
            return None;
        }
        let known = self
            .timeline(agent)
            .ok()?
            .items()
            .filter(|item| item["type"] == "user_message")
            .filter_map(|item| item["messageId"].as_str().map(str::to_owned))
            .collect();
        Some(Outside {
            family,
            settings,
            session,
            read_to,
            ended,
            known,
        })
    }

    /// `said` outside Aries, the last of it at byte `end` of the record,
    /// goes after what is here, and clients are told.
    fn went_on(&mut self, agent: &str, said: Vec<Value>, end: usize) -> Result<(), String> {
        if said.is_empty() {
            return Ok(());
        }
        {
            let timeline = self.timeline(agent)?;
            for item in &said {
                timeline.push(item);
            }
        }
        let timeline = self.timelines.get_mut(agent).unwrap();
        save_timeline_with(&self.io_lock, &self.timeline_io_gen, timeline)
            .map_err(|error| error.to_string())?;
        self.dirty_timelines.remove(agent);
        self.behind.insert(agent.to_owned());
        let record = self.state.agents.get_mut(agent).ok_or("Unknown agent")?;
        record["readTo"] = json!(end);
        record["updatedAt"] = now();
        clear_prediction(record, self.sessions.get(agent));
        let _ = crate::habits::clear_for_agent(&self.home, agent, record);
        self.persist().map_err(|error| error.to_string())?;
        self.publish("agent.timeline.replacement", json!({"agentId":agent}));
        Ok(())
    }

    /// Before a message is sent from here: what was said outside Aries goes
    /// before it. Read at once, for messages to keep their order, and only
    /// when the record was written to since the last turn here.
    fn catch_up(&mut self, agent: &str) -> Result<(), String> {
        let Some(outside) = self.outside(agent) else {
            return Ok(());
        };
        let Some(path) = outside.record() else {
            return Ok(());
        };
        let meta = std::fs::metadata(&path).map_err(|error| error.to_string())?;
        let written = match outside.read_to {
            Some(end) => meta.len() > end as u64,
            None => meta.modified().is_ok_and(|at| {
                chrono::DateTime::<chrono::Utc>::from(at) > outside.ended + SETTLES
            }),
        };
        if !written {
            return Ok(());
        }
        let (said, end) = outside.read(&path).map_err(|error| error.to_string())?;
        self.went_on(agent, said, end)
    }

    fn subtimeline(&mut self, agent: &str, started: &str) -> Result<&mut Timeline, String> {
        let named = |id: &str| {
            !id.is_empty()
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        };
        if !self.state.agents.contains_key(agent) || !named(agent) || !named(started) {
            return Err("Unknown sub-agent".into());
        }
        let key = format!("{agent}/{started}");
        if !self.timelines.contains_key(&key) {
            let path = self
                .home
                .join("timelines")
                .join(format!("{agent}.subs"))
                .join(format!("{started}.jsonl"));
            let timeline = self
                .load_timeline_locked(path)
                .map_err(|error| error.to_string())?;
            self.insert_timeline(key.clone(), timeline);
        } else {
            self.touch_timeline(&key);
        }
        Ok(self.timelines.get_mut(&key).unwrap())
    }

    fn forget(&mut self, agents: &[String]) -> io::Result<()> {
        for agent in agents {
            let started = format!("{agent}/");
            self.state.agents.remove(agent);
            self.state.subagents.remove(agent);
            self.state.inbox.remove(agent);
            self.drop_session(agent);
            self.stopping.remove(agent);
            self.background.remove(agent);
            self.rewinds.remove(agent);
            self.behind.remove(agent);
            self.artifact_cache.remove(agent);
            self.timelines
                .retain(|key, _| key != agent && !key.starts_with(&started));
            self.timeline_lru
                .retain(|key, _| key != agent && !key.starts_with(&started));
            self.dirty_timelines
                .retain(|key| key != agent && !key.starts_with(&started));
        }
        self.state
            .creations
            .retain(|_, agent| !agents.contains(agent));
        // The files once nothing on record names them: cut short between
        // the two, what is left over is only files.
        self.persist()?;
        for agent in agents {
            for gone in [
                remove_timeline_with(&self.io_lock, &self.timeline_io_gen, &self.home, agent),
                crate::pictures::remove(&self.home, agent),
            ] {
                if let Err(error) = gone {
                    eprintln!("Deleting what was kept of {agent}: {error}");
                }
            }
        }
        Ok(())
    }

    /// Syncs any Antigravity Swarm workers recorded in on-disk `members.json`
    /// into `self.state.subagents` so reopened/restarted Swarm conversations
    /// expose their workers and `conversationId`s before a new turn begins.
    fn sync_antigravity_subagents_from_disk(&mut self, agent: &str) {
        let Some((provider, session, is_running)) =
            self.state.agents.get(agent).and_then(|record| {
                Some((
                    record["provider"].as_str()?.to_owned(),
                    record
                        .pointer("/persistence/sessionId")?
                        .as_str()?
                        .to_owned(),
                    record["status"].as_str() == Some("running"),
                ))
            })
        else {
            return;
        };
        let Ok(config) = crate::config::read(&self.home) else {
            return;
        };
        let settings = &config["providers"][&provider];
        if provider::family(&provider, settings) != Some("antigravity") {
            return;
        }
        let Some(roster) = crate::history::antigravity_swarm_roster(settings, &session) else {
            return;
        };
        let mut changed = false;
        let list = self.state.subagents.entry(agent.to_owned()).or_default();
        for member in roster.members {
            let expected_title = format!("@{}", member.name);
            let suffix = format!(":{}", member.name);
            let existing = list.iter_mut().find(|s| {
                s["conversationId"].as_str() == Some(member.conversation_id.as_str())
                    || s["title"]
                        .as_str()
                        .is_some_and(|t| t.eq_ignore_ascii_case(&expected_title))
                    || s["id"].as_str().is_some_and(|id| id.ends_with(&suffix))
            });
            let resolve_disk_state = || {
                let (transcript_state, transcript_model) =
                    crate::history::antigravity_transcript_tail_state(
                        settings,
                        &member.conversation_id,
                    );
                let model = member.model.clone().or(transcript_model);
                let status = if member.killed_or_stopped {
                    "canceled"
                } else if let Some(state) = transcript_state {
                    state
                } else if member.parked {
                    "completed"
                } else if member.working {
                    "running"
                } else {
                    "completed"
                };
                (status, model)
            };
            if let Some(entry) = existing {
                if entry["conversationId"]
                    .as_str()
                    .is_none_or(|s| s.is_empty())
                {
                    entry["conversationId"] = json!(member.conversation_id);
                    changed = true;
                }
                if entry["swarm"] != true {
                    entry["swarm"] = json!(true);
                    changed = true;
                }
                if let Some(title) = roster.title.as_deref()
                    && entry["swarmTitle"].as_str().is_none_or(|s| s.is_empty())
                {
                    entry["swarmTitle"] = json!(title);
                    changed = true;
                }
                if !is_running {
                    let (status, model) = resolve_disk_state();
                    if entry["status"].as_str() != Some(status) {
                        entry["status"] = json!(status);
                        changed = true;
                    }
                    if let Some(model) = model.as_deref()
                        && entry["model"].as_str().is_none_or(|s| s.is_empty())
                    {
                        entry["model"] = json!(model);
                        changed = true;
                    }
                } else {
                    if member.killed_or_stopped && entry["status"].as_str() != Some("canceled") {
                        entry["status"] = json!("canceled");
                        changed = true;
                    }
                    if let Some(model) = member.model.as_deref()
                        && entry["model"].as_str().is_none_or(|s| s.is_empty())
                    {
                        entry["model"] = json!(model);
                        changed = true;
                    }
                }
            } else if !is_running {
                let (status, model) = resolve_disk_state();
                let mut parts = vec!["swarm".to_owned()];
                if let Some(m) = model.as_deref() {
                    parts.push(m.to_owned());
                }
                if member.role != "worker" && !member.role.is_empty() {
                    parts.push(member.role.clone());
                }
                let mut entry = json!({
                    "id": format!("swarm:{}", member.conversation_id),
                    "parentAgentId": agent,
                    "title": expected_title,
                    "subtitle": parts.join(" · "),
                    "status": status,
                    "conversationId": member.conversation_id,
                    "swarm": true,
                });
                if let Some(model) = model.as_deref() {
                    entry["model"] = json!(model);
                }
                if let Some(title) = roster.title.as_deref() {
                    entry["swarmTitle"] = json!(title);
                }
                list.push(entry);
                changed = true;
            }
        }
        if changed && let Err(error) = self.persist() {
            eprintln!("Saving synced Antigravity swarm subagents: {error}");
        }
    }

    /// What an agent that `agent` started said and did, read from its CLI's own
    /// on-disk transcript (Claude Code's `subagents/agent-*.jsonl` or
    /// Antigravity's `brain/<conversationId>/.system_generated/logs/transcript.jsonl`).
    fn provider_subagent(&mut self, agent: &str, call: &str) -> Option<Vec<Value>> {
        let (provider, session) = {
            let record = self.state.agents.get(agent)?;
            (
                record["provider"].as_str()?.to_owned(),
                record
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
        };
        let config = crate::config::read(&self.home).ok()?;
        let settings = &config["providers"][&provider];
        match provider::family(&provider, settings)? {
            "claude" => {
                let session = session.as_deref()?;
                crate::history::claude_subagent(settings, session, call)
                    .filter(|items| !items.is_empty())
            }
            "antigravity" => {
                let existing = self
                    .state
                    .subagents
                    .get(agent)
                    .and_then(|list| list.iter().find(|s| s["id"] == call))
                    .map(|s| {
                        (
                            s["conversationId"]
                                .as_str()
                                .filter(|v| !v.is_empty())
                                .map(str::to_owned),
                            s["title"].as_str().map(str::to_owned),
                            s["swarm"] == true
                                || s["subtitle"].as_str().is_some_and(|sub| {
                                    sub.to_ascii_lowercase().starts_with("swarm")
                                }),
                        )
                    });
                let (known_cid, title_hint, swarm_hint) = existing.unwrap_or((None, None, false));
                let conv_id = if let Some(cid) = known_cid {
                    cid
                } else if let Some(root_session) = session.as_deref()
                    && let Some(resolved) =
                        crate::history::resolve_antigravity_subagent_conversation_id(
                            settings,
                            root_session,
                            call,
                            title_hint.as_deref(),
                            swarm_hint,
                        )
                {
                    if let Some(entry) = self
                        .state
                        .subagents
                        .get_mut(agent)
                        .and_then(|list| list.iter_mut().find(|s| s["id"] == call))
                    {
                        entry["conversationId"] = json!(resolved);
                        let _ = self.persist();
                    }
                    resolved
                } else {
                    call.to_owned()
                };
                crate::history::antigravity_subagent(settings, &conv_id)
                    .filter(|items| !items.is_empty())
            }
            _ => None,
        }
    }

    /// The pictures of `message`, by Claude Code's own record of the
    /// agent's session; none when it is not a Claude Code one.
    fn claude_pictures(&self, agent: &str, message: &str) -> Vec<Value> {
        let Some(record) = self.state.agents.get(agent) else {
            return Vec::new();
        };
        let (Some(session), Some(provider)) = (
            record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str),
            record["provider"].as_str(),
        ) else {
            return Vec::new();
        };
        let Ok(config) = crate::config::read(&self.home) else {
            return Vec::new();
        };
        let settings = &config["providers"][provider];
        if provider::family(provider, settings) != Some("claude") {
            return Vec::new();
        }
        crate::history::claude_pictures(settings, session, message)
    }

    /// Adds what is `known` of an agent `agent` started to what was,
    /// and tells clients.
    fn subagent(&mut self, agent: &str, known: &Value) {
        let Some(id) = known["id"].as_str() else {
            return;
        };
        let started = self.state.subagents.entry(agent.to_owned()).or_default();
        let at = started
            .iter()
            .position(|record| record["id"] == id)
            .unwrap_or_else(|| {
                started.push(json!({"id":id,"parentAgentId":agent}));
                started.len() - 1
            });
        for (key, value) in known
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, value)| !value.is_null())
        {
            started[at][key] = value.clone();
        }
        let record = started[at].clone();
        self.publish(
            "agent.provider_subagents.update",
            json!({"kind":"upsert","subagent":record}),
        );
    }

    /// The sidebar's groups set to `groups` (each `{id, name}`, in
    /// order; those without either left out). A conversation of a group
    /// gone is in none again. Kept, and told to every client.
    pub(crate) fn set_sidebar_groups(&mut self, groups: &Value) -> Result<Vec<Value>, String> {
        let groups: Vec<Value> = groups
            .as_array()
            .ok_or("groups must be a list")?
            .iter()
            .filter_map(|group| {
                let id = group["id"].as_str()?.trim();
                let name = group["name"].as_str()?.trim();
                (!id.is_empty() && !name.is_empty()).then(|| json!({"id": id, "name": name}))
            })
            .collect();
        let kept: HashSet<&str> = groups.iter().filter_map(|g| g["id"].as_str()).collect();
        let mut orphaned = Vec::new();
        for (id, agent) in self.state.agents.iter_mut() {
            let group = agent.pointer("/labels/aries.group").and_then(Value::as_str);
            if group.is_some_and(|group| !group.is_empty() && !kept.contains(group)) {
                agent["labels"]["aries.group"] = json!("");
                orphaned.push(id.clone());
            }
        }
        self.state.sidebar_groups = groups.clone();
        self.persist().map_err(|error| error.to_string())?;
        self.publish("sidebar_groups_update", json!({"groups": groups}));
        self.update_agents(&orphaned);
        Ok(groups)
    }

    /// Tells clients the agent as it is now, and its workspace if what
    /// its agents add up to changed with it.
    pub(crate) fn update_agent(&mut self, agent: &str) {
        self.update_agent_ids(std::iter::once(agent));
    }

    /// Batch variant of `update_agent`: reads `config.json`, builds `AgentIndex`,
    /// memoizes provider features, and checks each affected workspace's standing
    /// once per batch instead of once per agent.
    pub(crate) fn update_agents(&mut self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        self.update_agent_ids(ids.iter().map(String::as_str));
    }

    fn update_agent_ids<'a>(&mut self, ids: impl IntoIterator<Item = &'a str>) {
        let targets: Vec<String> = ids
            .into_iter()
            .filter(|id| self.state.agents.contains_key(*id))
            .map(str::to_owned)
            .collect();
        if targets.is_empty() {
            return;
        }
        let next_epoch = self.agent_meta_epoch.get().wrapping_add(1);
        self.agent_meta_epoch.set(next_epoch);
        let config_rev = crate::models::Revision::read(self.home.join("config.json"));
        let config = crate::config::read(&self.home).ok();
        let index = crate::orchestration::AgentIndex::build(&self.state);
        let mut feature_cache = FeatureCache::default();
        let mut workspaces: Vec<String> = Vec::new();
        let mut seen_workspaces: HashSet<String> = HashSet::new();
        let mut refreshed_meta: Vec<(String, CachedUsageMeta)> = Vec::with_capacity(targets.len());

        for id in &targets {
            let Some(record) = self.state.agents.get(id) else {
                continue;
            };
            let (enriched, meta) = enrich_agent_with_meta(
                config.as_ref(),
                &index,
                &mut feature_cache,
                &self.state,
                record,
                next_epoch,
                config_rev.clone(),
            );
            refreshed_meta.push((id.clone(), meta));
            self.publish("agent_update", json!({"kind":"upsert","agent":enriched}));
            if let Some(workspace) = record["workspaceId"].as_str()
                && seen_workspaces.insert(workspace.to_owned())
            {
                workspaces.push(workspace.to_owned());
            }
        }
        if self.usage_meta.len() > self.state.agents.len() + 64 {
            let agents = &self.state.agents;
            self.usage_meta.retain(|id, _| agents.contains_key(id));
        }
        for (id, meta) in refreshed_meta {
            self.usage_meta.insert(id, meta);
        }
        for workspace in workspaces {
            let status = standing(self.state.agents.values().filter(|agent| {
                agent["workspaceId"] == workspace.as_str() && agent["archivedAt"].is_null()
            }));
            if let Some(record) = self.state.workspaces.get_mut(&workspace)
                && record["archivedAt"].is_null()
                && record["status"] != status
            {
                // A turn began or ended: its lines are counted again.
                self.stale.insert(workspace.clone());
                record["status"] = json!(status);
                record["activityAt"] = now();
                let record = record.clone();
                self.publish(
                    "workspace_update",
                    json!({"kind":"upsert","workspace":record}),
                );
            }
        }
    }

    /// Lightweight `agent_update` for streaming `Event::Usage` ticks: reuses
    /// cached lineage/feature metadata when lineage and `config.json` have not
    /// changed, avoiding `AgentIndex::build`, `config.json` reads, and workspace
    /// standing scans on every token tick.
    fn update_agent_usage(&mut self, agent: &str) {
        let Some(record) = self.state.agents.get(agent) else {
            return;
        };
        let epoch = self.agent_meta_epoch.get();
        let values = feature_values_of(record);
        let provider = record["provider"].as_str();
        let cwd = record["cwd"].as_str();
        let cached_hit = self.usage_meta.get(agent).filter(|meta| {
            meta.epoch == epoch
                && meta.provider.as_deref() == provider
                && meta.cwd.as_deref() == cwd
                && meta.feature_values == values
                && meta.config_rev.current()
        });
        let enriched = if let Some(meta) = cached_hit {
            let mut out = record.clone();
            crate::orchestration::strip_internal_fields(&mut out);
            let pending = self.state.inbox.get(agent).map_or(0, Vec::len);
            if pending > 0 {
                out["pendingInboxCount"] = json!(pending);
            }
            crate::orchestration::execution::project(&mut out);
            if out.pointer("/lineage/visibility").and_then(Value::as_str) == Some("supervised")
                && let Some(worker_state) =
                    crate::orchestration::execution::worker_projection(&out, &self.state)
            {
                out["workerState"] = worker_state;
            }
            if meta.waiting > 0 {
                out["waitingOnWorkers"] = json!(meta.waiting);
            }
            if let Some(stats) = &meta.orch_stats {
                out["orchStats"] = stats.clone();
            }
            if let Some(features) = &meta.features {
                out["features"] = Value::Array(features.clone());
            }
            out
        } else {
            let config_rev = crate::models::Revision::read(self.home.join("config.json"));
            let config = crate::config::read(&self.home).ok();
            let index = crate::orchestration::AgentIndex::build(&self.state);
            let mut feature_cache = FeatureCache::default();
            let (out, meta) = enrich_agent_with_meta(
                config.as_ref(),
                &index,
                &mut feature_cache,
                &self.state,
                record,
                epoch,
                config_rev,
            );
            self.usage_meta.insert(agent.to_owned(), meta);
            out
        };
        self.publish("agent_update", json!({"kind":"upsert","agent":enriched}));
    }

    pub(crate) fn append(&mut self, agent: &str, mut item: Value) -> Result<u64, String> {
        if matches!(
            item["type"].as_str(),
            Some("assistant_message" | "tool_call")
        ) && item["at"].is_null()
        {
            item["at"] = now();
        }
        let item_kind = item["type"].as_str().unwrap_or_default().to_owned();
        let bg = self.io_background_active.get();
        let seq = self.timeline(agent)?.push(&item);
        if matches!(item_kind.as_str(), "assistant_message" | "reasoning") {
        } else if bg && item_kind == "tool_call" {
            self.dirty_timelines.insert(agent.to_owned());
            self.io_notify.notify_one();
        } else {
            let save_res = {
                let timeline = self.timelines.get_mut(agent).unwrap();
                save_timeline_with(&self.io_lock, &self.timeline_io_gen, timeline)
            };
            if let Err(error) = save_res {
                if bg {
                    self.dirty_timelines.insert(agent.to_owned());
                    self.io_notify.notify_one();
                }
                return Err(error.to_string());
            }
            self.dirty_timelines.remove(agent);
        }
        let epoch = self.epoch(agent);
        self.publish(
            "agent_stream",
            json!({"agentId":agent,"seq":seq,"epoch":epoch,"event":{"type":"timeline","item":item}}),
        );
        Ok(seq)
    }

    /// What names `agent`'s stream to a client that keeps its place in
    /// it. It is another after each cut: a place kept from before one may
    /// lie in what was taken away, and "what came after it" would leave
    /// that on the client's screen. Named anew, such a place is answered
    /// with the conversation as it now is.
    fn epoch(&self, agent: &str) -> String {
        match self
            .state
            .agents
            .get(agent)
            .and_then(|record| record["cuts"].as_u64())
        {
            Some(cuts) if cuts > 0 => format!("{agent}.{cuts}"),
            _ => agent.to_owned(),
        }
    }

    /// The turn the agent was in is over. Returns `Some(reply)` when the agent
    /// actually transitioned out of `running` or `initializing`.
    pub(crate) fn finished(&mut self, agent: &str, outcome: &Outcome) -> Option<Option<String>> {
        if self.state.agents.get(agent).is_none_or(|record| {
            !matches!(record["status"].as_str(), Some("running" | "initializing"))
        }) {
            return None;
        }
        self.stopping.remove(agent);
        let progressed = self
            .active_turns
            .remove(agent)
            .is_some_and(|turn| turn.progressed);
        let (event, ended) = match outcome {
            Outcome::Completed => ("turn_completed", "completed"),
            Outcome::Canceled => ("turn_canceled", "canceled"),
            Outcome::Failed { .. } => ("turn_failed", "failed"),
        };
        let mut left = Vec::new();
        if let Ok(timeline) = self.timeline(agent) {
            if ended != "completed" {
                left = timeline.unfinished(ended);
            }
        }
        if let Some(message) = outcome.failure_message() {
            left.push(json!({"type":"error","message":message}));
        }
        // The agents it started end with a turn that did not finish;
        // what each had written is kept either way.
        let started: Vec<String> = self
            .state
            .subagents
            .get(agent)
            .into_iter()
            .flatten()
            .filter_map(|record| record["id"].as_str().map(str::to_owned))
            .collect();
        for id in started {
            let running = self.state.subagents[agent]
                .iter()
                .any(|record| record["id"] == id.as_str() && record["status"] == "running");
            if running && ended != "completed" {
                self.subagent(agent, &json!({"id":id,"status":ended}));
            }
            let sub_key = format!("{agent}/{id}");
            if let Some(timeline) = self.timelines.get_mut(&sub_key) {
                match save_timeline_with(&self.io_lock, &self.timeline_io_gen, timeline) {
                    Ok(()) => {
                        self.dirty_timelines.remove(&sub_key);
                    }
                    Err(error) => {
                        eprintln!("Saving sub-agent timeline {sub_key}: {error}");
                        self.dirty_timelines.insert(sub_key);
                        if self.io_background_active.get() {
                            self.io_notify.notify_one();
                        }
                    }
                }
            } else {
                self.dirty_timelines.remove(&sub_key);
            }
        }
        for item in left {
            if let Err(error) = self.append(agent, item) {
                eprintln!("Saving the end of a turn: {error}");
            }
        }
        let reply = if self.timeline(agent).is_ok() {
            let timeline = self.timelines.get_mut(agent).unwrap();
            let saved = save_timeline_with(&self.io_lock, &self.timeline_io_gen, timeline);
            let reply = timeline.last_turn_reply();
            match saved {
                Ok(()) => {
                    self.dirty_timelines.remove(agent);
                }
                Err(error) => {
                    eprintln!("Saving timeline {agent}: {error}");
                    self.dirty_timelines.insert(agent.to_owned());
                    if self.io_background_active.get() {
                        self.io_notify.notify_one();
                    }
                }
            }
            reply
        } else {
            self.dirty_timelines.remove(agent);
            None
        };
        let waiting_workers = ended == "completed"
            && crate::orchestration::has_active_notifying_subtree(&self.state, agent);
        if let Some(live) = self.sessions.get(agent) {
            live.experiments
                .awaiting_user
                .set(ended == "completed" && !waiting_workers);
        }
        let record = self.state.agents.get_mut(agent).unwrap();
        // Keep the provider-neutral execution contract in sync with the host
        // lifecycle.  Supervised workers may refine a completed turn to an
        // interruption after inspecting the timeline in orchestration hooks.
        if waiting_workers {
            crate::orchestration::execution::mark_waiting(record);
        } else {
            crate::orchestration::execution::finish_turn(record, outcome, None);
        }
        let quiet_worker_done = crate::orchestration::is_notifying_worker(record);
        if let Some(started) = record["turnStartedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            let elapsed_ms = (chrono::Utc::now() - started.to_utc())
                .num_milliseconds()
                .max(0) as u64;
            let prev = record["totalDurationMs"].as_u64().unwrap_or(0);
            record["totalDurationMs"] = json!(prev.saturating_add(elapsed_ms));
        }
        if let Some(obj) = record.as_object_mut() {
            obj.remove("turnStartedAt");
            obj.remove("timeoutBaseAt");
            obj.remove("lastError");
        }
        // What it failed of, for where its timeline is not at hand (the
        // desktop's menu bar): the timeline has the whole of it.
        if let Some(message) = outcome.failure_message() {
            record["lastError"] = json!(aries_push::clip(message, LAST_ERROR));
        }
        record["status"] = json!(if ended == "failed" { "error" } else { "idle" });
        record["pendingPermissions"] = json!([]);
        record["updatedAt"] = now();
        // Stopped by the plan's usage limit: it goes on by itself.
        let goes_on = matches!(
            outcome,
            Outcome::Failed {
                kind: FailureKind::UsageLimit { .. },
                ..
            }
        ) && crate::config::read(&self.home)
            .is_ok_and(|config| crate::limits::enabled(&config));
        crate::limits::ended(
            record,
            outcome,
            progressed,
            goes_on,
            chrono::Utc::now().timestamp(),
        );
        if ended != "canceled" && !waiting_workers {
            record["requiresAttention"] = json!(true);
            record["attentionReason"] = json!(if ended == "failed" {
                "error"
            } else {
                "finished"
            });
        }
        // The owner's phone hears of it after a moment (`push`): not of a
        // turn stopped, nor one a follow-up comes after, nor an intermediate
        // delegated worker that automatically wakes its parent, nor a parent
        // still waiting on delegated workers to report back.
        let told = match outcome {
            Outcome::Completed if !quiet_worker_done && !waiting_workers => Some((
                aries_push::Kind::Finished,
                aries_push::excerpt(reply.as_deref().unwrap_or_default()),
            )),
            // One the usage limit stopped goes on by itself: said so, not a failure.
            Outcome::Failed { message, .. } if !quiet_worker_done => Some((
                if record["continueAt"].is_string() {
                    aries_push::Kind::Limited
                } else {
                    aries_push::Kind::Failed
                },
                message.clone(),
            )),
            _ => None,
        };
        if let Some((kind, words)) = told
            && !crate::push::quiet(record, kind)
            && let Some(note) = crate::push::note_of(&self.state, agent, kind, words, None)
        {
            self.push.note(note);
        }
        let record = self.state.agents.get_mut(agent).unwrap();
        let mut closed = None;
        let is_scheduled_root = record
            .pointer("/labels/aries.schedule-id")
            .and_then(Value::as_str)
            .is_some();
        let run_id_label = record
            .pointer("/labels/aries.run-id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if !waiting_workers
            && let Some(schedule) = record
                .pointer("/labels/aries.schedule-id")
                .and_then(Value::as_str)
                .map(str::to_owned)
            && let Some(run) = self.state.runs.get_mut(&schedule).and_then(|runs| {
                let idx = run_id_label
                    .as_deref()
                    .and_then(|rid| runs.iter().rposition(|run| run["id"] == rid))
                    .or_else(|| runs.iter().rposition(|run| run["agentId"] == agent))?;
                runs.get_mut(idx)
            })
        {
            // Its first final end is the run's (turns that pause waiting on
            // delegated notifying subtrees keep the run open until synthesis
            // finishes); a turn the user adds to its conversation later is theirs.
            // Never overwrite a run that has already reached a terminal status
            // (`completed` / `failed` / `canceled`).
            if run["agentId"].is_null() {
                run["agentId"] = json!(agent);
            }
            if run["status"] == "running" {
                let raw_output = reply.as_deref().unwrap_or_default();
                let clipped_output = match raw_output.char_indices().nth(AUTOMATION_OUTPUT_LIMIT) {
                    Some((at, _)) => format!("{}…", &raw_output[..at]),
                    None => raw_output.to_owned(),
                };
                run["endedAt"] = now();
                run["status"] = json!(ended);
                run["output"] = json!(clipped_output);
                if let Some(message) = outcome.failure_message() {
                    run["error"] = json!(message);
                }
                closed = Some((schedule, run.clone()));
            }
        }
        if let Some((schedule, run)) = closed {
            crate::schedule::ended(self, &schedule, &run);
        }
        // When an automation run terminates (fails, cancels, or completes with
        // no pending notifying workers), tear down any lingering supervised
        // child workers immediately so zero orphans remain.
        if is_scheduled_root && !waiting_workers {
            let _ = crate::orchestration::teardown_automation_children(
                self,
                agent,
                ended != "completed",
            );
        }
        if let Err(error) = self.persist() {
            eprintln!("Saving a turn: {error}");
        }
        self.update_agent(agent);
        self.publish(
            "agent_stream",
            json!({"agentId":agent,"event":{"type":event}}),
        );
        self.notify_worker_waiters();
        Some(reply)
    }

    /// Returns the exact monotonic timestamp of the latest live activity on an
    /// active turn, if one is currently tracked in memory.
    pub(crate) fn last_activity(&self, agent: &str) -> Option<Instant> {
        self.active_turns
            .get(agent)
            .map(|active| active.last_activity)
    }

    pub(crate) fn is_recovering(&self, agent: &str) -> bool {
        self.active_turns
            .get(agent)
            .is_some_and(|active| active.recovering)
    }

    /// Records live forward progress for inactivity timeout tracking: updates the
    /// exact monotonic `last_activity` on every qualifying event and throttles
    /// RFC3339 formatting into `record["timeoutBaseAt"]` so high-frequency
    /// streaming deltas avoid unnecessary allocations.
    fn touch_timeout_base(&mut self, agent: &str) {
        let now_instant = Instant::now();
        let should_format = match self.active_turns.get_mut(agent) {
            Some(active) => {
                if active.recovering {
                    return;
                }
                active.last_activity = now_instant;
                let due = active
                    .last_timeout_bump
                    .is_none_or(|t| now_instant.duration_since(t) >= Duration::from_millis(250));
                if due {
                    active.last_timeout_bump = Some(now_instant);
                }
                due
            }
            None => true,
        };
        if should_format
            && let Some(record) = self.state.agents.get_mut(agent)
            && matches!(record["status"].as_str(), Some("running" | "initializing"))
        {
            record["timeoutBaseAt"] = now();
        }
    }

    /// What the agent's session said happened.
    fn heard(&mut self, agent: &str, event: Event) {
        let Some(record) = self.state.agents.get_mut(agent) else {
            return;
        };
        match event {
            Event::Activity => {
                self.touch_timeout_base(agent);
                return;
            }
            Event::Item(item) => {
                let made_progress = item["type"] == "tool_call"
                    || (item["type"] == "assistant_message"
                        && !item["text"].as_str().unwrap_or_default().trim().is_empty());
                let live_activity = is_live_activity_item(&item);
                if made_progress && let Some(active) = self.active_turns.get_mut(agent) {
                    active.progressed = true;
                    if !active.recovering && active.recovery_attempts > 0 {
                        active.recovery_attempts = 0;
                        active.recovery_started = None;
                    }
                }
                if live_activity {
                    self.touch_timeout_base(agent);
                }
                if item["type"] == "compaction" && item["status"] == "completed" {
                    self.compacted_agents.insert(agent.to_owned());
                }
                if let Err(error) = self.append(agent, item) {
                    eprintln!("Saving a timeline item: {error}");
                }
                return;
            }
            Event::PolicyDenied {
                tool,
                reason,
                message,
            } => {
                self.append(
                    agent,
                    json!({
                        "type": "policy_denied",
                        "tool": tool,
                        "reason": reason,
                        "message": message,
                        "status": "failed",
                    }),
                )
                .ok();
                return;
            }
            Event::Idle(outcome) => {
                self.finished(agent, &outcome);
                return;
            }
            Event::Background(tasks) => {
                let items: Vec<Value> = tasks
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|task| {
                        let mut item = task.clone();
                        let can_stop = task["canStop"].as_bool().unwrap_or(true);
                        item["canStop"] = json!(can_stop);
                        if can_stop {
                            if item["stopToken"].is_null() {
                                item["stopToken"] = task["id"].clone();
                            }
                        } else if let Some(obj) = item.as_object_mut() {
                            obj.remove("stopToken");
                        }
                        item
                    })
                    .collect();
                self.background.insert(agent.to_owned(), json!(items));
                self.publish(
                    "agent.background_work.update",
                    json!({"agentId":agent,"items":items}),
                );
                return;
            }
            Event::Rewound(done) => {
                let Some((request, message, conversation)) = self.rewinds.remove(agent) else {
                    return;
                };
                let done = done.and_then(|()| {
                    if conversation {
                        self.timeline(agent)?;
                        let changed = {
                            let timeline = self.timelines.get_mut(agent).unwrap();
                            cut_timeline_with(
                                &self.io_lock,
                                &self.timeline_io_gen,
                                timeline,
                                &message,
                            )
                            .map_err(|error| error.to_string())?
                        };
                        if changed {
                            self.dirty_timelines.remove(agent);
                        }
                        self.artifact_cache.remove(agent);
                        if let Some(record) = self.state.agents.get_mut(agent) {
                            clear_context_usage(record);
                            clear_prediction(record, self.sessions.get(agent));
                            let _ = crate::habits::clear_for_agent(&self.home, agent, record);
                            record["cuts"] = json!(record["cuts"].as_u64().unwrap_or(0) + 1);
                        }
                        self.persist().map_err(|error| error.to_string())?;
                    }
                    Ok(())
                });
                self.publish(
                    "agent.rewind.response",
                    json!({"requestId":request,"agentId":agent,"error":done.as_ref().err()}),
                );
                if done.is_ok() {
                    self.publish("agent.timeline.replacement", json!({"agentId":agent}));
                    self.update_agent(agent);
                }
                return;
            }
            Event::ProviderModels => {
                if let Ok(config) = crate::config::read(&self.home) {
                    self.publish("providers_snapshot_update", provider::snapshot(&config));
                }
                return;
            }
            Event::Commands(list) => {
                let place = |key: &str| record[key].as_str().unwrap_or_default().to_owned();
                self.commands
                    .insert((place("provider"), place("cwd")), (Instant::now(), list));
                return;
            }
            Event::SessionCommands(list) => {
                if let Some(live) = self.sessions.get_mut(agent) {
                    live.session_commands = list;
                }
                return;
            }
            Event::Sub { id, item } => {
                if is_live_activity_item(&item) {
                    self.touch_timeout_base(agent);
                }
                let bg = self.io_background_active.get();
                let item_kind = item["type"].as_str().unwrap_or_default().to_owned();
                let key = format!("{agent}/{id}");
                let pushed = self.subtimeline(agent, &id).map(|timeline| {
                    timeline.push(&item);
                });
                let kept = pushed.and_then(|()| {
                    if matches!(item_kind.as_str(), "assistant_message" | "reasoning") {
                        return Ok(());
                    }
                    if bg && item_kind == "tool_call" {
                        self.dirty_timelines.insert(key.clone());
                        self.io_notify.notify_one();
                        return Ok(());
                    }
                    let timeline = self.timelines.get_mut(&key).unwrap();
                    let saved = save_timeline_with(&self.io_lock, &self.timeline_io_gen, timeline)
                        .map_err(|error| error.to_string());
                    if saved.is_ok() {
                        self.dirty_timelines.remove(&key);
                    } else if bg {
                        self.dirty_timelines.insert(key.clone());
                        self.io_notify.notify_one();
                    }
                    saved
                });
                if let Err(error) = kept {
                    eprintln!("Saving a sub-agent's item: {error}");
                }
                return;
            }
            Event::Subagent(known) => {
                self.touch_timeout_base(agent);
                self.subagent(agent, &known);
                if let Err(error) = self.persist_coalesced() {
                    eprintln!("Saving a sub-agent: {error}");
                }
                return;
            }
            Event::Suggestion(text) => {
                // Only while nothing runs: a turn begun since has its own.
                if record["status"] != "idle"
                    || record["pendingPermissions"]
                        .as_array()
                        .is_some_and(|p| !p.is_empty())
                {
                    return;
                }
                record["promptSuggestion"] = json!(text);
                crate::habits::dedupe_against_prediction(record);
                return self.update_agent(agent);
            }
            Event::Busy => {
                clear_prediction(record, self.sessions.get(agent));
                let _ = crate::habits::clear_for_agent(&self.home, agent, record);
                if record["status"] == "running" {
                    self.touch_timeout_base(agent);
                    return;
                }
                let started_at = now();
                record["status"] = json!("running");
                crate::orchestration::execution::begin_turn(record);
                record["turnStartedAt"] = started_at.clone();
                record["timeoutBaseAt"] = started_at;
                record["readTo"] = Value::Null;
                record["requiresAttention"] = json!(false);
                if let Some(active) = self.active_turns.get_mut(agent) {
                    let now_instant = Instant::now();
                    active.last_activity = now_instant;
                    active.last_timeout_bump = Some(now_instant);
                }
                self.stopping.remove(agent);
                self.publish(
                    "agent_stream",
                    json!({"agentId":agent,"event":{"type":"turn_started"}}),
                );
            }
            // None: its next message begins a session of its own.
            Event::Session(session) if session.is_empty() => {
                clear_context_usage(record);
                record["persistence"] = Value::Null;
                record["readTo"] = Value::Null;
            }
            Event::Session(session) => {
                // Another session's record is another file.
                if record.pointer("/persistence/sessionId") != Some(&json!(session)) {
                    clear_context_usage(record);
                    record["readTo"] = Value::Null;
                }
                record["persistence"] = json!({"sessionId":session});
                if let Some(obj) = record.as_object_mut() {
                    obj.remove("forkFrom");
                    obj.remove("forkFallbackContext");
                }
            }
            Event::ContextMode(mode) => {
                if record["lineage"].is_object() {
                    record["lineage"]["contextMode"] = json!(mode);
                }
                if let Some(obj) = record.as_object_mut() {
                    obj.remove("forkFrom");
                    obj.remove("forkFallbackContext");
                }
            }
            Event::Mode(mode) => {
                if record["currentModeId"].as_str() == Some(mode.as_str()) {
                    return;
                }
                record["currentModeId"] = json!(mode);
            }
            Event::Model(_) | Event::Thinking(_) if self.behind.contains(agent) => return,
            Event::Model(model) => {
                if record["model"].as_str() == Some(model.as_str()) {
                    return;
                }
                record["model"] = json!(model);
            }
            Event::Thinking(thinking) => {
                if record["thinkingOptionId"].as_str() == Some(thinking.as_str()) {
                    return;
                }
                record["thinkingOptionId"] = json!(thinking);
            }
            Event::Title(title) => {
                // A provider switched to in place starts a session of its own
                // and names it by the work at hand: the name an earlier
                // provider gave the conversation stays.
                let segment = record["segments"].as_array().map_or(0, Vec::len) as u64;
                if record["titleCustom"] == true
                    || record["titleSegment"]
                        .as_u64()
                        .is_some_and(|named| named < segment)
                    || record["title"].as_str() == Some(title.as_str())
                {
                    return;
                }
                record["title"] = json!(title);
                record["titleSegment"] = json!(segment);
            }
            // Kept with the turn's end; a client sees it now.
            Event::Usage(usage) => {
                let mut changed = false;
                for (key, value) in usage
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, value)| !value.is_null())
                {
                    if record["lastUsage"][key] != *value {
                        record["lastUsage"][key] = value.clone();
                        changed = true;
                    }
                }
                if changed {
                    self.update_agent_usage(agent);
                }
                return;
            }
            Event::Asked(request) => {
                let _ = crate::habits::clear_for_agent(&self.home, agent, record);
                match record["pendingPermissions"].as_array_mut() {
                    Some(asked) => asked.push(request.clone()),
                    None => record["pendingPermissions"] = json!([request]),
                }
                record["requiresAttention"] = json!(true);
                record["attentionReason"] = json!("permission");
                self.publish(
                    "agent_stream",
                    json!({"agentId":agent,"event":{"type":"permission_requested","request":request}}),
                );
                // The owner's phone hears of it at once.
                let (kind, words) = crate::push::asked_words(&request);
                let quiet = self
                    .state
                    .agents
                    .get(agent)
                    .is_none_or(|record| crate::push::quiet(record, kind));
                let id = request["id"].as_str().map(str::to_owned);
                if !quiet
                    && let Some(note) = crate::push::note_of(&self.state, agent, kind, words, id)
                {
                    self.push.note(note);
                }
            }
            Event::Settled(permission) => {
                let Some(asked) = record["pendingPermissions"].as_array_mut() else {
                    return;
                };
                asked.retain(|request| request["id"] != permission.as_str());
                let empty = asked.is_empty();
                if empty && record["attentionReason"] == "permission" {
                    record["requiresAttention"] = json!(false);
                }
                if empty && matches!(record["status"].as_str(), Some("running" | "initializing")) {
                    record["timeoutBaseAt"] = now();
                    if let Some(active) = self.active_turns.get_mut(agent) {
                        let now_instant = Instant::now();
                        active.last_activity = now_instant;
                        active.last_timeout_bump = Some(now_instant);
                    }
                }
                self.publish(
                    "agent_stream",
                    json!({"agentId":agent,"event":{"type":"permission_resolved","requestId":permission}}),
                );
            }
        }
        if let Err(error) = self.persist_coalesced() {
            eprintln!("Saving an agent: {error}");
        }
        self.update_agent(agent);
    }
}

fn clear_context_usage(record: &mut Value) {
    if let Some(usage) = record["lastUsage"].as_object_mut() {
        usage.remove("contextWindowUsedTokens");
        usage.remove("contextWindowMaxTokens");
    }
}

fn is_live_activity_item(item: &Value) -> bool {
    item["type"] == "tool_call"
        || item["type"] == "todo"
        || item["type"] == "compaction"
        || (matches!(
            item["type"].as_str(),
            Some("assistant_message" | "reasoning")
        ) && !item["text"].as_str().unwrap_or_default().trim().is_empty())
}

fn normalize_dirs(value: &Value, cwd: &str) -> Vec<String> {
    let cwd_trimmed = cwd.trim_end_matches('/');
    let mut out = Vec::new();
    for entry in value.as_array().into_iter().flatten() {
        let Some(raw) = entry.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let normalized = raw.trim_end_matches('/');
        let candidate = if normalized.is_empty() {
            "/"
        } else {
            normalized
        };
        if !cwd_trimmed.is_empty() && candidate == cwd_trimmed {
            continue;
        }
        if !out.iter().any(|existing: &String| existing == candidate) {
            out.push(candidate.to_owned());
        }
    }
    out
}

fn provider_features_from_config(
    config: Option<&Value>,
    provider: &str,
    cwd: Option<&str>,
    values: &Value,
) -> Vec<Value> {
    let Some(config) = config else {
        return Vec::new();
    };
    let settings = &config["providers"][provider];
    match provider::family(provider, settings) {
        Some("antigravity") => provider::antigravity::features(settings, cwd, values),
        Some("codex") => provider::codex::features(settings, values),
        _ => Vec::new(),
    }
}

pub(crate) fn provider_features(
    home: &std::path::Path,
    provider: &str,
    cwd: Option<&str>,
    values: &Value,
) -> Vec<Value> {
    let config = crate::config::read(home).ok();
    provider_features_from_config(config.as_ref(), provider, cwd, values)
}

fn feature_values_of(agent: &Value) -> Value {
    if agent["featureValues"].is_object() {
        return agent["featureValues"].clone();
    }
    let mut map = serde_json::Map::new();
    for feat in agent["features"].as_array().into_iter().flatten() {
        if let Some(id) = feat["id"].as_str()
            && !feat["value"].is_null()
        {
            map.insert(id.to_owned(), feat["value"].clone());
        }
    }
    Value::Object(map)
}

#[derive(Default)]
struct FeatureCache {
    codex: HashMap<String, Option<(Vec<Value>, String)>>,
    antigravity: HashMap<(String, Option<String>), Vec<String>>,
}

impl FeatureCache {
    fn provider_features(
        &mut self,
        config: Option<&Value>,
        provider: &str,
        cwd: Option<&str>,
        values: &Value,
    ) -> Vec<Value> {
        let Some(config) = config else {
            return Vec::new();
        };
        let settings = &config["providers"][provider];
        match provider::family(provider, settings) {
            Some("antigravity") => {
                let key = (provider.to_owned(), cwd.map(str::to_owned));
                let agents = self
                    .antigravity
                    .entry(key)
                    .or_insert_with(|| provider::antigravity::discover_agents(settings, cwd))
                    .clone();
                provider::antigravity::features_with_agents(agents, values)
            }
            Some("codex") => {
                let speeds = self
                    .codex
                    .entry(provider.to_owned())
                    .or_insert_with(|| crate::models::codex_speeds(settings));
                provider::codex::features_with_speeds(speeds.as_ref(), values)
            }
            _ => Vec::new(),
        }
    }
}

fn enrich_agent_with_meta(
    config: Option<&Value>,
    index: &crate::orchestration::AgentIndex<'_>,
    feature_cache: &mut FeatureCache,
    state: &State,
    agent: &Value,
    epoch: u64,
    config_rev: crate::models::Revision,
) -> (Value, CachedUsageMeta) {
    let mut out = agent.clone();
    crate::orchestration::strip_internal_fields(&mut out);
    crate::orchestration::execution::project(&mut out);
    if let Some(worker_state) =
        crate::orchestration::execution::worker_projection_with_index(&out, state, index)
    {
        out["workerState"] = worker_state;
    }
    let mut waiting = 0usize;
    let mut orch_stats = None;
    if let Some(id) = out["id"].as_str().map(str::to_owned) {
        let pending = state.inbox.get(&id).map_or(0, Vec::len);
        if pending > 0 {
            out["pendingInboxCount"] = json!(pending);
        }
        waiting = index.active_notifying_workers(state, &id);
        if waiting > 0 {
            out["waitingOnWorkers"] = json!(waiting);
        }
        if let Some(stats) = index.tree_stats(state, &id) {
            out["orchStats"] = stats.clone();
            orch_stats = Some(stats);
        }
    }
    let provider = out["provider"].as_str().map(str::to_owned);
    let cwd = out["cwd"].as_str().map(str::to_owned);
    let values = feature_values_of(&out);
    let mut cached_features = None;
    if let Some(ref provider) = provider {
        let features = feature_cache.provider_features(config, provider, cwd.as_deref(), &values);
        if !features.is_empty() || out["features"].is_array() {
            out["features"] = Value::Array(features.clone());
            cached_features = Some(features);
        }
    }
    let meta = CachedUsageMeta {
        epoch,
        config_rev,
        waiting,
        orch_stats,
        features: cached_features,
        provider,
        cwd,
        feature_values: values,
    };
    (out, meta)
}

fn enrich_agent_with(
    config: Option<&Value>,
    index: &crate::orchestration::AgentIndex<'_>,
    feature_cache: &mut FeatureCache,
    state: &State,
    agent: &Value,
) -> Value {
    let mut out = agent.clone();
    crate::orchestration::strip_internal_fields(&mut out);
    crate::orchestration::execution::project(&mut out);
    if let Some(worker_state) =
        crate::orchestration::execution::worker_projection_with_index(&out, state, index)
    {
        out["workerState"] = worker_state;
    }
    if let Some(id) = out["id"].as_str().map(str::to_owned) {
        let pending = state.inbox.get(&id).map_or(0, Vec::len);
        if pending > 0 {
            out["pendingInboxCount"] = json!(pending);
        }
        let waiting = index.active_notifying_workers(state, &id);
        if waiting > 0 {
            out["waitingOnWorkers"] = json!(waiting);
        }
        if let Some(stats) = index.tree_stats(state, &id) {
            out["orchStats"] = stats;
        }
    }
    if let Some(provider) = out["provider"].as_str().map(str::to_owned) {
        let cwd = out["cwd"].as_str().map(str::to_owned);
        let values = feature_values_of(&out);
        let features = feature_cache.provider_features(config, &provider, cwd.as_deref(), &values);
        if !features.is_empty() || out["features"].is_array() {
            out["features"] = Value::Array(features);
        }
    }
    out
}

fn enrich_agent(home: &std::path::Path, state: &State, agent: &Value) -> Value {
    let config = crate::config::read(home).ok();
    let index = crate::orchestration::AgentIndex::build(state);
    let mut feature_cache = FeatureCache::default();
    enrich_agent_with(config.as_ref(), &index, &mut feature_cache, state, agent)
}

pub(crate) fn enrich_batch<'a>(
    home: &std::path::Path,
    state: &'a State,
    agents: impl IntoIterator<Item = &'a Value>,
) -> Vec<Value> {
    let config = crate::config::read(home).ok();
    let index = crate::orchestration::AgentIndex::build(state);
    let mut feature_cache = FeatureCache::default();
    agents
        .into_iter()
        .map(|agent| enrich_agent_with(config.as_ref(), &index, &mut feature_cache, state, agent))
        .collect()
}

pub(crate) fn enrich(home: &std::path::Path, state: &State, agent: &Value) -> Value {
    enrich_agent(home, state, agent)
}

/// Dispatches provider session events into `Host`, ignoring any late/stale
/// events whose `generation` no longer matches the agent's active session, then
/// invokes orchestration hooks outside the mutable `Host` borrow so async
/// worktree/inbox tasks can spawn cleanly.
fn handle_event(shared: &Shared, agent: &str, generation: u64, event: Event) {
    if shared
        .borrow()
        .sessions
        .get(agent)
        .is_none_or(|live| live.generation != generation)
    {
        return;
    }
    match event {
        Event::Asked(request) => {
            let auto = {
                let host = shared.borrow();
                crate::orchestration::auto_answer_permission(&host, agent, &request).and_then(
                    |response| {
                        host.sessions
                            .get(agent)
                            .filter(|live| live.generation == generation)
                            .map(|live| (live.commands.clone(), response))
                    },
                )
            };
            if let Some((commands, response)) = auto {
                if response["behavior"] == "deny" {
                    shared.borrow_mut().heard(
                        agent,
                        Event::PolicyDenied {
                            tool: request["name"].as_str().unwrap_or("unknown").to_owned(),
                            reason: "policy_denied".to_owned(),
                            message: response["message"]
                                .as_str()
                                .unwrap_or("The execution policy denied this tool request")
                                .to_owned(),
                        },
                    );
                }
                let id = request["id"].as_str().unwrap_or_default().to_owned();
                if commands.send(Command::Answer { id, response }).is_ok() {
                    return;
                }
            }
            let due = request["autoResolveAt"].as_i64();
            let id = request["id"].as_str().unwrap_or_default().to_owned();
            shared.borrow_mut().heard(agent, Event::Asked(request));
            crate::orchestration::on_permission_asked(shared, agent);
            if let Some(due) = due {
                let_go_unanswered(shared, agent, generation, id, due);
            }
        }
        Event::Idle(outcome) => {
            if schedule_recovery(shared, agent, &outcome) {
                return;
            }
            let reply = shared.borrow_mut().finished(agent, &outcome);
            if let Some(reply) = reply {
                crate::orchestration::on_finished(shared, agent, &outcome, reply.as_deref());
                if matches!(outcome, Outcome::Completed) {
                    crate::habits::on_turn_idle(shared, agent);
                }
            }
        }
        Event::Settled(permission) => {
            shared.borrow_mut().heard(agent, Event::Settled(permission));
            crate::orchestration::on_permission_settled(shared, agent);
        }
        other => {
            shared.borrow_mut().heard(agent, other);
        }
    }
}

/// A question that need not hold the agent up, answered for no one at
/// `due` (Unix ms) if it still waits then and no one has started on an
/// answer (which takes its `autoResolveAt` away): the agent is told to
/// go on with its own recommendation.
fn let_go_unanswered(shared: &Shared, agent: &str, generation: u64, id: String, due: i64) {
    let shared = shared.clone();
    let agent = agent.to_owned();
    tokio::task::spawn_local(async move {
        let wait = due - chrono::Utc::now().timestamp_millis();
        tokio::time::sleep(Duration::from_millis(wait.max(0) as u64)).await;
        let host = shared.borrow();
        let still = host.state.agents.get(&agent).is_some_and(|record| {
            record["pendingPermissions"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|asked| asked["id"] == id.as_str() && asked["autoResolveAt"].is_i64())
        });
        let Some(live) = host
            .sessions
            .get(&agent)
            .filter(|live| still && live.generation == generation)
        else {
            return;
        };
        let response =
            json!({"behavior":"deny","message":provider::UNANSWERED,"autoResolved":true});
        let _ = live.commands.send(Command::Answer { id, response });
    });
}

/// The agent's session, started if it has none (or its last one ended).
fn session(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
) -> Result<UnboundedSender<Command>, String> {
    // Its process would go on from before what was said outside Aries: a
    // new one resumes the conversation as it is now. Not while one has work
    // in the background, which goes with it.
    if host.behind.contains(agent_id)
        && host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|agent| agent["status"] != "running")
        && !host
            .state
            .subagents
            .get(agent_id)
            .is_some_and(|agents| agents.iter().any(|agent| agent["status"] == "running"))
        && host
            .background
            .get(agent_id)
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    {
        host.sessions.remove(agent_id);
    }
    if let Some(session) = host
        .sessions
        .get(agent_id)
        .filter(|session| !session.commands.is_closed())
    {
        return Ok(session.commands.clone());
    }
    if !host.state.agents.contains_key(agent_id) {
        return Err("Unknown agent".into());
    }
    // Lent to another computer (`borrow`): it has nothing of this one's user,
    // neither variables, instructions and memory nor tools and other agents.
    let borrowed = host.state.agents[agent_id]["cwd"]
        .as_str()
        .is_some_and(|cwd| crate::borrow::of_cwd(&host.home, cwd).is_some());
    // The user's own variables first: what Aries sets for the agent goes
    // over them (none share a name; `vars` refuses Aries's).
    let (mut env, references) = if borrowed {
        Default::default()
    } else {
        crate::vars::for_agents(&host.home)
    };
    let var_names: Vec<String> = env
        .iter()
        .map(|(name, _)| name.clone())
        .chain(references.iter().map(|(name, _, _)| name.clone()))
        .collect();
    let given = if borrowed {
        Vec::new()
    } else {
        crate::orchestration::environment(host, agent_id)
    };
    for (key, value) in given {
        match env.iter_mut().find(|(name, _)| *name == key) {
            Some(entry) => entry.1 = value,
            None => env.push((key, value)),
        }
    }
    let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
    // Shared memory's key for this conversation (`memory`), by name to its
    // `aries_memory` server, and follow-ups token (`todo`) when enabled.
    let mut tokens_dirty = false;
    let memory_on = !borrowed && crate::memory::enabled(&config);
    if memory_on && let Some(agent) = host.state.agents.get_mut(agent_id) {
        let existed = agent["memoryToken"].as_str().is_some_and(|s| !s.is_empty());
        let token = crate::memory::ensure_token(agent);
        tokens_dirty |= !existed;
        env.retain(|(name, _)| name != "ARIES_MEMORY_TOKEN");
        env.push(("ARIES_MEMORY_TOKEN".to_owned(), token));
    }
    let todo_on = !borrowed && crate::todo::enabled(&config);
    if todo_on && let Some(agent) = host.state.agents.get_mut(agent_id) {
        let existed = agent["todoToken"].as_str().is_some_and(|s| !s.is_empty());
        let token = crate::todo::ensure_token(agent);
        tokens_dirty |= !existed;
        env.retain(|(name, _)| name != "ARIES_TODO_TOKEN");
        env.push(("ARIES_TODO_TOKEN".to_owned(), token));
    }
    // The key to the other computer's folder.
    if borrowed && let Some(agent) = host.state.agents.get_mut(agent_id) {
        tokens_dirty |= agent["folderToken"].as_str().is_none_or(str::is_empty);
        let token = crate::borrow::ensure_token(agent);
        env.retain(|(name, _)| name != "ARIES_FOLDER_TOKEN");
        env.push(("ARIES_FOLDER_TOKEN".to_owned(), token));
    }
    if tokens_dirty {
        let _ = host.persist();
    }
    let agent = host.state.agents.get(agent_id).ok_or("Unknown agent")?;
    let provider = text(agent, "provider")?;
    let settings = config["providers"][provider].clone();
    if settings["enabled"] == false {
        return Err("Provider is disabled".into());
    }
    let family = provider::family(provider, &settings).ok_or("Unknown provider")?;
    if borrowed && family != crate::borrow::FAMILY {
        return Err("This agent cannot be kept to another computer's folder".into());
    }
    let field = |key: &str| {
        agent[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let cwd = text(agent, "cwd")?.to_owned();
    if !borrowed {
        crate::skills::for_session(&host.home, family, &settings);
    }
    let mut plugins = if family == "claude" {
        crate::schedule::brought(host, agent)
    } else {
        Vec::new()
    };
    let can_orch = !borrowed
        && crate::orchestration::can_orchestrate_in(Some(&host.home), &host.state, agent_id);
    let can_message =
        !borrowed && crate::orchestration::can_message_in(Some(&host.home), &host.state, agent_id);
    if family == "claude"
        && let Some(dir) = if can_orch {
            crate::orchestration::ensure_claude_plugin(&host.home)
        } else if can_message {
            crate::orchestration::ensure_claude_messages_plugin(&host.home)
        } else {
            None
        }
    {
        plugins.push(dir.display().to_string());
    }
    if family == "claude"
        && memory_on
        && let Some(dir) = crate::memory::ensure_claude_plugin(&host.home)
    {
        plugins.push(dir.display().to_string());
    }
    if family == "claude"
        && todo_on
        && let Some(dir) = crate::todo::ensure_claude_plugin(&host.home)
    {
        plugins.push(dir.display().to_string());
    }
    let access_policy =
        crate::orchestration::access_policy_for(&host.home, &config, &host.state, agent);
    // The apps on this computer (`crate::computer`), the browser among
    // them, while the user has computer use on: for an agent that may act,
    // not a read-only one, as it works in the user's signed-in apps.
    // Nor one working for another computer: these are not its user's apps.
    let may_act = !borrowed && !matches!(access_policy, provider::AccessPolicy::ReadOnly);
    let computer = may_act
        .then(|| crate::computer::for_session(&host.home, &config))
        .flatten();
    // Web pages through OpenSkydive, where the user chose that.
    let skydive = computer
        .as_ref()
        .and_then(|_| crate::computer::skydive_for_session(&host.home, &config));
    if family == "claude"
        && let Some(driver) = computer.as_deref()
        && let Some(dir) =
            crate::computer::ensure_claude_plugin(&host.home, driver, skydive.as_deref())
    {
        plugins.push(dir.display().to_string());
    }
    if computer.is_some() {
        for (name, value) in crate::computer::QUIET {
            env.retain(|(had, _)| had != name);
            env.push((name.to_owned(), value.to_owned()));
        }
    }
    let user_prompt = config["appendSystemPrompt"]
        .as_str()
        .filter(|_| !borrowed)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);
    let orch_hint = if family != "claude" {
        crate::orchestration::system_prompt_hint(&host.home, &config, &host.state, agent_id)
    } else {
        None
    };
    let worker_instructions = field("workerInstructions");
    let base_prompt = provider::join_instructions(user_prompt.as_deref(), orch_hint.as_deref());
    let computer_hint = computer
        .is_some()
        .then(|| crate::computer::hint(skydive.is_some()));
    let base_prompt = provider::join_instructions(base_prompt.as_deref(), computer_hint.as_deref());
    let folder_hint = borrowed.then(|| crate::borrow::hint(&cwd));
    let base_prompt = provider::join_instructions(base_prompt.as_deref(), folder_hint.as_deref());
    let names: Vec<&str> = var_names.iter().map(String::as_str).collect();
    let vars_hint = crate::vars::hint(&names);
    let base_prompt = provider::join_instructions(base_prompt.as_deref(), vars_hint.as_deref());
    // What is remembered of the user and this project, read when the CLI
    // starts: a resumed session is told it again as it is then.
    let memory = memory_on
        .then(|| crate::memory::digest_for(&host.home, &config, &cwd, family))
        .flatten();
    let base_prompt = provider::join_instructions(base_prompt.as_deref(), memory.as_deref());
    let base_prompt = provider::join_instructions(
        base_prompt.as_deref(),
        todo_on.then(crate::todo::prompt_hint),
    );
    let session_id = agent
        .pointer("/persistence/sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let active_subagents = session_id.as_ref().and_then(|_| {
        crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
    });
    let base_prompt =
        provider::join_instructions(base_prompt.as_deref(), active_subagents.as_deref());
    let append_system_prompt =
        provider::join_instructions(base_prompt.as_deref(), worker_instructions.as_deref());
    let fork_from = session_id.is_none().then(|| field("forkFrom")).flatten();
    let fork_fallback_context = session_id
        .is_none()
        .then(|| field("forkFallbackContext"))
        .flatten();
    let orchestration = provider::OrchestrationContext {
        can_orchestrate: can_orch,
        can_message,
        aries_home: Some(host.home.clone()),
        memory: memory_on,
        todo: todo_on,
        // Claude has it from its plugin folder instead.
        computer: computer.filter(|_| family != "claude"),
        skydive: skydive.filter(|_| family != "claude"),
        borrowed,
    };
    let mut additional_directories = normalize_dirs(&agent["additionalDirectories"], &cwd);
    if let Some(board_shared) =
        crate::orchestration::board_shared_dir_if_exists(&host.home, &host.state, agent_id)
        && board_shared != cwd.trim_end_matches('/')
        && !additional_directories.iter().any(|d| d == &board_shared)
    {
        additional_directories.push(board_shared);
    }
    let experiments = Rc::new(crate::experiments::SessionExperiments {
        settings: crate::experiments::Experiments::for_agent(&config, agent, family).into(),
        ..Default::default()
    });
    let start = provider::Start {
        family,
        cwd: cwd.clone(),
        settings,
        session: session_id,
        model: field("model"),
        thinking: field("thinkingOptionId"),
        mode: provider::mode(family, agent["currentModeId"].as_str()),
        cost: agent
            .pointer("/lastUsage/totalCostUsd")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        env,
        plugins,
        record: Some(
            host.home
                .join("timelines")
                .join(format!("{agent_id}.jsonl")),
        ),
        append_system_prompt,
        additional_directories,
        features: feature_values_of(agent),
        fork_from,
        fork_fallback_context,
        access_policy,
        orchestration,
    };
    host.next_session_gen = host.next_session_gen.wrapping_add(1);
    if host.next_session_gen == 0 {
        host.next_session_gen = 1;
    }
    let generation = host.next_session_gen;
    let usage = if start.session.is_some() {
        &agent["lastUsage"]
    } else {
        &Value::Null
    };
    let (shared, agent) = (shared.clone(), agent_id.to_owned());
    let outdated = host.models.track(provider, family, &start.settings);
    let (commands, task) = provider::start(
        start,
        experiments.clone(),
        references,
        outdated,
        provider::compaction::track(
            usage,
            Box::new(move |event| handle_event(&shared, &agent, generation, event)),
        ),
    );
    host.sessions.insert(
        agent_id.to_owned(),
        LiveSession {
            experiments,
            commands: commands.clone(),
            session_commands: None,
            task,
            generation,
        },
    );
    host.behind.remove(agent_id);
    Ok(commands)
}

/// Sends `prompt` to the agent: into the turn underway if there is one
/// (after stopping it, if the client asked for that), else as a new
/// turn. Answers where the message is in the conversation; the same
/// `message` sent again (a client that never saw the answer) gets that
/// place back and nothing is sent twice.
fn turn(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
    prompt: &str,
    message: &Value,
    input: &Value,
) -> Result<Value, String> {
    send_turn(shared, host, agent_id, prompt, None, None, message, input)
}

/// Sends a turn, optionally separating the visible `prompt` recorded in the
/// timeline from `provider_prompt_override` (used by handoffs and coalesced
/// worker deliveries) and tagging `source` (`"orchestration"`).
pub(crate) fn send_turn(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
    prompt: &str,
    provider_prompt_override: Option<String>,
    source: Option<&str>,
    message: &Value,
    input: &Value,
) -> Result<Value, String> {
    let message_id = message
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(id);
    let receipt = |seq: u64| json!({"agentId":agent_id,"messageId":message_id,"seq":seq});
    if let Some(worker) = host.state.agents.get(agent_id)
        && let Some(lineage) = worker["lineage"].as_object()
    {
        if lineage.get("cleaning").and_then(Value::as_bool) == Some(true) {
            return Err("Worker is currently being cleaned up".into());
        }
        if lineage.get("worktreeRemoved").and_then(Value::as_bool) == Some(true)
            && matches!(
                lineage.get("isolation").and_then(Value::as_str),
                Some("worktree" | "isolated-dir")
            )
        {
            return Err("Worker workspace was already cleaned up".into());
        }
    }
    if let Some(seq) = host.timeline(agent_id)?.sent(&message_id) {
        return Ok(receipt(seq));
    }
    if let Err(error) = host.catch_up(agent_id) {
        eprintln!("Reading what was said outside Aries: {error}");
    }
    let pending_handoff = if source.is_none() {
        crate::orchestration::on_human_message(host, agent_id)
    } else {
        None
    };
    let mut provider_prompt = match (provider_prompt_override, pending_handoff) {
        (Some(explicit), _) => explicit,
        (None, Some(handoff)) => format!("{handoff}\n\n{prompt}"),
        (None, None) => prompt.to_owned(),
    };
    let is_compact_cmd =
        prompt.trim_start().starts_with("/compact") || prompt.trim_start().starts_with("/compress");
    if !is_compact_cmd
        && host.compacted_agents.remove(agent_id)
        && let Some(subagents) =
            crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
    {
        provider_prompt = format!("{subagents}\n\n{provider_prompt}");
    }
    for attachment in input["attachments"].as_array().into_iter().flatten() {
        let path =
            std::fs::canonicalize(text(attachment, "path")?).map_err(|error| error.to_string())?;
        let root =
            std::fs::canonicalize(host.home.join("uploads")).map_err(|error| error.to_string())?;
        if path.parent() != Some(root.as_path()) || !path.is_file() {
            return Err("Unknown uploaded file".into());
        }
        provider_prompt.push_str(&format!(
            "\n\nAttached file {}: {}",
            text(attachment, "fileName")?,
            path.display()
        ));
    }
    let commands = session(shared, host, agent_id)?;
    let running = host.state.agents[agent_id]["status"] == "running";
    if running && input["activeTurnBehavior"] == "interrupt" {
        let _ = commands.send(Command::Interrupt);
    }
    let images = input["images"].as_array().cloned().unwrap_or_default();
    // Kept here, the pictures show on every client, not only the one that sent them.
    let pictures = crate::pictures::keep(&host.home, agent_id, &message_id, &images);
    let mut said = json!({"type":"user_message","text":prompt,"messageId":message_id,"at":now()});
    if let Some(src) = source {
        said["source"] = json!(src);
    }
    if input["orchestration"].is_object() {
        said["orchestration"] = input["orchestration"].clone();
    }
    if input["from"].is_object() {
        said["from"] = input["from"].clone();
    }
    if !pictures.is_empty() {
        said["images"] = json!(pictures);
    }
    let seq = host.append(agent_id, said)?;
    host.stopping.remove(agent_id);
    // Track this turn for transient network recovery; any prior waiting recovery
    // is cancelled cleanly by bumping `recovery_gen` and waking its timer.
    let (prev_gen, prev_progressed, was_recovering) = match host.active_turns.remove(agent_id) {
        Some(prev) => {
            if let Some(wake) = prev.wake {
                wake.notify_one();
            }
            (prev.recovery_gen, prev.progressed, prev.recovering)
        }
        None => (0, false, false),
    };
    host.active_turns.insert(
        agent_id.to_owned(),
        ActiveTurn {
            message_id: message_id.clone(),
            provider_prompt: provider_prompt.clone(),
            images: images.clone(),
            progressed: running && !was_recovering && prev_progressed,
            recovery_attempts: 0,
            recovery_started: None,
            recovery_gen: prev_gen.wrapping_add(1),
            recovering: false,
            wake: None,
            last_activity: Instant::now(),
            last_timeout_bump: None,
        },
    );
    // The last turn's end is no news now.
    host.push.began(agent_id);
    let record = host.state.agents.get_mut(agent_id).unwrap();
    crate::orchestration::execution::begin_turn(record);
    // A conversation begun with nothing said is named by what is
    // first said in it.
    if record["title"].as_str().is_none_or(str::is_empty) {
        record["title"] = json!(prompt.chars().take(72).collect::<String>());
    }
    let ts = now();
    record["status"] = json!("running");
    clear_prediction(record, host.sessions.get(agent_id));
    let _ = crate::habits::clear_for_agent(&host.home, agent_id, record);
    if !running || record["turnStartedAt"].is_null() {
        record["turnStartedAt"] = ts.clone();
        record["timeoutBaseAt"] = ts.clone();
    }
    record["readTo"] = Value::Null;
    record["requiresAttention"] = json!(false);
    crate::limits::began(record, source);
    record["lastUserMessageAt"] = ts.clone();
    record["updatedAt"] = ts;
    host.persist().map_err(|error| error.to_string())?;
    host.update_agent(agent_id);
    if !running {
        crate::orchestration::refresh_unapplied_direct_workers(host, agent_id);
        host.publish(
            "agent_stream",
            json!({"agentId":agent_id,"event":{"type":"turn_started"}}),
        );
    }
    let cmd = Command::Prompt {
        id: message_id.clone(),
        text: provider_prompt,
        images,
    };
    if let Err(err) = commands.send(cmd) {
        // The cached session exited right as we wrote to it; respawn once and retry
        // without clearing the newly recorded `active_turns` state.
        host.sessions.remove(agent_id);
        let resent = session(shared, host, agent_id)
            .ok()
            .is_some_and(|fresh| fresh.send(err.0).is_ok());
        if !resent {
            host.finished(agent_id, &Outcome::failed("The agent's session ended"));
            return Err("The agent's session ended".into());
        }
    }
    Ok(receipt(seq))
}

pub(crate) fn check_input(input: &Value) -> Result<(), String> {
    if input["images"]
        .as_array()
        .is_some_and(|images| images.len() > 16)
        || input["attachments"]
            .as_array()
            .is_some_and(|files| files.len() > 64)
    {
        return Err("Too many attachments".into());
    }
    Ok(())
}

/// The CLI the agent a client asks for would be, if what it asks is
/// in order: no more attached than is taken, a provider this host has
/// and has not turned off.
fn family_of(home: &std::path::Path, input: &Value) -> Result<&'static str, String> {
    check_input(input)?;
    let provider = text(&input["config"], "provider")?;
    let settings = crate::config::read(home).map_err(|error| error.to_string())?;
    let entry = &settings["providers"][provider];
    provider::family(provider, entry)
        .filter(|_| entry["enabled"] != false)
        .ok_or_else(|| "Unknown provider".into())
}

/// Answers a request to create a workspace, or an agent in one. A
/// workspace that is a new worktree has its checkout made first, with
/// nothing of the host held while `git` works; then, or for anything
/// else, this is `dispatch`.
pub async fn create(shared: &Shared, request: &Value) -> Result<Value, String> {
    let source = &request["source"];
    if request["type"] != "workspace.create.request" || source["kind"] != "worktree" {
        return dispatch(shared, request);
    }
    let key = request["idempotencyKey"].as_str();
    let (home, project) = {
        let mut host = shared.borrow_mut();
        // Made already: answered as it was. Being made: this is a
        // second asking of the same, and one checkout is enough.
        if key.is_some_and(|key| host.state.creations.contains_key(key)) {
            drop(host);
            return dispatch(shared, request);
        }
        if key.is_some_and(|key| host.creating.contains(key)) {
            return Err("This workspace is being created".into());
        }
        family_of(&host.home, request.get("agent").unwrap_or(request))?;
        let project = host.state.project(text(source, "cwd")?)?;
        if let Some(key) = key {
            host.creating.insert(key.to_owned());
        }
        (host.home.clone(), project)
    };
    let made = crate::git::worktree(&home, &project, source).await;
    if let Some(key) = key {
        shared.borrow_mut().creating.remove(key);
    }
    answer(shared, request, Some(made?))
}

/// How long what a CLI said of its commands is answered with before it is
/// asked again (T3 Code's `PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS`): a skill
/// put in since shows within it, with no restart of the service.
const COMMANDS_KEPT: Duration = Duration::from_secs(5 * 60);

/// Answers what commands the agent's CLI has where the agent runs: as
/// that CLI last said all of them, within [`COMMANDS_KEPT`], or by asking
/// it, which takes a moment and is awaited with nothing of the host held.
pub async fn commands(shared: &Shared, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?;
    let reply = |list: &Value| {
        envelope(
            "list_commands_response",
            json!({"agentId":agent_id,"commands":list,"requestId":request["requestId"]}),
        )
    };
    let (family, settings, place, kept) = {
        let host = shared.borrow();
        if let Some(list) = host
            .sessions
            .get(agent_id)
            .and_then(|live| live.session_commands.as_ref())
        {
            return Ok(reply(list));
        }
        // A conversation's own, or a new one's: its provider and folder.
        let place = match host.state.agents.get(agent_id) {
            Some(agent) => (
                text(agent, "provider")?.to_owned(),
                text(agent, "cwd")?.to_owned(),
            ),
            None if request["provider"].is_string() && request["cwd"].is_string() => (
                text(request, "provider")?.to_owned(),
                text(request, "cwd")?.to_owned(),
            ),
            None => return Err("Unknown agent".into()),
        };
        let kept = host.commands.get(&place);
        if let Some((said, known)) = kept
            && said.elapsed() < COMMANDS_KEPT
        {
            return Ok(reply(known));
        }
        let kept = kept.map(|(_, known)| known.clone());
        let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
        let settings = config["providers"][&place.0].clone();
        let family = provider::family(&place.0, &settings).ok_or("Unknown provider")?;
        (family, settings, place, kept)
    };
    // Kept only when it is all of them. A CLI that cannot say them all is
    // asked again next time; till then what it last said them all as
    // stands, else what it could say (Codex's own commands without its
    // skills), else none.
    let account = |settings: &Value| {
        (
            provider::antigravity::models(settings),
            provider::antigravity::plan(settings),
        )
    };
    let before_models = (family == "antigravity").then(|| account(&settings));
    let outdated = shared
        .borrow_mut()
        .models
        .track(&place.0, family, &settings);
    match provider::commands(family, &settings, &place.1, &outdated).await {
        _ if outdated.get() => Ok(reply(&kept.unwrap_or_else(|| json!([])))),
        Ok((list, true)) if list.is_array() => {
            shared
                .borrow_mut()
                .commands
                .insert(place, (Instant::now(), list.clone()));
            if let Some(before) = before_models
                && account(&settings) != before
                && let Ok(config) = crate::config::read(&shared.borrow().home)
            {
                shared
                    .borrow()
                    .publish("providers_snapshot_update", provider::snapshot(&config));
            }
            Ok(reply(&list))
        }
        Ok((list, false)) if list.is_array() => Ok(reply(&kept.unwrap_or(list))),
        _ => Ok(reply(&kept.unwrap_or_else(|| json!([])))),
    }
}

/// A sign-in under way, by provider ([`slow`]'s `provider.login.*`).
struct Login {
    /// How it went, once it has.
    outcome: tokio::sync::watch::Receiver<Option<Result<(), String>>>,
    /// Ends it.
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
    /// Antigravity's: where Google's reply goes back to the CLI (either
    /// `--login` code paste or loopback redirect).
    pending: Option<provider::antigravity::Pending>,
    /// Sends a validated code/URL to `agy acp --login`'s stdin (used once).
    submit: Option<UnboundedSender<String>>,
}

thread_local! {
    static LOGINS: RefCell<HashMap<String, Login>> = RefCell::new(HashMap::new());
}

/// How many of an agent's sessions, the newest, a scan for projects to
/// bring in reads.
const IMPORT_SCAN: usize = 1000;

/// How long a sign-in waits for the person.
const LOGIN_WAIT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Ends the sign-in under way for `provider`, if one is.
fn cancel_login(provider: &str) {
    LOGINS.with_borrow_mut(|logins| {
        if let Some(cancel) = logins
            .get_mut(provider)
            .and_then(|login| login.cancel.take())
        {
            let _ = cancel.send(());
        }
    });
}

/// An install's news with the providers it is for: every one of its family.
fn with_providers(home: &std::path::Path, mut install: Value) -> Value {
    let config = crate::config::read(home).unwrap_or_default();
    let family = install["family"].as_str();
    let providers: Vec<_> = provider::names(&config)
        .into_iter()
        .filter(|name| provider::family(name, &config["providers"][*name]) == family)
        .collect();
    install["providers"] = json!(providers);
    install
}

/// Tells every client how an install goes.
fn tell_install(shared: &Shared, update: Value) {
    let host = shared.borrow();
    host.publish(
        "provider.install.update",
        with_providers(&host.home, update),
    );
}

/// Answers a request that waits on something outside the service (a
/// CLI asked its version, records read from disk), with
/// nothing of the host held while it waits. `None` for any other.
pub async fn slow(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    let provider_of = |name: &str| -> Result<(Value, Option<&'static str>), String> {
        let config =
            crate::config::read(&shared.borrow().home).map_err(|error| error.to_string())?;
        let settings = config["providers"][name].clone();
        let family = provider::family(name, &settings);
        Ok((settings, family))
    };
    Some(match kind {
        // A sign-in to ChatGPT by Codex's own, for a Codex provider: where
        // to go, then (`.wait`) how it went. One at a time per provider;
        // a new one ends the one before.
        "provider.login.start.request" => async {
            let name = text(request, "provider")?;
            let (settings, family) = provider_of(name)?;
            cancel_login(name);
            let device = request["device"].as_bool().unwrap_or(false);
            // Codex's sign-in to ChatGPT, or Antigravity's to Google (either
            // `agy acp --login` code paste or loopback `.callback`).
            let (started, pending, submit, signing): (
                Value,
                _,
                Option<UnboundedSender<String>>,
                std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>>>>,
            ) = match family {
                Some("codex") => {
                    let (started, signing) = provider::codex::login(&settings, device)
                        .await
                        .map_err(|error| error.to_string())?;
                    (started, None, None, Box::pin(signing))
                }
                Some("antigravity") => {
                    let (started, pending, submit, signing) =
                        provider::antigravity::login(&settings)
                            .await
                            .map_err(|error| error.to_string())?;
                    (started, pending, submit, signing)
                }
                // Grok Build's own, with a code confirmed on xAI's page.
                Some("grok") => {
                    let (started, signing) = provider::grok::login(&settings)
                        .await
                        .map_err(|error| error.to_string())?;
                    (started, None, None, Box::pin(signing))
                }
                _ => return Err(format!("{name} does not sign in from here")),
            };
            let (done, outcome) = tokio::sync::watch::channel(None);
            let (cancel, canceled) = tokio::sync::oneshot::channel::<()>();
            let pasted = pending.is_some();
            let code_login = matches!(pending, Some(provider::antigravity::Pending::Code { .. }));
            LOGINS.with_borrow_mut(|logins| {
                logins.insert(
                    name.to_owned(),
                    Login {
                        outcome,
                        cancel: Some(cancel),
                        pending,
                        submit,
                    },
                )
            });
            let shared_done = shared.clone();
            let signed_in = name.to_owned();
            tokio::task::spawn_local(async move {
                let ended = tokio::select! {
                    ended = signing => ended,
                    _ = canceled => Err("Canceled".to_owned()),
                    _ = tokio::time::sleep(LOGIN_WAIT) => Err("The sign-in took too long".to_owned()),
                };
                if ended.is_ok() {
                    let mut host = shared_done.borrow_mut();
                    if let Ok(config) = crate::config::read(&host.home) {
                        if matches!(family, Some("antigravity" | "grok")) {
                            crate::models::watch::signed_in(
                                &shared_done, &mut host, &signed_in, &config["providers"][&signed_in],
                            );
                        }
                        host.publish("providers_snapshot_update", provider::snapshot(&config));
                    }
                }
                let _ = done.send(Some(ended));
            });
            Ok(reply(json!({"provider":name,"authUrl":started["authUrl"],
                "verificationUrl":started["verificationUrl"],"userCode":started["userCode"],
                "pasteReply":pasted,"codeLogin":code_login})))
        }
        .await,
        "provider.login.wait.request" => async {
            let name = text(request, "provider")?;
            let mut outcome = LOGINS
                .with_borrow(|logins| logins.get(name).map(|login| login.outcome.clone()))
                .ok_or("No sign-in under way")?;
            let ended = outcome
                .wait_for(Option::is_some)
                .await
                .map(|ended| ended.clone().unwrap_or(Err("Ended".into())))
                .unwrap_or(Err("Ended".into()));
            Ok(reply(json!({"provider":name,"success":ended.is_ok(),"error":ended.err()})))
        }
        .await,
        // Either the code/URL pasted for `agy acp --login`, or the loopback
        // redirect URL pasted from another device for `oauth-business`.
        "provider.login.callback.request" => async {
            let name = text(request, "provider")?;
            let pasted = text(request, "url")?;
            let pending = LOGINS
                .with_borrow(|logins| logins.get(name).and_then(|login| login.pending.clone()))
                .ok_or("No sign-in under way")?;
            let answer = provider::antigravity::reply_for(&pending, pasted)?;
            match pending {
                provider::antigravity::Pending::Code { .. } => {
                    let submit = LOGINS
                        .with_borrow_mut(|logins| {
                            logins.get_mut(name).and_then(|login| login.submit.take())
                        })
                        .ok_or("The sign-in response was already sent")?;
                    submit
                        .send(answer)
                        .map_err(|_| "Antigravity is no longer waiting for this sign-in".to_owned())?;
                }
                provider::antigravity::Pending::Loopback { .. } => {
                    provider::antigravity::forward(&answer).await?;
                }
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider.login.cancel.request" => async {
            let name = text(request, "provider")?;
            cancel_login(name);
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider.logout.request" => async {
            let name = text(request, "provider")?;
            let (settings, family) = provider_of(name)?;
            cancel_login(name);
            {
                let mut host = shared.borrow_mut();
                let home = host.home.clone();
                host.models.begin_logout(&home, name)?;
                let owned: HashSet<String> = host
                    .state
                    .agents
                    .iter()
                    .filter(|(_, record)| record["provider"].as_str() == Some(name))
                    .map(|(id, _)| id.clone())
                    .collect();
                host.sessions.retain(|agent, _| !owned.contains(agent));
            }
            tokio::task::yield_now().await;
            let result = match family {
                Some("antigravity") => provider::antigravity::logout(&settings).await,
                Some("grok") => provider::grok::logout(&settings).await,
                _ => Err(format!("{name} does not sign out from here")),
            };
            shared.borrow_mut().models.finish_logout(name);
            result?;
            if let Ok(config) = crate::config::read(&shared.borrow().home) {
                shared
                    .borrow()
                    .publish("providers_snapshot_update", provider::snapshot(&config));
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        // Installs the CLI a provider runs on this host with its own
        // installer, then says the providers again.
        "provider.install.request" => async {
            let name = text(request, "provider")?;
            let (_, family) = provider_of(name)?;
            let family =
                family.ok_or_else(|| format!("{name} is not a provider this host runs"))?;
            let program = provider::install::install(family, |update| {
                tell_install(shared, update);
            })
            .await?;
            let mut host = shared.borrow_mut();
            if let Ok(config) = crate::config::read(&host.home) {
                crate::models::watch::check(shared, &mut host, &config);
                host.publish("providers_snapshot_update", provider::snapshot(&config));
            }
            Ok(reply(
                json!({"provider":name,"path":program.display().to_string()}),
            ))
        }
        .await,
        // The installs under way on this host, for a client that was not
        // there when one began.
        "provider.installs.request" => async {
            let home = shared.borrow().home.clone();
            let installs: Vec<_> = provider::install::running()
                .into_iter()
                .map(|install| with_providers(&home, install))
                .collect();
            Ok(reply(json!({"installs":installs})))
        }
        .await,
        "provider.install.cancel.request" => async {
            let name = text(request, "provider")?;
            let (_, family) = provider_of(name)?;
            if let Some(family) = family {
                provider::install::cancel(family);
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider_diagnostic_request" => async {
            let name = text(request, "provider")?;
            let (settings, _) = provider_of(name)?;
            Ok(reply(
                json!({"provider":name,"diagnostic":provider::diagnostic(name, &settings).await}),
            ))
        }
        .await,
        // A model picker opened: what is listed stands, and newer models
        // follow as a snapshot.
        "provider.models.freshen.request" => {
            let mut host = shared.borrow_mut();
            crate::config::read(&host.home)
                .map_err(|error| error.to_string())
                .map(|config| {
                    crate::models::watch::freshen(shared, &mut host, &config);
                    reply(json!({}))
                })
        }
        "refresh_providers_snapshot_request" => async {
            let single = request["provider"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(name) = single {
                let (settings, family) = provider_of(name)?;
                if let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) = family {
                    crate::models::watch::refresh(shared, name, family, settings).await?;
                }
            } else {
                let config = crate::config::read(&shared.borrow().home)
                    .map_err(|error| error.to_string())?;
                let mut tasks = Vec::new();
                for name in provider::names(&config) {
                    let settings = &config["providers"][name];
                    let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) = provider::family(name, settings)
                    else {
                        continue;
                    };
                    if settings["enabled"] == false || provider::executable(family, settings).is_none()
                        || (matches!(family, "antigravity" | "claude")
                            && !provider::local_signed_in(family, settings))
                    {
                        continue;
                    }
                    tasks.push(crate::models::watch::refresh(shared, name, family, settings.clone()));
                }
                futures_util::future::join_all(tasks).await;
            }
            let config =
                crate::config::read(&shared.borrow().home).map_err(|error| error.to_string())?;
            let snapshot = provider::snapshot(&config);
            shared
                .borrow()
                .publish("providers_snapshot_update", snapshot.clone());
            Ok(reply(snapshot))
        }
        .await,
        // A workspace whose folder went missing gets it back: a
        // worktree's from its branch, any other as an empty folder.
        "workspace.recovery.restore.request" => {
            async {
                let id = text(request, "workspaceId")?;
                let workspace = shared
                    .borrow()
                    .state
                    .workspaces
                    .get(id)
                    .cloned()
                    .ok_or("Unknown workspace")?;
                let folder = text(&workspace, "workspaceDirectory")?;
                if std::path::Path::new(folder).exists() {
                    return Err("Its folder is there".into());
                }
                if workspace["workspaceKind"] == "worktree" {
                    let branch = workspace["gitRuntime"]["currentBranch"]
                        .as_str()
                        .unwrap_or_default();
                    crate::git::restore(text(&workspace, "projectRootPath")?, folder, branch)
                        .await?;
                } else {
                    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
                }
                {
                    let mut host = shared.borrow_mut();
                    if let Some(ws) = host.state.workspaces.get_mut(id)
                        && let Some(obj) = ws.as_object_mut()
                        && obj.remove("worktreeCleanedAt").is_some()
                    {
                        let _ = host.persist();
                    }
                }
                Ok(reply(json!({"workspaceId":id})))
            }
            .await
        }
        // Sessions the CLIs have that are not conversations here yet.
        // The projects to bring in from Claude Code's, Codex's and
        // Antigravity's own history, with their sessions Aries does not have yet.
        "import.projects.request" => {
            async {
                let known: HashSet<String> = shared
                    .borrow()
                    .state
                    .agents
                    .values()
                    .filter_map(|agent| agent.pointer("/persistence/sessionId")?.as_str().map(str::to_owned))
                    .collect();
                let config = crate::config::read(&shared.borrow().home)
                    .map_err(|error| error.to_string())?;
                let mut names = vec!["claude".to_owned(), "codex".to_owned(), "antigravity".to_owned()];
                if let Some(map) = config["providers"].as_object() {
                    for (name, settings) in map {
                        if provider::family(name, settings) == Some("antigravity")
                            && !names.iter().any(|existing| existing == name)
                        {
                            names.push(name.clone());
                        }
                    }
                }
                let mut sessions = Vec::new();
                for name in names {
                    let (settings, Some(family)) = provider_of(&name)? else {
                        continue;
                    };
                    if settings["enabled"] == false {
                        continue;
                    }
                    let found = if family == "antigravity" {
                        if provider::executable("antigravity", &settings).is_none()
                            || provider::antigravity::auth_status(&settings)["loggedIn"] != true
                        {
                            Vec::new()
                        } else {
                            provider::antigravity::list_sessions(&name, &settings, IMPORT_SCAN, "")
                                .await
                        }
                    } else {
                        tokio::task::spawn_blocking(move || {
                            crate::history::recent(&name, family, &settings, IMPORT_SCAN, "")
                        })
                        .await
                        .map_err(|error| error.to_string())?
                    };
                    sessions.extend(found.into_iter().filter(|session| {
                        session["providerHandleId"].as_str().is_some_and(|id| !known.contains(id))
                    }));
                }
                let projects = tokio::task::spawn_blocking(move || crate::history::projects(sessions))
                    .await
                    .map_err(|error| error.to_string())?;
                Ok(reply(json!({"projects":projects})))
            }
            .await
        }
        "fetch_recent_provider_sessions_request" => {
            async {
                let limit = request["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize;
                let query = request["query"].as_str().unwrap_or_default().to_owned();
                let wanted: Vec<String> = match request["providers"].as_array() {
                    Some(named) => named
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                    None => {
                        let config = crate::config::read(&shared.borrow().home)
                            .map_err(|error| error.to_string())?;
                        let mut list = vec![
                            "claude".to_owned(),
                            "codex".to_owned(),
                            "antigravity".to_owned(),
                        ];
                        if let Some(map) = config["providers"].as_object() {
                            for (name, settings) in map {
                                if provider::family(name, settings) == Some("antigravity")
                                    && !list.iter().any(|existing| existing == name)
                                {
                                    list.push(name.clone());
                                }
                            }
                        }
                        list
                    }
                };
                let known: HashSet<String> = shared
                    .borrow()
                    .state
                    .agents
                    .values()
                    .filter_map(|agent| {
                        agent
                            .pointer("/persistence/sessionId")?
                            .as_str()
                            .map(str::to_owned)
                    })
                    .collect();
                let mut entries = Vec::new();
                for name in wanted {
                    let (settings, Some(family)) = provider_of(&name)? else {
                        continue;
                    };
                    if settings["enabled"] == false {
                        continue;
                    }
                    let query = query.clone();
                    let found = if family == "antigravity" {
                        if provider::executable("antigravity", &settings).is_none()
                            || provider::antigravity::auth_status(&settings)["loggedIn"] != true
                        {
                            Vec::new()
                        } else {
                            provider::antigravity::list_sessions(&name, &settings, limit, &query)
                                .await
                        }
                    } else {
                        tokio::task::spawn_blocking(move || {
                            crate::history::recent(&name, family, &settings, limit, &query)
                        })
                        .await
                        .map_err(|error| error.to_string())?
                    };
                    entries.extend(found.into_iter().filter(|session| {
                        session["providerHandleId"]
                            .as_str()
                            .is_some_and(|id| !known.contains(id))
                    }));
                }
                entries.sort_by(|left, right| {
                    right["lastActivityAt"]
                        .as_str()
                        .cmp(&left["lastActivityAt"].as_str())
                });
                entries.truncate(limit);
                Ok(reply(json!({"entries":entries})))
            }
            .await
        }
        // The conversation may have gone on outside Aries: its CLI's record
        // was written to with no turn running here.
        "refresh_agent_request" => {
            async {
                // Brought back from the archive all the same.
                if let Err(error) = follow(shared, text(request, "agentId")?).await {
                    eprintln!("Reading what was said outside Aries: {error}");
                }
                dispatch(shared, request)
            }
            .await
        }
        // A conversation the CLI already has, taken as one of this
        // service's: by its id, with what was said read from its record
        // (or loaded via ACP `session/load` for Antigravity).
        "import_agent_request" => {
            async {
                let provider = text(request, "providerId")?.to_owned();
                let handle = text(request, "providerHandleId")?.to_owned();
                let cwd = text(request, "cwd")?.to_owned();
                let (settings, family) = provider_of(&provider)?;
                let family = family
                    .filter(|_| settings["enabled"] != false)
                    .ok_or("Unknown provider")?;
                if let Some(known) = shared.borrow().state.agents.values().find(|agent| {
                    agent["provider"] == provider
                        && agent
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            == Some(handle.as_str())
                }) {
                    return Ok(envelope(
                        "status",
                        json!({"requestId":request["requestId"],"status":"agent_resumed","agent":known}),
                    ));
                }
                let said = if family == "antigravity" {
                    provider::antigravity::load_session(&settings, &cwd, &handle).await?
                } else {
                    let (settings, handle) = (settings.clone(), handle.clone());
                    tokio::task::spawn_blocking(move || {
                        crate::history::read(family, &settings, &handle)
                    })
                    .await
                    .map_err(|error| error.to_string())?
                };
                if said.is_empty() {
                    return Err("That session has no record on this host".into());
                }
                // The model and effort it ran on last, where its agent still offers them; else
                // those asked for (the client's default for new conversations).
                let (model, thinking) = {
                    let (settings, handle) = (settings.clone(), handle.clone());
                    let asked = (
                        request["modelId"].as_str().filter(|id| !id.is_empty()).map(str::to_owned),
                        request["thinkingOptionId"].as_str().filter(|id| !id.is_empty()).map(str::to_owned),
                    );
                    tokio::task::spawn_blocking(move || {
                        let (model, effort) = crate::history::last_choice(family, &settings, &handle);
                        crate::models::kept_choice(model, effort, &crate::models::list(family, &settings), asked)
                    })
                    .await
                    .map_err(|error| error.to_string())?
                };
                let title: String = said
                    .iter()
                    .find(|item| item["type"] == "user_message")
                    .and_then(|item| item["text"].as_str())
                    .or_else(|| request["title"].as_str())
                    .unwrap_or_default()
                    .chars()
                    .take(72)
                    .collect();
                let mut host = shared.borrow_mut();
                if let Some(known) = host.state.agents.values().find(|agent| {
                    agent["provider"] == provider
                        && agent
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            == Some(handle.as_str())
                }) {
                    return Ok(envelope(
                        "status",
                        json!({"requestId":request["requestId"],"status":"agent_resumed","agent":known}),
                    ));
                }
                let project = host.state.project(&cwd)?;
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                let workspace = host.state.workspace(&project);
                let agent_id = id();
                let created = now();
                let agent = json!({"id":agent_id,"provider":provider,"cwd":workspace["workspaceDirectory"],
                    "workspaceId":workspace["id"],"status":"idle","labels":{},"persistence":{"sessionId":handle},
                    "model":model,"thinkingOptionId":thinking,
                    "currentModeId":provider::mode(family, request["modeId"].as_str()),"availableModes":provider::modes(family),
                    "pendingPermissions":[],"title":title,"createdAt":created,"updatedAt":created});
                host.state.agents.insert(agent_id.clone(), agent);
                if family == "antigravity" {
                    let path = host.home.join("timelines").join(format!("{agent_id}.jsonl"));
                    if let Ok(mut timeline) = host.load_timeline_locked(path) {
                        for item in &said {
                            timeline.push(item);
                        }
                        let _ = save_timeline_with(
                            &host.io_lock,
                            &host.timeline_io_gen,
                            &mut timeline,
                        );
                        host.insert_timeline(agent_id.clone(), timeline);
                    }
                }
                host.persist().map_err(|error| error.to_string())?;
                host.publish(
                    "workspace_update",
                    json!({"kind":"upsert","workspace":workspace}),
                );
                host.update_agent(&agent_id);
                Ok(envelope(
                    "status",
                    json!({"requestId":request["requestId"],"status":"agent_created","agent":host.state.agents[&agent_id]}),
                ))
            }
            .await
        }
        // Conversations deleted for good, out of the archive: all of them
        // or, when one is not in it (restored meanwhile), none. Also garbage-collects
        // associated git worktrees, `aries/worker-*` branches, isolated run directories,
        // and collaboration boards owned by permanently deleted root agents.
        "delete_agents_request" => async {
            let (gone, git_cleanups, dirs_to_remove, run_dirs_to_remove, home) = {
                let mut host = shared.borrow_mut();
                let mut gone: Vec<String> = Vec::new();
                for id in request["agentIds"].as_array().ok_or("Missing agentIds")? {
                    let id = id.as_str().ok_or("Invalid agentIds")?;
                    let Some(agent) = host.state.agents.get(id) else {
                        continue;
                    };
                    if agent["archivedAt"].is_null() {
                        return Err("Only an archived conversation can be deleted".into());
                    }
                    for id in std::iter::once(id.to_owned())
                        .chain(crate::orchestration::workers_under(&host.state, id))
                    {
                        if !gone.contains(&id) {
                            gone.push(id);
                        }
                    }
                }

                let mut git_cleanups: Vec<(String, Option<String>, Option<String>)> = Vec::new();
                let mut run_dirs: Vec<String> = Vec::new();
                let mut board_roots: Vec<String> = Vec::new();
                for id in &gone {
                    if let Some(agent) = host.state.agents.get(id) {
                        let wt_dir = agent
                            .pointer("/lineage/worktreeDir")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        let wt_branch = agent
                            .pointer("/lineage/worktreeBranch")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        if wt_dir.is_some() || wt_branch.is_some() {
                            let repo_root = agent
                                .pointer("/lineage/repoRoot")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .or_else(|| {
                                    agent
                                        .pointer("/lineage/workspaceDir")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.is_empty())
                                })
                                .or(wt_dir.as_deref())
                                .unwrap_or_default()
                                .to_owned();
                            if !repo_root.is_empty() {
                                git_cleanups.push((repo_root, wt_dir, wt_branch));
                            }
                        }
                        if let Some(run_dir) = agent
                            .pointer("/lineage/runDir")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            run_dirs.push(run_dir.to_owned());
                        }
                        if let Some(root_id) = agent
                            .pointer("/lineage/rootAgentId")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            && (!host.state.agents.contains_key(root_id)
                                || gone.iter().any(|g| g == root_id))
                            && (host.state.boards.contains_key(root_id)
                                || crate::orchestration::board_dir(&host.home, root_id).exists())
                            && !board_roots.iter().any(|b| b == root_id)
                        {
                            board_roots.push(root_id.to_owned());
                        }
                    }
                    if (host.state.boards.contains_key(id)
                        || crate::orchestration::board_dir(&host.home, id).exists())
                        && !board_roots.iter().any(|b| b == id)
                    {
                        board_roots.push(id.clone());
                    }
                }

                struct SurvivorRefs {
                    paths: Vec<std::path::PathBuf>,
                    root_ids: Vec<String>,
                }
                let survivor_refs = {
                    let mut paths = Vec::new();
                    let mut root_ids = Vec::new();
                    for (aid, agent) in &host.state.agents {
                        if gone.contains(aid) {
                            continue;
                        }
                        for p in [
                            agent["cwd"].as_str(),
                            agent.pointer("/lineage/runDir").and_then(Value::as_str),
                        ]
                        .into_iter()
                        .flatten()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        {
                            let pb = std::path::PathBuf::from(p);
                            paths.push(std::fs::canonicalize(&pb).unwrap_or(pb));
                        }
                        for rid in [
                            agent.pointer("/lineage/rootAgentId").and_then(Value::as_str),
                            agent["parentAgentId"].as_str(),
                            agent.pointer("/lineage/parentAgentId").and_then(Value::as_str),
                        ]
                        .into_iter()
                        .flatten()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        {
                            root_ids.push(rid.to_owned());
                        }
                    }
                    SurvivorRefs { paths, root_ids }
                };

                let mut removed_boards: Vec<String> = Vec::new();
                let mut dirs_to_remove: Vec<PathBuf> = Vec::new();
                let mut run_dirs_to_remove: Vec<String> = Vec::new();
                let home = host.home.clone();
                for run_dir in run_dirs {
                    let pb = std::path::PathBuf::from(&run_dir);
                    let canon = std::fs::canonicalize(&pb).unwrap_or(pb);
                    let used_by_survivor = survivor_refs
                        .paths
                        .iter()
                        .any(|sp| sp == &canon || sp.starts_with(&canon));
                    if !used_by_survivor {
                        run_dirs_to_remove.push(run_dir);
                    }
                }
                for board_id in board_roots {
                    let bdir = crate::orchestration::board_dir(&home, &board_id);
                    let canon_bdir = std::fs::canonicalize(&bdir).unwrap_or_else(|_| bdir.clone());
                    let has_surviving_path = survivor_refs
                        .paths
                        .iter()
                        .any(|sp| sp.starts_with(&canon_bdir) || sp.starts_with(&bdir));
                    let has_surviving_ref = survivor_refs.root_ids.iter().any(|r| r == &board_id);
                    if !has_surviving_path && !has_surviving_ref {
                        let (existed, dir) = crate::orchestration::take_board_for_root(
                            &home,
                            &mut host.state,
                            &board_id,
                        );
                        if existed {
                            removed_boards.push(board_id);
                        }
                        if let Some(dir) = dir {
                            dirs_to_remove.push(dir);
                        }
                    } else if has_surviving_path && !has_surviving_ref {
                        let (existed, dir) = crate::orchestration::take_board_shared_only(
                            &home,
                            &mut host.state,
                            &board_id,
                        );
                        if existed {
                            removed_boards.push(board_id);
                        }
                        if let Some(dir) = dir {
                            dirs_to_remove.push(dir);
                        }
                    }
                }

                tell_codex(&host, &gone, &Told::Archived(false));
                host.forget(&gone).map_err(|error| error.to_string())?;
                for agent in &gone {
                    host.publish("agent_update", json!({"kind":"remove","agentId":agent}));
                }
                for board_id in removed_boards {
                    host.publish("board_update", json!({"kind":"remove","boardId":board_id}));
                }
                (gone, git_cleanups, dirs_to_remove, run_dirs_to_remove, home)
            };

            for run_dir in run_dirs_to_remove {
                crate::orchestration::remove_isolated_run_dir_async(&home, &run_dir).await;
            }
            crate::orchestration::remove_dirs_blocking(dirs_to_remove).await;
            for (root, wt_dir, wt_branch) in git_cleanups {
                if let Some(dir) = wt_dir {
                    let _ = crate::git::remove_worker_worktree(&root, &dir, true).await;
                }
                if let Some(branch) = wt_branch {
                    let _ = crate::git::delete_worker_branch(&root, &branch).await;
                }
            }
            Ok(reply(json!({"agentIds": gone})))
        }
        .await,
        "worktrees.storage.request" => crate::worktree_gc::storage_report(shared).await.map(reply),
        "worktrees.cleanup.request" => crate::worktree_gc::cleanup_all_eligible(shared).await.map(reply),
        _ => return None,
    })
}

pub fn dispatch(shared: &Shared, request: &Value) -> Result<Value, String> {
    if let Some(res) = crate::orchestration::handle_sync(shared, request) {
        return res;
    }
    answer(shared, request, None)
}

/// Ensures a workspace and its owning project are active (unarchived),
/// returning any records whose `archivedAt` was cleared so callers can publish
/// updates in parent-before-child order without duplicate broadcasts.
fn activate_workspace_ancestors(
    host: &mut Host,
    workspace_id: &str,
) -> (Option<Value>, Option<Value>) {
    let Some(workspace) = host.state.workspaces.get_mut(workspace_id) else {
        return (None, None);
    };
    let restored_workspace = if !workspace["archivedAt"].is_null() {
        workspace["archivedAt"] = Value::Null;
        Some(workspace.clone())
    } else {
        None
    };
    let project_id = workspace["projectId"].as_str().map(str::to_owned);
    let restored_project = project_id
        .as_deref()
        .and_then(|id| host.state.projects.get_mut(id))
        .filter(|project| !project["archivedAt"].is_null())
        .map(|project| {
            project["archivedAt"] = Value::Null;
            project.clone()
        });
    (restored_project, restored_workspace)
}

/// Archives every active agent belonging to any workspace in `workspace_ids`,
/// drops their running sessions, and cascades archival to unpromoted child
/// workers. Returns `(archived_workspace_agents, archived_child_workers)`.
fn archive_workspace_agents(
    host: &mut Host,
    workspace_ids: &HashSet<String>,
    at: &Value,
) -> (Vec<String>, Vec<String>) {
    let mut changed = Vec::new();
    for (agent_id, agent) in host.state.agents.iter_mut().filter(|(_, agent)| {
        agent["workspaceId"]
            .as_str()
            .is_some_and(|id| workspace_ids.contains(id))
            && agent["archivedAt"].is_null()
    }) {
        host.settling_workers.remove(agent_id);
        host.compacted_agents.remove(agent_id);
        agent["archivedAt"] = at.clone();
        agent["status"] = json!("idle");
        agent["pendingPermissions"] = json!([]);
        crate::orchestration::execution::mark_archived(agent);
        changed.push(agent_id.clone());
    }
    let mut archived_children = Vec::new();
    for agent_id in &changed {
        host.drop_session(agent_id);
        archived_children.extend(crate::orchestration::on_parent_archive(host, agent_id));
    }
    host.notify_worker_waiters();
    (changed, archived_children)
}

/// `made`: the worktree checked out for the workspace this request
/// creates, when it asks for one (`create`).
fn answer(shared: &Shared, request: &Value, mut made: Option<Value>) -> Result<Value, String> {
    let mut host = shared.borrow_mut();
    let kind = text(request, "type")?;
    let mut response = kind.replace("request", "response");
    let mut force_canceled: Vec<String> = Vec::new();
    let mut flush_parents: Vec<String> = Vec::new();
    let mut archived_workspaces_cleanup: Vec<String> = Vec::new();
    let mut archived_workers_cleanup: Vec<String> = Vec::new();
    let mut trigger_worktree_sweep = false;
    let mut trigger_habit_analyze = false;
    let mut payload = match kind {
        "session.events.set_subscription.request" | "agent.timeline.set_subscription.request" => {
            json!({})
        }
        "project.list.request" => {
            json!({"projects": host.state.projects.values().filter(|project|project["archivedAt"].is_null()).collect::<Vec<_>>()})
        }
        "fetch_workspaces_request" => {
            json!({"entries":host.state.workspaces.values().filter(|workspace|workspace["archivedAt"].is_null()).collect::<Vec<_>>()})
        }
        "fetch_agents_request" => {
            let entries = enrich_batch(
                &host.home,
                &host.state,
                host.state
                    .agents
                    .values()
                    .filter(|agent| agent["archivedAt"].is_null()),
            );
            json!({"entries":entries})
        }
        "fetch_agent_request" => {
            let agent = host
                .state
                .agents
                .get(text(request, "agentId")?)
                .ok_or("Unknown agent")?;
            json!({"agent":enrich_agent(&host.home, &host.state, agent)})
        }
        "get_providers_snapshot_request" => {
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            crate::models::watch::check(shared, &mut host, &config);
            provider::snapshot(&config)
        }
        "experiments.get.request" | "experiments.set.request" => {
            let config = if kind == "experiments.set.request" {
                let patch = crate::experiments::patch(request)?;
                let config =
                    crate::config::update(&host.home, &patch).map_err(|error| error.to_string())?;
                host.experiments_changed(&config)?;
                if crate::habits::Settings::from_config(&config).enabled
                    && crate::habits::load(&host.home).last_analyzed_at.is_none()
                {
                    trigger_habit_analyze = true;
                }
                config
            } else {
                crate::config::read(&host.home).map_err(|error| error.to_string())?
            };
            json!({"experiments":config["experiments"]})
        }
        "get_daemon_config_request" => {
            json!({"config":crate::config::read(&host.home).map_err(|error|error.to_string())?})
        }
        "set_daemon_config_request" => {
            let config = crate::config::update(&host.home, &request["config"])
                .map_err(|error| error.to_string())?;
            // Turned off: nor does what already waits for a limit go on.
            if !crate::limits::enabled(&config) {
                let waiting: Vec<String> = host
                    .state
                    .agents
                    .iter_mut()
                    .filter_map(|(id, agent)| crate::limits::forget(agent).then(|| id.clone()))
                    .collect();
                if !waiting.is_empty() {
                    host.persist().map_err(|error| error.to_string())?;
                }
                host.update_agents(&waiting);
            }
            if request["config"].get("experiments").is_some() {
                host.experiments_changed(&config)?;
                if crate::habits::Settings::from_config(&config).enabled
                    && crate::habits::load(&host.home).last_analyzed_at.is_none()
                {
                    trigger_habit_analyze = true;
                }
            }
            host.restart_idle_sessions();
            if request["config"].get("providers").is_some()
                || request["config"].get("removeProviders").is_some()
            {
                crate::models::watch::check(shared, &mut host, &config);
            }
            host.publish("providers_snapshot_update", provider::snapshot(&config));
            if request["config"].get("todo").is_some() {
                host.publish("todo_update", json!({}));
            }
            if request["config"].get("archivedWorktreeCleanup").is_some()
                || request["config"]
                    .pointer("/orchestration/autoCleanupSettledWorktrees")
                    .is_some()
            {
                trigger_worktree_sweep = true;
            }
            json!({"config":config})
        }
        // `scope` "all": what every conversation made, on every project,
        // with no conversation named (the Artifacts page the sidebar opens).
        "agent.artifacts.request" if request["scope"] == "all" => {
            json!({"scope":"all","artifacts":host.artifacts_all()})
        }
        // What a conversation made (`scope` "agent"), or every conversation
        // of its project ("project"): the files their records say they
        // wrote or named, that are on this computer now, newest first.
        "agent.artifacts.request" => {
            let agent = text(request, "agentId")?;
            let artifacts = host.artifacts(agent, request["scope"] == "project")?;
            json!({"agentId":agent,"scope":request["scope"],"artifacts":artifacts})
        }
        "fetch_agent_timeline_request" => {
            let agent = text(request, "agentId")?;
            let epoch = host.epoch(agent);
            let mut page = host.timeline(agent)?.page(&epoch, request);
            page["agent"] = enrich_agent(&host.home, &host.state, &host.state.agents[agent]);
            page
        }
        // A call whole, for one a brief page of the timeline cut.
        "agent.tool_call.get.request" => {
            let (agent, call) = (text(request, "agentId")?, text(request, "callId")?);
            let item = host
                .timeline(agent)?
                .call(call)
                .map(crate::orchestration::brief::enrich_item)
                .ok_or("That call is not in this conversation")?;
            json!({"agentId":agent,"item":item})
        }
        // A message's pictures: kept here when it was sent, else in
        // Claude Code's record of it.
        "agent.pictures.request" => {
            let (agent, message) = (text(request, "agentId")?, text(request, "messageId")?);
            let mut pictures = crate::pictures::kept(&host.home, agent, message);
            if pictures.is_empty() {
                pictures = host.claude_pictures(agent, message);
            }
            json!({"agentId":agent,"messageId":message,"pictures":pictures})
        }
        "daemon.get_pairing_offer.request" => json!({"relayEnabled":false,"url":null}),
        // Back to before a message: asked of the agent's session, which
        // answers when it is done (`Event::Rewound`).
        "agent.rewind.request" => {
            let (agent_id, message) = (text(request, "agentId")?, text(request, "messageId")?);
            let mode = request["mode"].as_str().unwrap_or("conversation");
            let (files, conversation) = (mode != "conversation", mode != "files");
            if host
                .state
                .agents
                .get(agent_id)
                .is_some_and(|agent| agent["status"] == "running")
            {
                return Err("The agent is working: stop it first".into());
            }
            let turns = host.timeline(agent_id)?.turns_from(message);
            if turns == 0 {
                return Err("That message is not in this conversation".into());
            }
            if host
                .state
                .agents
                .get_mut(agent_id)
                .is_some_and(crate::limits::forget)
            {
                host.update_agent(agent_id);
            }
            let commands = session(shared, &mut host, agent_id)?;
            host.rewinds.insert(
                agent_id.to_owned(),
                (
                    request["requestId"].clone(),
                    message.to_owned(),
                    conversation,
                ),
            );
            let asked = commands.send(Command::Rewind {
                message: message.to_owned(),
                turns,
                files,
                conversation,
            });
            if asked.is_err() {
                host.rewinds.remove(agent_id);
                return Err("The agent's session ended".into());
            }
            return Ok(envelope(
                "agent.rewind.accepted",
                json!({"agentId":agent_id}),
            ));
        }
        // What was said, as a file a new conversation is given to read.
        "agent.fork_context.request" => {
            let agent_id = text(request, "agentId")?;
            let title = host.state.agents.get(agent_id).ok_or("Unknown agent")?["title"]
                .as_str()
                .unwrap_or("conversation")
                .to_owned();
            let mut words = format!("# {title}\n\nAn earlier conversation, for context.\n");
            let mut count = 0;
            for item in host.timeline(agent_id)?.items() {
                let said = item["text"].as_str().unwrap_or_default().trim();
                match item["type"].as_str() {
                    Some("user_message") if !said.is_empty() => {
                        words.push_str(&format!("\n## User\n\n{said}\n"))
                    }
                    Some("assistant_message") if !said.is_empty() => {
                        words.push_str(&format!("\n## Assistant\n\n{said}\n"))
                    }
                    Some("tool_call") => {
                        let what = ["command", "filePath", "query", "url", "description"]
                            .iter()
                            .find_map(|key| item["detail"][*key].as_str())
                            .unwrap_or_default();
                        words.push_str(&format!(
                            "\n- {} {what}\n",
                            item["name"].as_str().unwrap_or("tool")
                        ));
                    }
                    _ => continue,
                }
                count += 1;
            }
            if let Some(subagents) =
                crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
            {
                words.push('\n');
                words.push_str(&subagents);
                words.push('\n');
            }
            let uploads = host.home.join("uploads");
            std::fs::create_dir_all(&uploads).map_err(|error| error.to_string())?;
            let name = format!("{}.md", id());
            crate::state::write(&uploads, &name, words.as_bytes())
                .map_err(|error| error.to_string())?;
            let path =
                std::fs::canonicalize(uploads.join(&name)).map_err(|error| error.to_string())?;
            json!({"agentId":agent_id,"itemCount":count,"error":null,
                "attachment":{"type":"file","path":path,"fileName":format!("{}.md", title.chars().take(40).collect::<String>().replace('/', "-")),
                    "mimeType":"text/markdown","size":words.len()}})
        }
        "agent.background_work.list.request" => {
            let agent_id = text(request, "agentId")?;
            json!({"agentId":agent_id,"items":host.background.get(agent_id).cloned().unwrap_or_else(|| json!([]))})
        }
        "agent.background_work.stop.request" => {
            let agent_id = text(request, "agentId")?;
            let task = request["stopToken"]
                .as_str()
                .or(request["itemId"].as_str())
                .ok_or("Missing itemId")?;
            let told = host.sessions.get(agent_id).is_some_and(|session| {
                session
                    .commands
                    .send(Command::StopTask(task.to_owned()))
                    .is_ok()
            });
            if !told {
                return Err("Nothing of this agent's is running".into());
            }
            json!({"agentId":agent_id})
        }
        "provider.mcp.list.request" => {
            let name = text(request, "provider")?;
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][name];
            let family = provider::family(name, settings).ok_or("Unknown provider")?;
            let cwd = request["cwd"].as_str();
            let servers = match family {
                "antigravity" => provider::antigravity::list_mcp_servers(settings, cwd),
                _ => return Err(format!("{name} MCP servers are not managed here")),
            };
            json!({"provider":name,"servers":servers})
        }
        "provider.mcp.mutate.request" => {
            let name = text(request, "provider")?;
            let action = text(request, "action")?;
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][name];
            let family = provider::family(name, settings).ok_or("Unknown provider")?;
            let cwd = request["cwd"].as_str();
            let servers = match family {
                "antigravity" => {
                    provider::antigravity::mutate_mcp_server(settings, action, request, cwd)?
                }
                _ => return Err(format!("{name} MCP servers are not managed here")),
            };
            // Drop idle sessions for this provider so the next turn picks up the updated MCP config.
            let agents = &host.state.agents;
            let keep: HashSet<String> = host
                .sessions
                .keys()
                .filter(|agent| {
                    agents.get(*agent).is_some_and(|record| {
                        record["provider"] != name || record["status"] == "running"
                    })
                })
                .cloned()
                .collect();
            host.sessions.retain(|agent, _| keep.contains(agent));
            json!({"provider":name,"servers":servers})
        }
        // The service ships with the app: its newer version is the
        // app's, and starting again is how it is taken up.
        "restart_server_request" | "daemon.update.request" => {
            host.restart = true;
            json!({"status":"restarting"})
        }
        "agent.provider_subagents.list.request" => {
            let parent = text(request, "parentAgentId")?;
            host.sync_antigravity_subagents_from_disk(parent);
            json!({"parentAgentId":parent,
                "subagents":host.state.subagents.get(parent).cloned().unwrap_or_default()})
        }
        "agent.provider_subagents.timeline.get.request" => {
            let (parent, started) = (
                text(request, "parentAgentId")?,
                text(request, "subagentId")?,
            );
            // Provider's own on-disk record of the subagent (Claude Code or
            // Antigravity): complete, and the only source for background agents.
            if let Some(items) = host.provider_subagent(parent, started) {
                let limit = request["limit"].as_u64().unwrap_or(300).clamp(1, 1000) as usize;
                let from = items.len().saturating_sub(limit);
                let rows: Vec<Value> = items[from..]
                    .iter()
                    .map(|item| json!({"item":item}))
                    .collect();
                json!({"parentAgentId":parent,"subagentId":started,"rows":rows,"hasOlder":from > 0})
            } else {
                let page = host.subtimeline(parent, started)?.page(started, request);
                json!({"parentAgentId":parent,"subagentId":started,"rows":page["entries"],"hasOlder":page["hasOlder"]})
            }
        }
        "list_provider_features_request" => {
            let draft = &request["draftConfig"];
            let provider = draft["provider"]
                .as_str()
                .or_else(|| request["provider"].as_str())
                .unwrap_or_default();
            let cwd = draft["cwd"].as_str().or_else(|| request["cwd"].as_str());
            let values = if draft["featureValues"].is_object() {
                &draft["featureValues"]
            } else {
                &request["featureValues"]
            };
            let features = if provider.is_empty() {
                Vec::new()
            } else {
                provider_features(&host.home, provider, cwd, values)
            };
            json!({"provider":provider,"features":features})
        }
        // The plan's limit is near: the app watches the plans, the push
        // goes from here.
        "aries.push.usage.request" => {
            host.push.usage(
                text(request, "label")?,
                request["percent"].as_u64().unwrap_or(0) as u32,
                request["ends"].as_str(),
            );
            json!({})
        }
        "fetch_agent_history_request" => {
            let query = request["search"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase();
            let mut entries: Vec<_> = host
                .state
                .agents
                .values()
                .filter(|agent| {
                    agent["title"]
                        .as_str()
                        .unwrap_or_default()
                        .to_lowercase()
                        .contains(&query)
                })
                .collect();
            entries.sort_by(|left, right| {
                right["updatedAt"].as_str().cmp(&left["updatedAt"].as_str())
            });
            // Where each one ran, archived workspaces too: their project and branch.
            let workspaces: Vec<_> = entries
                .iter()
                .filter_map(|agent| agent["workspaceId"].as_str())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .filter_map(|id| host.state.workspaces.get(id))
                .cloned()
                .collect();
            let enriched = enrich_batch(&host.home, &host.state, entries);
            json!({"entries":enriched,"workspaces":workspaces})
        }
        "update_agent_request"
        | "set_agent_model_request"
        | "set_agent_mode_request"
        | "set_agent_thinking_request"
        | "set_agent_feature_request"
        | "set_agent_additional_directories_request"
        | "archive_agent_request"
        | "clear_agent_attention"
        | "refresh_agent_request" => {
            let agent_id = text(request, "agentId")?;
            let host = &mut *host;
            let home = host.home.clone();
            let agent = host.state.agents.get_mut(agent_id).ok_or("Unknown agent")?;
            // Told to the agent's session if it has one; one started
            // later starts with what its record says.
            let tell = |command: Command| {
                if host.behind.contains(agent_id)
                    && matches!(command, Command::Model(_) | Command::Thinking(_))
                {
                    return;
                }
                if let Some(session) = host.sessions.get(agent_id) {
                    let _ = session.commands.send(command);
                }
            };
            let chosen = |key: &str| {
                request[key]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            };
            let mut restored = false;
            let mut archived = false;
            let mut archived_parent: Option<String> = None;
            let mut renamed = None;
            let mut restart_if_idle = false;
            let mut dismiss_paused: Option<bool> = None;
            match kind {
                "archive_agent_request" => {
                    archived_parent = agent
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned);
                    host.settling_workers.remove(agent_id);
                    host.compacted_agents.remove(agent_id);
                    crate::orchestration::execution::clear_settling(agent);
                    agent["archivedAt"] = now();
                    agent["status"] = json!("idle");
                    agent["pendingPermissions"] = json!([]);
                    crate::orchestration::execution::mark_archived(agent);
                    crate::limits::forget(agent);
                    archived = true;
                }
                "set_agent_model_request" => {
                    agent["model"] = request["modelId"].clone();
                    tell(Command::Model(chosen("modelId")));
                }
                "set_agent_thinking_request" => {
                    agent["thinkingOptionId"] = request["thinkingOptionId"].clone();
                    tell(Command::Thinking(chosen("thinkingOptionId")));
                }
                "set_agent_mode_request" => {
                    let mode = text(request, "modeId")?;
                    if agent.pointer("/lineage/isolation").and_then(Value::as_str)
                        == Some("shared-readonly")
                        && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                            == Some("supervised")
                    {
                        return Err("Read-only workers cannot change permission mode".into());
                    }
                    if !agent["availableModes"]
                        .as_array()
                        .is_some_and(|modes| modes.iter().any(|known| known["id"] == mode))
                    {
                        return Err("This agent has no such mode".into());
                    }
                    agent["currentModeId"] = json!(mode);
                    tell(Command::Mode(mode.to_owned()));
                }
                "set_agent_feature_request" => {
                    let feature_id = text(request, "featureId")?;
                    if !agent["featureValues"].is_object() {
                        agent["featureValues"] = feature_values_of(agent);
                    }
                    agent["featureValues"][feature_id] = request["value"].clone();
                    if let Some(provider) = agent["provider"].as_str().map(str::to_owned) {
                        let cwd = agent["cwd"].as_str().map(str::to_owned);
                        let features = provider_features(
                            &home,
                            &provider,
                            cwd.as_deref(),
                            &agent["featureValues"],
                        );
                        agent["features"] = Value::Array(features);
                    }
                    restart_if_idle = true;
                }
                "set_agent_additional_directories_request" => {
                    let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
                    let dirs = normalize_dirs(&request["additionalDirectories"], &cwd);
                    agent["additionalDirectories"] = json!(dirs);
                    restart_if_idle = true;
                }
                "clear_agent_attention" => {
                    agent["requiresAttention"] = json!(false);
                    if request["dismissCollaboration"] == true {
                        let was_collaboration_stopped = agent["collaborationStopped"] == true;
                        let was_breaker = agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                            >= crate::orchestration::MAX_CONSECUTIVE_FAILURES;
                        if was_collaboration_stopped {
                            agent["collaborationStopped"] = json!(false);
                        }
                        if was_breaker {
                            agent["consecutiveWorkerFailures"] = json!(0);
                        }
                        if was_collaboration_stopped || was_breaker {
                            dismiss_paused = Some(was_collaboration_stopped);
                        }
                    }
                }
                "refresh_agent_request" => {
                    if request["restore"] == true {
                        agent["archivedAt"] = Value::Null;
                        restored = true;
                    }
                }
                _ => {
                    if let Some(name) = request["name"].as_str() {
                        agent["title"] = json!(name);
                        agent["titleCustom"] = json!(true);
                        renamed = Some(name.to_owned());
                    }
                    if let Some(labels) = request["labels"].as_object() {
                        if !agent["labels"].is_object() {
                            agent["labels"] = json!({});
                        }
                        for (key, value) in labels {
                            agent["labels"][key] = value.clone()
                        }
                    }
                    if request["additionalDirectories"].is_array() {
                        let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
                        let dirs = normalize_dirs(&request["additionalDirectories"], &cwd);
                        agent["additionalDirectories"] = json!(dirs);
                        restart_if_idle = true;
                    }
                }
            }
            let dismissed_descendants = if let Some(was_collaboration_stopped) = dismiss_paused {
                crate::orchestration::on_dismiss_collaboration(
                    host,
                    agent_id,
                    was_collaboration_stopped,
                )
            } else {
                Vec::new()
            };
            if archived {
                host.drop_session(agent_id);
                let children = crate::orchestration::on_parent_archive(host, agent_id);
                archived_workers_cleanup.extend(children);
                if host.state.agents[agent_id]["lineage"].is_object() {
                    archived_workers_cleanup.push(agent_id.to_owned());
                }
                host.notify_worker_waiters();
                if let Some(parent_id) = archived_parent {
                    flush_parents.push(parent_id);
                }
            }
            // A worktree whose last conversation is put away goes with it,
            // as when its own row is archived: left, it is a row that shows
            // only its branch's name. Archived at the conversation's time,
            // so undoing the workspace's archive brings that one back too.
            let mut emptied = None;
            if archived
                && let Some(workspace_id) = host.state.agents[agent_id]["workspaceId"]
                    .as_str()
                    .map(str::to_owned)
                && let Some(workspace) = host.state.workspaces.get(&workspace_id)
                && workspace["workspaceKind"] == "worktree"
                && workspace["archivedAt"].is_null()
                && workspace["pinnedAt"].is_null()
                && !host.state.agents.values().any(|agent| {
                    agent["workspaceId"] == workspace_id.as_str() && agent["archivedAt"].is_null()
                })
            {
                let at = host.state.agents[agent_id]["archivedAt"].clone();
                host.state.workspaces.get_mut(&workspace_id).unwrap()["archivedAt"] = at;
                archived_workspaces_cleanup.push(workspace_id.clone());
                emptied = Some(workspace_id);
            }
            if restart_if_idle && host.state.agents[agent_id]["status"] != "running" {
                host.sessions.remove(agent_id);
            }
            // A conversation taken out of the archive comes back with its
            // workspace (and its project): archived with it, the workspace
            // is listed to no client, and the conversation had nowhere to
            // show. The workspace's other conversations stay archived.
            let mut back = Vec::new();
            if restored
                && let Some(workspace_id) = host.state.agents[agent_id]["workspaceId"]
                    .as_str()
                    .map(str::to_owned)
            {
                let (project, workspace) = activate_workspace_ancestors(host, &workspace_id);
                if let Some(project) = project {
                    back.push(("project.update", json!({"kind":"upsert","project":project})));
                }
                if let Some(workspace) = workspace {
                    back.push((
                        "workspace_update",
                        json!({"kind":"upsert","workspace":workspace}),
                    ));
                }
            }
            host.persist().map_err(|error| error.to_string())?;
            if kind == "archive_agent_request" || restored {
                tell_codex(host, &[agent_id.to_owned()], &Told::Archived(!restored));
            }
            if let Some(name) = renamed {
                tell_codex(host, &[agent_id.to_owned()], &Told::Named(name));
            }
            for (kind, payload) in back {
                host.publish(kind, payload);
            }
            let mut updated_ids = Vec::with_capacity(1 + dismissed_descendants.len());
            updated_ids.push(agent_id.to_owned());
            updated_ids.extend(dismissed_descendants.iter().cloned());
            host.update_agents(&updated_ids);
            if let Some(id) = emptied {
                host.publish("workspace_update", json!({"kind":"remove","id":id}));
            }
            json!({"agent":enrich_agent(&host.home, &host.state, &host.state.agents[agent_id])})
        }
        // `delete_agents_request` is handled asynchronously in `host::slow` so
        // git worktree/branch garbage collection never blocks the event loop.
        // The client's answer to what an agent asked. The session says
        // when it is settled; with no session left to tell (the service
        // started again since), it is settled here.
        // Someone started on an answer to a question that would have been
        // let go unanswered: it waits for them now.
        "agent_permission_snooze" => {
            let agent_id = text(request, "agentId")?.to_owned();
            let permission = text(request, "requestId")?.to_owned();
            let snoozed = host
                .state
                .agents
                .get_mut(&agent_id)
                .and_then(|record| record["pendingPermissions"].as_array_mut())
                .and_then(|asked| {
                    asked
                        .iter_mut()
                        .find(|asked| asked["id"] == permission.as_str())
                })
                .and_then(|asked| asked.as_object_mut()?.remove("autoResolveAt"))
                .is_some();
            if snoozed {
                host.update_agent(&agent_id);
            }
            return Ok(envelope(
                "agent_permission_snoozed",
                json!({"agentId":agent_id,"requestId":permission}),
            ));
        }
        "agent_permission_response" => {
            let agent_id = text(request, "agentId")?.to_owned();
            let permission = text(request, "requestId")?.to_owned();
            let told = host.sessions.get(&agent_id).is_some_and(|session| {
                session
                    .commands
                    .send(Command::Answer {
                        id: permission.clone(),
                        response: request["response"].clone(),
                    })
                    .is_ok()
            });
            if !told {
                host.heard(&agent_id, Event::Settled(permission.clone()));
                let shared_cb = shared.clone();
                let agent_cb = agent_id.clone();
                tokio::task::spawn_local(async move {
                    crate::orchestration::on_permission_settled(&shared_cb, &agent_cb);
                });
            }
            return Ok(envelope(
                "agent_permission_resolved",
                json!({"agentId":agent_id,"requestId":permission}),
            ));
        }
        // The workspace's conversations have been seen.
        "workspace.clear_attention.request" => {
            let workspace = text(request, "workspaceId")?;
            let seen: Vec<String> = host
                .state
                .agents
                .iter()
                .filter(|(_, agent)| {
                    agent["workspaceId"] == workspace && agent["requiresAttention"] == true
                })
                .map(|(id, _)| id.clone())
                .collect();
            for agent in &seen {
                host.state.agents.get_mut(agent).unwrap()["requiresAttention"] = json!(false);
            }
            host.persist().map_err(|error| error.to_string())?;
            host.update_agents(&seen);
            json!({"workspaceId":workspace})
        }
        // A workspace put away with its conversations, and brought back
        // with those put away with it. Its folder stays where it is: a
        // worktree's checkout is the user's to remove.
        "archive_workspace_request" | "workspace.archive.undo.request" => {
            let id = text(request, "workspaceId")?;
            let host = &mut *host;
            let workspace = host
                .state
                .workspaces
                .get_mut(id)
                .ok_or("Unknown workspace")?;
            let was = workspace["archivedAt"].clone();
            let at = if kind == "archive_workspace_request" {
                now()
            } else {
                Value::Null
            };
            workspace["archivedAt"] = at.clone();
            let workspace = workspace.clone();
            let (changed, restored_project) = if at.is_null() {
                let mut changed = Vec::new();
                for (agent_id, agent) in host
                    .state
                    .agents
                    .iter_mut()
                    .filter(|(_, agent)| agent["workspaceId"] == id)
                {
                    if !was.is_null() && agent["archivedAt"] == was {
                        agent["archivedAt"] = Value::Null;
                        changed.push(agent_id.clone());
                    }
                }
                let (project, _) = activate_workspace_ancestors(host, id);
                (changed, project)
            } else {
                let ids = HashSet::from([id.to_owned()]);
                let (changed, children) = archive_workspace_agents(host, &ids, &at);
                archived_workspaces_cleanup.push(id.to_owned());
                archived_workers_cleanup.extend(children);
                (changed, None)
            };
            host.persist().map_err(|error| error.to_string())?;
            tell_codex(host, &changed, &Told::Archived(!at.is_null()));
            if let Some(project) = restored_project {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
            }
            host.update_agents(&changed);
            host.publish(
                "workspace_update",
                if at.is_null() {
                    json!({"kind":"upsert","workspace":workspace})
                } else {
                    json!({"kind":"remove","id":id})
                },
            );
            json!({"workspace":workspace})
        }
        "workspace.title.set.request"
        | "workspace.pin.set.request"
        | "workspace.mark_unread.request" => {
            let workspace = host
                .state
                .workspaces
                .get_mut(text(request, "workspaceId")?)
                .ok_or("Unknown workspace")?;
            match kind {
                "workspace.title.set.request" => workspace["name"] = json!(text(request, "title")?),
                "workspace.mark_unread.request" => workspace["status"] = json!("attention"),
                _ => {
                    workspace["pinnedAt"] = if request["pinned"] == true {
                        now()
                    } else {
                        Value::Null
                    }
                }
            }
            let workspace = workspace.clone();
            host.persist().map_err(|error| error.to_string())?;
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({"workspace":workspace})
        }
        kind if kind == "file_explorer_request" || kind.starts_with("fs.") => {
            let cwd = text(request, "cwd")?;
            let known = host
                .state
                .workspaces
                .values()
                .any(|workspace| workspace["workspaceDirectory"] == cwd)
                || host
                    .state
                    .projects
                    .values()
                    .any(|project| project["projectRootPath"] == cwd);
            if known || artifact_read(&mut host, cwd, request) {
                crate::files::execute(std::path::Path::new(cwd), request).unwrap_or_else(|error| {
                    json!({
                    "cwd":cwd,"path":request["path"],"mode":request["mode"],"error":error.to_string(),
                    "result":{"status":"error","error":error.to_string()}})
                })
            } else if kind == "file_explorer_request"
                && request["mode"] == "list"
                && request["path"].as_str().is_none_or(|path| path == ".")
                && std::path::Path::new(cwd).is_absolute()
            {
                // A folder that is no project yet: its folders alone, for
                // the one who is choosing which to add as a project (the
                // phone, a paired computer: they have no picker of this
                // host's). No more than `directory_suggestions_request`
                // already says of any folder; its files stay unread.
                let mut listed = crate::files::execute(std::path::Path::new(cwd), request)
                    .map_err(|error| error.to_string())?;
                if let Some(entries) = listed
                    .pointer_mut("/directory/entries")
                    .and_then(Value::as_array_mut)
                {
                    entries.retain(|entry| entry["kind"] == "directory");
                }
                listed
            } else {
                return Err("Unknown workspace directory".into());
            }
        }
        "directory_suggestions_request" => crate::projects::suggestions(request)?,
        "sidebar.group.list.request" => json!({"groups": host.state.sidebar_groups}),
        "sidebar.group.set.request" => {
            let groups = host.set_sidebar_groups(&request["groups"])?;
            json!({"groups": groups})
        }
        "workspace.label.list.request" => {
            json!({"labels":host.state.labels.values().collect::<Vec<_>>()})
        }
        "workspace.label.assignment.set.request" => {
            let workspace_id = text(request, "workspaceId")?;
            let name = text(&request["label"], "name")?;
            let workspace = host
                .state
                .workspaces
                .get_mut(workspace_id)
                .ok_or("Unknown workspace")?;
            let mut labels = workspace["labels"].as_array().cloned().unwrap_or_default();
            labels.retain(|label| label != name);
            if request["assigned"] == true {
                labels.push(json!(name));
            }
            workspace["labels"] = json!(labels);
            let workspace = workspace.clone();
            host.state
                .labels
                .insert(name.into(), request["label"].clone());
            host.persist().map_err(|error| error.to_string())?;
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({})
        }
        "project.rename.request" => {
            let key = text(request, "projectId")?;
            let custom_name = text(request, "customName")?;
            let project = host.state.projects.get_mut(key).ok_or("Unknown project")?;
            project["projectDisplayName"] = json!(custom_name);
            let project = project.clone();
            let mut active_workspaces = Vec::new();
            for workspace in host
                .state
                .workspaces
                .values_mut()
                .filter(|workspace| workspace["projectId"] == key)
            {
                workspace["projectDisplayName"] = project["projectDisplayName"].clone();
                if workspace["archivedAt"].is_null() {
                    active_workspaces.push(workspace.clone());
                }
            }
            host.persist().map_err(|error| error.to_string())?;
            if project["archivedAt"].is_null() {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                for workspace in active_workspaces {
                    host.publish(
                        "workspace_update",
                        json!({"kind":"upsert","workspace":workspace}),
                    );
                }
            }
            json!({"project":project})
        }
        "project.remove.request" => {
            let key = text(request, "projectId")?;
            let host = &mut *host;
            let at = now();
            let project = host.state.projects.get_mut(key).ok_or("Unknown project")?;
            if project["archivedAt"].is_null() {
                project["archivedAt"] = at.clone();
            }
            let workspace_ids: HashSet<String> = host
                .state
                .workspaces
                .iter()
                .filter(|(_, workspace)| workspace["projectId"] == key)
                .map(|(id, _)| id.clone())
                .collect();
            let mut removed_workspaces = Vec::new();
            for (workspace_id, workspace) in host
                .state
                .workspaces
                .iter_mut()
                .filter(|(id, _)| workspace_ids.contains(*id))
            {
                if workspace["archivedAt"].is_null() {
                    workspace["archivedAt"] = at.clone();
                    removed_workspaces.push(workspace_id.clone());
                }
            }
            let (archived_agents, archived_children) =
                archive_workspace_agents(host, &workspace_ids, &at);
            archived_workers_cleanup.extend(archived_children);
            host.persist().map_err(|error| error.to_string())?;
            tell_codex(host, &archived_agents, &Told::Archived(true));
            host.update_agents(&archived_agents);
            host.publish("project.update", json!({"kind":"remove","projectId":key}));
            for workspace_id in removed_workspaces {
                archived_workspaces_cleanup.push(workspace_id.clone());
                host.publish(
                    "workspace_update",
                    json!({"kind":"remove","id":workspace_id}),
                );
            }
            json!({})
        }
        "project.add.request" | "project.create_directory.request" => {
            let cwd = if kind == "project.create_directory.request" {
                crate::projects::create_dir(request)?
            } else {
                text(request, "cwd")?.to_owned()
            };
            let project = host.state.project(&cwd)?;
            // With the folder's own workspace: a phone lists a project by
            // its workspaces and starts a conversation in one, so a project
            // without any never showed there and nothing could be started
            // in it.
            let workspace = host.state.workspace(&project);
            host.persist().map_err(|error| error.to_string())?;
            host.publish("project.update", json!({"kind":"upsert","project":project}));
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({"project":project})
        }
        "workspace.create.request" | "create_agent_request" => {
            let key = request["idempotencyKey"].as_str();
            if let Some(agent) = key
                .and_then(|key| host.state.creations.get(key))
                .and_then(|agent| host.state.agents.get(agent))
            {
                let workspace = agent["workspaceId"]
                    .as_str()
                    .and_then(|id| host.state.workspaces.get(id));
                return Ok(envelope(
                    &response,
                    json!({"requestId":request["requestId"],"agent":enrich_agent(&host.home, &host.state, agent),"workspace":workspace}),
                ));
            }
            let input = request.get("agent").unwrap_or(request);
            let family = family_of(&host.home, input)?;
            let config = &input["config"];
            let provider = text(config, "provider")?;
            let (workspace, activated_project) = if kind == "create_agent_request" {
                let workspace_id = text(request, "workspaceId")?.to_owned();
                if !host.state.workspaces.contains_key(&workspace_id) {
                    return Err("Unknown workspace".into());
                }
                let (project, _) = activate_workspace_ancestors(&mut host, &workspace_id);
                (host.state.workspaces[&workspace_id].clone(), project)
            } else {
                let source = &request["source"];
                let worktree = match text(source, "kind")? {
                    "directory" => false,
                    "worktree" => true,
                    _ => return Err("Unknown workspace source".into()),
                };
                let project = host
                    .state
                    .project(text(source, if worktree { "cwd" } else { "path" })?)?;
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                let workspace = if worktree {
                    let workspace = made
                        .take()
                        .ok_or("A worktree is checked out before its workspace is made")?;
                    host.state
                        .workspaces
                        .insert(text(&workspace, "id")?.to_owned(), workspace.clone());
                    workspace
                } else {
                    host.state.workspace(&project)
                };
                (workspace, None)
            };
            let agent_id = id();
            if let Some(key) = key {
                host.state
                    .creations
                    .insert(key.to_owned(), agent_id.clone());
            }
            let prompt = input["initialPrompt"].as_str().unwrap_or_default();
            let created = now();
            let labels = if input["labels"].is_object() {
                input["labels"].clone()
            } else {
                json!({})
            };
            let cwd = workspace["workspaceDirectory"].as_str().unwrap_or_default();
            let feature_values = if config["featureValues"].is_object() {
                config["featureValues"].clone()
            } else {
                json!({})
            };
            let features = provider_features(&host.home, provider, Some(cwd), &feature_values);
            let additional_directories = normalize_dirs(&config["additionalDirectories"], cwd);
            let mut agent = json!({"id":agent_id,"provider":provider,"cwd":workspace["workspaceDirectory"],
                "workspaceId":workspace["id"],"status":"idle","model":config["model"],
                "thinkingOptionId":config["thinkingOptionId"],"labels":labels,
                "currentModeId":provider::mode(family, config["modeId"].as_str()),
                "availableModes":provider::modes(family),"pendingPermissions":[],
                "title":prompt.chars().take(72).collect::<String>(),"createdAt":created,"updatedAt":created});
            if feature_values
                .as_object()
                .is_some_and(|map| !map.is_empty())
            {
                agent["featureValues"] = feature_values;
            }
            if !features.is_empty() {
                agent["features"] = Value::Array(features);
            }
            if !additional_directories.is_empty() {
                agent["additionalDirectories"] = json!(additional_directories);
            }
            host.state.agents.insert(agent_id.clone(), agent);
            host.persist().map_err(|error| error.to_string())?;
            if let Some(project) = activated_project {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
            }
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            host.update_agent(&agent_id);
            if !prompt.is_empty() {
                turn(
                    shared,
                    &mut host,
                    &agent_id,
                    prompt,
                    &input["clientMessageId"],
                    input,
                )?;
            }
            if kind == "create_agent_request" {
                response = "status".into();
            }
            json!({"workspace":workspace,"agent":enrich_agent(&host.home, &host.state, &host.state.agents[&agent_id]),"status":"agent_created"})
        }
        "send_agent_message_request" => {
            check_input(request)?;
            turn(
                shared,
                &mut host,
                text(request, "agentId")?,
                text(request, "text")?,
                &request["messageId"],
                request,
            )?
        }
        // Asked once, the agent is told to stop and says when it has.
        // Asked again before it has, or with no session to tell, its
        // process goes and the turn is over as of now.
        "cancel_agent_request" => {
            let agent = text(request, "agentId")?.to_owned();
            let is_scheduled_root = host
                .state
                .agents
                .get(&agent)
                .and_then(|a| a.pointer("/labels/aries.schedule-id"))
                .and_then(Value::as_str)
                .is_some();
            if is_scheduled_root {
                force_canceled.extend(crate::orchestration::teardown_automation_children(
                    &mut host, &agent, true,
                ));
                crate::schedule::cancel_run(&mut host, &agent);
            }
            if host.cancel_single(&agent) {
                force_canceled.push(agent.clone());
            }
            host.state.agents.get_mut(&agent).map(crate::limits::forget);
            if !is_scheduled_root {
                force_canceled.extend(crate::orchestration::on_parent_cancel(&mut host, &agent));
            }
            let _ = host.persist();
            host.update_agent(&agent);
            host.notify_worker_waiters();
            json!({"agentId":agent})
        }
        // A conversation that waits for a usage limit to lift stays stopped.
        "agent.continue.cancel.request" => {
            let agent = text(request, "agentId")?.to_owned();
            let canceled =
                crate::limits::forget(host.state.agents.get_mut(&agent).ok_or("Unknown agent")?);
            if canceled {
                host.persist().map_err(|error| error.to_string())?;
                host.update_agent(&agent);
            }
            json!({"agentId":agent,"canceled":canceled})
        }
        "retry_agent_request" => {
            let agent = text(request, "agentId")?.to_owned();
            let woken = host
                .active_turns
                .get(&agent)
                .filter(|active| active.recovering)
                .and_then(|active| active.wake.as_ref())
                .is_some_and(|wake| {
                    wake.notify_one();
                    true
                });
            json!({"agentId":agent,"woken":woken})
        }
        _ => return Err(format!("Unsupported service request: {kind}")),
    };
    drop(host);
    for id in force_canceled {
        crate::orchestration::on_finished(shared, &id, &Outcome::Canceled, None);
    }
    for parent_id in flush_parents {
        crate::orchestration::maybe_flush_inbox(shared, &parent_id);
        shared.borrow_mut().update_agent(&parent_id);
    }
    for ws_id in archived_workspaces_cleanup {
        crate::worktree_gc::maybe_cleanup_archived_workspace(shared, ws_id);
    }
    if !archived_workers_cleanup.is_empty() {
        crate::worktree_gc::spawn_cleanup_workers(shared, archived_workers_cleanup, true);
    }
    if trigger_worktree_sweep {
        crate::worktree_gc::spawn_periodic_sweep(shared);
    }
    if trigger_habit_analyze {
        crate::habits::spawn_analyze(shared, false);
    }
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&response, payload))
}

fn recovery_env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(default)
}

fn auto_retry_enabled() -> bool {
    std::env::var("ARIES_AUTO_RETRY")
        .ok()
        .is_none_or(|v| !matches!(v.trim(), "0" | "false" | "off" | "no"))
}

fn recovery_max_attempts() -> u32 {
    u32::try_from(recovery_env_u64(
        "ARIES_RECOVERY_MAX_ATTEMPTS",
        u64::from(DEFAULT_RECOVERY_MAX_ATTEMPTS),
    ))
    .unwrap_or(DEFAULT_RECOVERY_MAX_ATTEMPTS)
}

fn recovery_delay(attempt: u32) -> Duration {
    let base = recovery_env_u64("ARIES_RECOVERY_BASE_MS", DEFAULT_RECOVERY_BASE_MS);
    let shift = attempt.saturating_sub(1).min(5);
    let ms = base
        .saturating_mul(1u64 << shift)
        .min(DEFAULT_RECOVERY_MAX_DELAY_MS.max(base));
    Duration::from_millis(ms)
}

fn recovery_window() -> Duration {
    Duration::from_millis(recovery_env_u64(
        "ARIES_RECOVERY_WINDOW_MS",
        DEFAULT_RECOVERY_WINDOW_MS,
    ))
}

fn recovery_probe_interval(offline_checks: u32) -> Duration {
    let base = recovery_env_u64("ARIES_RECOVERY_PROBE_MS", DEFAULT_RECOVERY_PROBE_MS);
    let shift = offline_checks.min(2);
    let ms = base.saturating_mul(1u64 << shift).min(10_000.max(base));
    Duration::from_millis(ms)
}

/// Extracts `host:port` from an HTTP/HTTPS/SOCKS URL (stripping optional credentials
/// and path), defaulting port to 443 for `https://` and 80 for `http://`.
fn host_port_of_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = match trimmed.split_once("://") {
        Some((s, r)) => (s.to_ascii_lowercase(), r),
        None => ("https".to_owned(), trimmed),
    };
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, hp)| hp)
        .trim();
    if host_port.is_empty() {
        return None;
    }
    let default_port = match scheme.as_str() {
        "http" => 80u16,
        "socks5" | "socks5h" | "socks4" => 1080u16,
        _ => 443u16,
    };
    if let Some(rest_v6) = host_port.strip_prefix('[') {
        let (addr, tail) = rest_v6.split_once(']')?;
        if addr.is_empty() {
            return None;
        }
        if let Some(port) = tail.strip_prefix(':')
            && port.parse::<u16>().is_ok()
        {
            return Some(format!("[{addr}]:{port}"));
        }
        return Some(format!("[{addr}]:{default_port}"));
    }
    if let Some((host, port)) = host_port.rsplit_once(':')
        && !host.is_empty()
        && port.parse::<u16>().is_ok()
    {
        return Some(format!("{host}:{port}"));
    }
    Some(format!("{host_port}:{default_port}"))
}

enum ProbeTarget {
    Skip,
    Fail,
    Tcp(String),
}

fn env_setting(settings: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(val) = settings["env"][*key]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return Some(val.to_owned());
        }
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn probe_target_for(family: &str, settings: &Value) -> ProbeTarget {
    if let Ok(override_addr) = std::env::var("ARIES_RECOVERY_PROBE_ADDR") {
        let trimmed = override_addr.trim();
        if trimmed.eq_ignore_ascii_case("skip") {
            return ProbeTarget::Skip;
        }
        if trimmed.eq_ignore_ascii_case("fail") {
            return ProbeTarget::Fail;
        }
        if !trimmed.is_empty() {
            return ProbeTarget::Tcp(
                host_port_of_url(trimmed).unwrap_or_else(|| trimmed.to_owned()),
            );
        }
    }
    // Respect configured proxy first (direct TCP to upstream fails when behind a proxy).
    if let Some(proxy) = env_setting(
        settings,
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"],
    ) && let Some(addr) = host_port_of_url(&proxy)
    {
        return ProbeTarget::Tcp(addr);
    }
    let custom_keys: &[&str] = match family {
        "claude" => &["ANTHROPIC_BASE_URL"],
        "codex" => &["OPENAI_BASE_URL"],
        "gemini" => &["GEMINI_API_BASE_URL"],
        "grok" => &["XAI_BASE_URL"],
        "dsh" => &["DEEPSEEK_BASE_URL"],
        _ => &[],
    };
    if let Some(url) = env_setting(settings, custom_keys)
        && let Some(addr) = host_port_of_url(&url)
    {
        return ProbeTarget::Tcp(addr);
    }
    let default_host = match family {
        "claude" => "api.anthropic.com:443",
        "codex" => "api.openai.com:443",
        "gemini" => "generativelanguage.googleapis.com:443",
        "grok" => "api.x.ai:443",
        "dsh" => "api.deepseek.com:443",
        "antigravity" => "accounts.google.com:443",
        _ => "accounts.google.com:443",
    };
    ProbeTarget::Tcp(default_host.to_owned())
}

async fn probe_reachable(target: &ProbeTarget) -> bool {
    match target {
        ProbeTarget::Skip => true,
        ProbeTarget::Fail => false,
        ProbeTarget::Tcp(addr) => tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::TcpStream::connect(addr.as_str()),
        )
        .await
        .is_ok_and(|res| res.is_ok()),
    }
}

fn fail_recovery(shared: &Shared, agent: &str, expected_gen: u64, message: String) {
    let outcome = Outcome::failed_with(FailureKind::TransientNetwork, message);
    let reply = {
        let mut host = shared.borrow_mut();
        let still_ours = host
            .active_turns
            .get(agent)
            .is_some_and(|active| active.recovery_gen == expected_gen);
        if !still_ours {
            return;
        }
        host.finished(agent, &outcome)
    };
    if let Some(reply) = reply {
        crate::orchestration::on_finished(shared, agent, &outcome, reply.as_deref());
    }
}

/// Intercepts a transient network failure on an active turn and schedules an
/// online-gated recovery (idempotent resend if zero progress, or seamless
/// internal session continuation if work already progressed). Returns `true`
/// when recovery owns the turn (caller must NOT finish/fail the turn yet).
fn schedule_recovery(shared: &Shared, agent: &str, outcome: &Outcome) -> bool {
    if !outcome.is_transient_network() || !auto_retry_enabled() {
        return false;
    }
    let max_attempts = recovery_max_attempts();
    if max_attempts == 0 {
        return false;
    }
    let max_window = recovery_window();
    let message = outcome
        .failure_message()
        .unwrap_or("Network connection interrupted")
        .to_owned();

    let (generation, attempt, delay, started, wake, probe_target) = {
        let mut host = shared.borrow_mut();
        if host.stopping.contains(agent) {
            return false;
        }
        let Some(provider_name) = host
            .state
            .agents
            .get(agent)
            .filter(|record| record["status"] == "running")
            .and_then(|record| record["provider"].as_str())
            .map(str::to_owned)
        else {
            return false;
        };
        let Some(active) = host.active_turns.get_mut(agent) else {
            return false;
        };
        if active.recovering || active.recovery_attempts >= max_attempts {
            return false;
        }
        let started = *active.recovery_started.get_or_insert_with(Instant::now);
        if started.elapsed() >= max_window {
            return false;
        }
        let attempt = active.recovery_attempts + 1;
        let delay = recovery_delay(attempt);
        active.recovering = true;
        active.recovery_gen = active.recovery_gen.wrapping_add(1);
        let generation = active.recovery_gen;
        let wake = Rc::new(Notify::new());
        active.wake = Some(wake.clone());

        // Settle any unfinished running tool calls before restarting the turn so
        // no stale spinner lingers if the underlying process crashed mid-tool.
        let unfinished = host
            .timeline(agent)
            .map(|timeline| timeline.unfinished("failed"))
            .unwrap_or_default();
        for item in unfinished {
            let _ = host.append(agent, item);
        }
        let _ = host.append(
            agent,
            provider::retry_item(
                attempt,
                max_attempts,
                None,
                &message,
                delay.as_millis() as u64,
                "aries",
                false,
            ),
        );
        let config = crate::config::read(&host.home).unwrap_or_else(|_| json!({}));
        let settings = &config["providers"][&provider_name];
        let family = provider::family(&provider_name, settings).unwrap_or("claude");
        let probe_target = probe_target_for(family, settings);
        (generation, attempt, delay, started, wake, probe_target)
    };

    let shared = shared.clone();
    let agent_id = agent.to_owned();
    tokio::task::spawn_local(async move {
        if !delay.is_zero() {
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = wake.notified() => {}
            }
        }
        let mut offline_checks: u32 = 0;
        loop {
            let still_active = {
                let host = shared.borrow();
                host.state
                    .agents
                    .get(&agent_id)
                    .is_some_and(|record| record["status"] == "running")
                    && !host.stopping.contains(&agent_id)
                    && host.active_turns.get(&agent_id).is_some_and(|active| {
                        active.recovering && active.recovery_gen == generation
                    })
            };
            if !still_active {
                return;
            }
            if probe_reachable(&probe_target).await {
                break;
            }
            if started.elapsed() >= max_window {
                fail_recovery(&shared, &agent_id, generation, message);
                return;
            }
            let wait = recovery_probe_interval(offline_checks);
            offline_checks = offline_checks.saturating_add(1);
            {
                let mut host = shared.borrow_mut();
                let still_ours = host
                    .active_turns
                    .get(&agent_id)
                    .is_some_and(|active| active.recovering && active.recovery_gen == generation);
                if !still_ours {
                    return;
                }
                let _ = host.append(
                    &agent_id,
                    provider::retry_item(
                        attempt,
                        max_attempts,
                        None,
                        &message,
                        wait.as_millis() as u64,
                        "aries",
                        true,
                    ),
                );
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = wake.notified() => {}
            }
        }

        // Dispatch recovery attempt on the same native provider session without
        // appending a synthetic user_message to the timeline.
        let dispatch_err: Option<String> = {
            let mut host = shared.borrow_mut();
            let valid =
                host.state
                    .agents
                    .get(&agent_id)
                    .is_some_and(|record| record["status"] == "running")
                    && !host.stopping.contains(&agent_id)
                    && host.active_turns.get(&agent_id).is_some_and(|active| {
                        active.recovering && active.recovery_gen == generation
                    });
            if !valid {
                return;
            }
            let (cmd_id, text, images) = {
                let active = host.active_turns.get_mut(&agent_id).unwrap();
                active.recovery_attempts = attempt;
                active.recovering = false;
                active.wake = None;
                if active.progressed {
                    (id(), RECOVERY_CONTINUE_PROMPT.to_owned(), Vec::new())
                } else {
                    (
                        active.message_id.clone(),
                        active.provider_prompt.clone(),
                        active.images.clone(),
                    )
                }
            };
            let _ = host.append(
                &agent_id,
                provider::resuming_item(attempt, max_attempts, &message),
            );
            match session(&shared, &mut host, &agent_id) {
                Ok(commands) => {
                    if commands
                        .send(Command::Prompt {
                            id: cmd_id,
                            text,
                            images,
                        })
                        .is_err()
                    {
                        Some("The agent's session ended".to_owned())
                    } else {
                        None
                    }
                }
                Err(err) => Some(err),
            }
        };
        if let Some(err) = dispatch_err {
            fail_recovery(&shared, &agent_id, generation, err);
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_workspace_whose_conversation_waits_for_the_usage_limit_stands_waiting_not_failed() {
        let failed = json!({"status": "error", "requiresAttention": true});
        let waits = json!({"status": "error", "requiresAttention": true, "continueAt": "2026-12-17T07:00:00Z"});
        let unread = json!({"status": "idle", "requiresAttention": true});
        assert_eq!(standing([&waits].into_iter()), "waiting");
        assert_eq!(standing([&waits, &unread].into_iter()), "waiting");
        assert_eq!(standing([&waits, &failed].into_iter()), "failed");
        assert_eq!(standing([&failed].into_iter()), "failed");
    }

    #[test]
    fn sidebar_groups_are_kept_and_a_gone_groups_conversations_are_in_none() {
        let dir = tempfile::tempdir().unwrap();
        let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
        for (id, group) in [("a", "g1"), ("b", "g2"), ("c", "")] {
            host.state.agents.insert(
                id.into(),
                json!({"id": id, "provider": "claude", "cwd": "/", "labels": {"aries.group": group}}),
            );
        }
        let mut events = host.events.subscribe();
        let kept = host
            .set_sidebar_groups(&json!([
                {"id": "g1", "name": " Acme "},
                {"id": "", "name": "no id"},
                {"id": "g3", "name": ""}
            ]))
            .unwrap();
        assert_eq!(kept, vec![json!({"id": "g1", "name": "Acme"})]);
        assert_eq!(host.state.agents["a"]["labels"]["aries.group"], "g1");
        assert_eq!(host.state.agents["b"]["labels"]["aries.group"], "");
        assert_eq!(host.state.agents["c"]["labels"]["aries.group"], "");
        let first = events.try_recv().unwrap().text.as_str().to_owned();
        assert!(first.contains("sidebar_groups_update"), "{first}");
        let saved = State::load(dir.path()).unwrap();
        assert_eq!(saved.sidebar_groups, kept);
    }

    #[test]
    fn host_port_of_url_parses_schemes_proxies_and_ipv6() {
        assert_eq!(
            host_port_of_url("https://api.anthropic.com/v1").as_deref(),
            Some("api.anthropic.com:443")
        );
        assert_eq!(
            host_port_of_url("http://127.0.0.1:7890").as_deref(),
            Some("127.0.0.1:7890")
        );
        assert_eq!(
            host_port_of_url("http://user:pass@proxy.corp.local:8080/").as_deref(),
            Some("proxy.corp.local:8080")
        );
        assert_eq!(
            host_port_of_url("socks5://127.0.0.1:1080").as_deref(),
            Some("127.0.0.1:1080")
        );
        assert_eq!(
            host_port_of_url("http://[::1]:8443/api").as_deref(),
            Some("[::1]:8443")
        );
        assert_eq!(
            host_port_of_url("https://example.org").as_deref(),
            Some("example.org:443")
        );
        assert_eq!(host_port_of_url(""), None);
    }

    #[tokio::test]
    async fn drop_session_aborts_inflight_task_and_ignores_stale_generation_events() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let dir = tempfile::tempdir().unwrap();
                let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
                let agent_id = "agent-gen-test".to_owned();
                host.state.agents.insert(
                    agent_id.clone(),
                    json!({
                        "id": agent_id,
                        "provider": "codex",
                        "cwd": dir.path().display().to_string(),
                        "status": "running",
                        "pendingPermissions": [],
                    }),
                );
                let shared: Shared = Rc::new(RefCell::new(host));

                // Simulate a provider task parked in slow startup before emitting any event.
                struct DropFlag(Arc<AtomicBool>);
                impl Drop for DropFlag {
                    fn drop(&mut self) {
                        self.0.store(true, Ordering::SeqCst);
                    }
                }
                let aborted = Arc::new(AtomicBool::new(false));
                let flag = DropFlag(aborted.clone());
                let task1 = tokio::task::spawn_local(async move {
                    let _guard = flag;
                    std::future::pending::<()>().await;
                });
                let (tx1, _rx1) = tokio::sync::mpsc::unbounded_channel();
                shared.borrow_mut().sessions.insert(
                    agent_id.clone(),
                    LiveSession {
                        experiments: Default::default(),
                        commands: tx1,
                        session_commands: None,
                        task: task1,
                        generation: 1,
                    },
                );

                // Dropping the session must immediately abort the in-flight startup task.
                shared.borrow_mut().drop_session(&agent_id);
                for _ in 0..4 {
                    tokio::task::yield_now().await;
                }
                assert!(
                    aborted.load(Ordering::SeqCst),
                    "drop_session must abort an in-flight provider startup task"
                );
                assert!(!shared.borrow().sessions.contains_key(&agent_id));

                // Simulate timeout marking the worker `error`, then replay late events from gen 1.
                shared.borrow_mut().state.agents.get_mut(&agent_id).unwrap()["status"] =
                    json!("error");
                handle_event(&shared, &agent_id, 1, Event::Busy);
                handle_event(&shared, &agent_id, 1, Event::Idle(Outcome::Completed));
                assert_eq!(
                    shared.borrow().state.agents[&agent_id]["status"],
                    "error",
                    "stale events after drop_session must not resurrect a timed-out agent"
                );

                // Even after a newer session (generation 2) is installed, gen 1 events stay ignored.
                shared.borrow_mut().state.agents.get_mut(&agent_id).unwrap()["status"] =
                    json!("idle");
                let task2 = tokio::task::spawn_local(std::future::pending::<()>());
                let (tx2, _rx2) = tokio::sync::mpsc::unbounded_channel();
                shared.borrow_mut().sessions.insert(
                    agent_id.clone(),
                    LiveSession {
                        experiments: Default::default(),
                        commands: tx2,
                        session_commands: None,
                        task: task2,
                        generation: 2,
                    },
                );
                handle_event(&shared, &agent_id, 1, Event::Busy);
                assert_eq!(
                    shared.borrow().state.agents[&agent_id]["status"],
                    "idle",
                    "stale generation 1 event must be ignored once generation 2 is active"
                );

                // Matching generation 2 event is accepted normally.
                handle_event(&shared, &agent_id, 2, Event::Busy);
                assert_eq!(
                    shared.borrow().state.agents[&agent_id]["status"],
                    "running",
                    "active generation 2 event must be processed"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn predictions_wait_for_the_turn_that_finishes_the_workers_results() {
        let dir = tempfile::tempdir().unwrap();
        let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
        host.state.agents.insert(
            "parent".into(),
            json!({"id":"parent","provider":"codex","status":"running","cwd":dir.path()}),
        );
        let experiments = Rc::new(crate::experiments::SessionExperiments::default());
        experiments.settings.set(crate::experiments::Experiments {
            suggestions: true,
            ..Default::default()
        });
        host.sessions.insert(
            "parent".into(),
            LiveSession {
                experiments: experiments.clone(),
                commands: tokio::sync::mpsc::unbounded_channel().0,
                session_commands: None,
                task: tokio::spawn(std::future::pending()),
                generation: 1,
            },
        );
        host.state
            .inbox
            .insert("parent".into(), vec![json!({"workerId":"child"})]);
        host.heard("parent", Event::Idle(Outcome::Completed));
        assert!(!experiments.should_predict());

        host.state.inbox.remove("parent");
        host.heard("parent", Event::Busy);
        host.heard("parent", Event::Idle(Outcome::Completed));
        assert!(experiments.should_predict());
        host.heard("parent", Event::Busy);
        assert!(!experiments.should_predict());
    }

    #[test]
    fn compaction_rewind_persists_context_reset_and_preserves_accounting() {
        let dir = tempfile::tempdir().unwrap();
        let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
        host.state.agents.insert("agent".into(), json!({
            "id":"agent","provider":"codex","cwd":dir.path(),"status":"idle",
            "persistence":{"sessionId":"thread"},"promptSuggestion":"Continue the old conversation",
            "lastUsage":{"contextWindowUsedTokens":172000,"contextWindowMaxTokens":200000,"totalCostUsd":1.25}
        }));
        host.append(
            "agent",
            json!({"type":"user_message","messageId":"first","text":"start"}),
        )
        .unwrap();
        host.persist().unwrap();
        host.rewinds
            .insert("agent".into(), (json!("request"), "first".into(), true));
        host.heard("agent", Event::Rewound(Ok(())));
        let saved = State::load(dir.path()).unwrap();
        assert_eq!(
            saved.agents["agent"]["lastUsage"],
            json!({"totalCostUsd":1.25})
        );
        assert!(saved.agents["agent"]["promptSuggestion"].is_null());
        assert_eq!(saved.agents["agent"]["cuts"], 1);
    }

    #[test]
    fn touch_timeout_base_tracks_exact_monotonic_activity_and_respects_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
        let agent_id = "w-activity".to_owned();
        host.state.agents.insert(
            agent_id.clone(),
            json!({
                "id": agent_id,
                "status": "running",
                "timeoutBaseAt": now(),
            }),
        );
        let initial = Instant::now() - Duration::from_millis(50);
        host.active_turns.insert(
            agent_id.clone(),
            ActiveTurn {
                message_id: "m1".into(),
                provider_prompt: "run".into(),
                images: Vec::new(),
                progressed: false,
                recovery_attempts: 0,
                recovery_started: None,
                recovery_gen: 1,
                recovering: false,
                wake: None,
                last_activity: initial,
                // Pretend RFC3339 formatting just happened so the 250ms throttle is active.
                last_timeout_bump: Some(Instant::now()),
            },
        );

        // Non-progress items (notifications / blank text) must NOT refresh `last_activity`.
        host.heard(
            &agent_id,
            Event::Item(json!({"type": "notification", "message": "still waiting"})),
        );
        host.heard(
            &agent_id,
            Event::Item(json!({"type": "assistant_message", "text": "   "})),
        );
        assert_eq!(host.last_activity(&agent_id), Some(initial));

        // Even inside the 250ms string-format throttle window, qualifying events MUST advance
        // the exact monotonic `last_activity` timestamp without drift.
        host.heard(&agent_id, Event::Activity);
        let after_activity = host.last_activity(&agent_id).unwrap();
        assert!(
            after_activity > initial,
            "Event::Activity must advance monotonic last_activity immediately"
        );

        // Nested subagent `todo` items (e.g. Claude TodoWrite) also count as live activity.
        std::thread::sleep(Duration::from_millis(5));
        host.heard(
            &agent_id,
            Event::Sub {
                id: "sub-1".into(),
                item: json!({"type": "todo", "items": []}),
            },
        );
        let after_sub_todo = host.last_activity(&agent_id).unwrap();
        assert!(
            after_sub_todo > after_activity,
            "Event::Sub todo must advance monotonic last_activity"
        );

        // A provider emitting `Event::Busy` after `send_turn` already marked the agent
        // `running` (e.g. after a slow startup handshake) refreshes `last_activity` without
        // emitting a duplicate `turn_started`.
        std::thread::sleep(Duration::from_millis(5));
        host.heard(&agent_id, Event::Busy);
        let after_busy = host.last_activity(&agent_id).unwrap();
        assert!(
            after_busy > after_sub_todo,
            "Event::Busy on an already-running turn must refresh last_activity"
        );

        // While offline recovery is underway, `touch_timeout_base` must NOT extend the timer.
        host.active_turns.get_mut(&agent_id).unwrap().recovering = true;
        std::thread::sleep(Duration::from_millis(5));
        host.heard(&agent_id, Event::Activity);
        assert_eq!(
            host.last_activity(&agent_id),
            Some(after_busy),
            "recovering turn must not refresh inactivity deadline"
        );
    }

    #[test]
    fn artifacts_reads_cold_timelines_without_caching_in_host_and_deduplicates() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let work = home.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let img = work.join("preview.png");
        std::fs::write(&img, b"\x89PNG\r\n\x1a\n").unwrap();

        let mut state = State::default();
        let now_str = now();
        for (id, updated) in [
            ("agent_cold_1", "2026-12-16T10:00:00Z"),
            ("agent_cold_2", "2026-12-16T10:01:00Z"),
        ] {
            state.agents.insert(
                id.into(),
                json!({
                    "id": id,
                    "cwd": work.display().to_string(),
                    "createdAt": now_str,
                    "updatedAt": updated,
                    "archivedAt": Value::Null,
                }),
            );
            let mut tl =
                Timeline::load(home.join("timelines").join(format!("{id}.jsonl"))).unwrap();
            tl.push(&json!({
                "type": "tool_call",
                "detail": {"type": "write", "filePath": img.display().to_string()}
            }));
            tl.save().unwrap();
        }

        let mut host = Host::new(home.to_owned(), state).unwrap();
        assert!(host.timelines.is_empty());

        let found = host.artifacts_all();
        assert_eq!(
            found.len(),
            1,
            "duplicate paths across agents must be deduplicated"
        );
        assert!(
            host.timelines.is_empty(),
            "artifacts_all must not retain cold historical timelines in Host.timelines"
        );
        assert!(host.is_artifact("agent_cold_1", &img));
        assert!(
            host.timelines.is_empty(),
            "is_artifact must not retain cold historical timelines in Host.timelines"
        );
    }

    #[test]
    fn event_usage_reuses_cached_meta_and_update_agents_batches_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        state.agents.insert(
            "parent_1".into(),
            json!({
                "id": "parent_1",
                "provider": "claude",
                "status": "running",
                "cwd": home.display().to_string(),
                "archivedAt": Value::Null,
            }),
        );
        state.agents.insert(
            "worker_1".into(),
            json!({
                "id": "worker_1",
                "provider": "claude",
                "status": "running",
                "parentAgentId": "parent_1",
                "lineage": {"parentAgentId": "parent_1", "visibility": "supervised", "notifyParent": true},
                "cwd": home.display().to_string(),
                "archivedAt": Value::Null,
            }),
        );
        let mut host = Host::new(home.to_owned(), state).unwrap();
        // `Host::new` resets stale `running` statuses from a previous process;
        // mark both agents running as they are during a live turn.
        host.state.agents.get_mut("parent_1").unwrap()["status"] = json!("running");
        host.state.agents.get_mut("worker_1").unwrap()["status"] = json!("running");
        let mut rx = host.events.subscribe();

        host.update_agents(&["parent_1".into(), "worker_1".into()]);
        let mut seen = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            let parsed: Value = serde_json::from_str(ev.text.as_str()).unwrap();
            if parsed.pointer("/message/type").and_then(Value::as_str) == Some("agent_update") {
                seen.push(
                    parsed
                        .pointer("/message/payload/agent/id")
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_owned(),
                );
            }
        }
        assert_eq!(seen, vec!["parent_1", "worker_1"]);
        assert!(host.usage_meta.contains_key("parent_1"));

        host.heard("parent_1", Event::Usage(json!({"inputTokens": 120})));
        let ev1: Value =
            serde_json::from_str(rx.try_recv().expect("usage update published").text.as_str())
                .unwrap();
        assert_eq!(
            ev1.pointer("/message/payload/agent/lastUsage/inputTokens"),
            Some(&json!(120))
        );
        assert_eq!(
            ev1.pointer("/message/payload/agent/waitingOnWorkers"),
            Some(&json!(1))
        );
        assert!(ev1.pointer("/message/payload/agent/orchStats").is_some());

        // Duplicate usage tick emits nothing.
        host.heard("parent_1", Event::Usage(json!({"inputTokens": 120})));
        assert!(
            rx.try_recv().is_err(),
            "unchanged usage should not broadcast"
        );
    }

    #[test]
    fn timelines_lru_evicts_idle_flushes_unsaved_and_pins_running_or_watched() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        let total = MAX_WARM_TIMELINES + 10;
        for i in 0..total {
            let id = format!("ag_{i:03}");
            state.agents.insert(
                id.clone(),
                json!({
                    "id": id,
                    "provider": "claude",
                    "status": "idle",
                    "cwd": home.display().to_string(),
                    "archivedAt": Value::Null,
                }),
            );
        }
        let mut host = Host::new(home.to_owned(), state).unwrap();
        host.state.agents.get_mut("ag_000").unwrap()["status"] = json!("running");
        host.watch_agents(&["ag_001".to_owned()]);

        for i in 0..total {
            let id = format!("ag_{i:03}");
            let tl = host.timeline(&id).unwrap();
            tl.push(&json!({"type": "assistant_message", "text": format!("reply-{i}")}));
        }

        assert!(host.timelines.len() <= MAX_WARM_TIMELINES);
        assert!(host.timelines.contains_key("ag_000"));
        assert!(host.timelines.contains_key("ag_001"));
        assert!(!host.timelines.contains_key("ag_002"));

        let reloaded = host.timeline("ag_002").unwrap();
        assert_eq!(reloaded.last_reply(), Some("reply-2"));

        host.unwatch_agents(&["ag_001".to_owned()]);
        assert!(!host.watched_agents.contains_key("ag_001"));
    }

    #[test]
    fn is_artifact_uses_cache_and_invalidates_on_timeline_change() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let work = dir.path().join("work");
        std::fs::create_dir_all(home.join("timelines")).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let img_a = work.join("a.png");
        let img_b = work.join("b.png");
        std::fs::write(&img_a, b"\x89PNG\r\n\x1a\n").unwrap();
        std::fs::write(&img_b, b"\x89PNG\r\n\x1a\n").unwrap();

        let now_str = chrono::Utc::now().to_rfc3339();
        let mut state = State::default();
        state.agents.insert(
            "ag_art".into(),
            json!({
                "id": "ag_art",
                "cwd": work.display().to_string(),
                "createdAt": now_str,
                "updatedAt": now_str,
                "archivedAt": Value::Null,
            }),
        );
        let mut tl = Timeline::load(home.join("timelines/ag_art.jsonl")).unwrap();
        tl.push(&json!({
            "type": "tool_call",
            "detail": {"type": "write", "filePath": img_a.display().to_string()}
        }));
        tl.save().unwrap();

        let mut host = Host::new(home, state).unwrap();
        assert!(host.is_artifact("ag_art", &img_a));
        assert!(!host.is_artifact("ag_art", &img_b));
        assert!(host.timelines.is_empty());
        assert!(host.artifact_cache.contains_key("ag_art"));

        host.append(
            "ag_art",
            json!({
                "type": "tool_call",
                "detail": {"type": "write", "filePath": img_b.display().to_string()}
            }),
        )
        .unwrap();
        assert!(host.is_artifact("ag_art", &img_b));
    }

    #[test]
    fn automation_run_output_is_truncated_to_limit() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        state.agents.insert(
            "sched_ag".into(),
            json!({
                "id": "sched_ag",
                "provider": "claude",
                "status": "idle",
                "cwd": home.display().to_string(),
                "labels": {"aries.schedule-id": "s1", "aries.run-id": "r1"},
                "archivedAt": Value::Null,
            }),
        );
        state.runs.insert(
            "s1".into(),
            vec![json!({"id": "r1", "agentId": "sched_ag", "status": "running"})],
        );
        let mut host = Host::new(home.to_owned(), state).unwrap();
        host.state.agents.get_mut("sched_ag").unwrap()["status"] = json!("running");
        host.state.runs.get_mut("s1").unwrap()[0]["status"] = json!("running");
        let huge = "a".repeat(AUTOMATION_OUTPUT_LIMIT + 5000);
        host.append(
            "sched_ag",
            json!({"type": "assistant_message", "text": huge}),
        )
        .unwrap();
        host.finished("sched_ag", &Outcome::Completed);
        let out = host.state.runs["s1"][0]["output"].as_str().unwrap();
        assert!(out.ends_with('…'));
        assert_eq!(out.chars().count(), AUTOMATION_OUTPUT_LIMIT + 1);
    }

    #[test]
    fn persist_monotonic_gen_prevents_stale_flush_rollback_and_timeline_resurrection() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        state.agents.insert(
            "ag_gen".into(),
            json!({
                "id": "ag_gen",
                "provider": "claude",
                "status": "idle",
                "cwd": home.display().to_string(),
                "title": "v1",
                "archivedAt": Value::Null,
            }),
        );
        let mut host = Host::new(home.to_owned(), state).unwrap();
        let stale_gen = host.persist_dirty_gen.get();
        let stale_bytes = serde_json::to_vec(&host.state).unwrap();

        host.state.agents.get_mut("ag_gen").unwrap()["title"] = json!("v2");
        host.persist().unwrap();

        let (_, state_outcome) = flush_disk_batch(
            &host.home,
            &host.io_lock,
            Vec::new(),
            Some(stale_bytes),
            false,
            stale_gen,
        );
        assert!(matches!(state_outcome, StateFlushOutcome::Synced(_)));
        let on_disk = State::load(home).unwrap();
        assert_eq!(on_disk.agents["ag_gen"]["title"], "v2");

        let stale_batch = {
            let tl = host.timeline("ag_gen").unwrap();
            tl.push(&json!({"type": "user_message", "text": "m1", "messageId": "m1"}));
            tl.push(&json!({"type": "tool_call", "callId": "c1", "status": "running"}));
            tl.snapshot_unsaved_log().unwrap()
        };
        let stale_tl_gen = host.timeline_io_gen.get().wrapping_add(1);
        host.timeline_io_gen.set(stale_tl_gen);

        {
            let tl = host.timelines.get_mut("ag_gen").unwrap();
            tl.push(&json!({"type": "tool_call", "callId": "c1", "status": "completed"}));
            save_timeline_with(&host.io_lock, &host.timeline_io_gen, tl).unwrap();
        }

        let (outcomes, _) = flush_disk_batch(
            &host.home,
            &host.io_lock,
            vec![("ag_gen".into(), stale_tl_gen, stale_batch)],
            None,
            false,
            0,
        );
        assert!(matches!(outcomes[0].2, TimelineFlushOutcome::Superseded));
        let reloaded = Timeline::load(home.join("timelines/ag_gen.jsonl")).unwrap();
        assert_eq!(reloaded.call("c1").unwrap()["status"], "completed");

        let pre_cut_batch = {
            let tl2 = host.timeline("ag_gen").unwrap();
            tl2.push(&json!({"type": "user_message", "text": "m2", "messageId": "m2"}));
            tl2.snapshot_unsaved_log().unwrap()
        };
        let pre_cut_gen = host.timeline_io_gen.get().wrapping_add(1);
        host.timeline_io_gen.set(pre_cut_gen);
        {
            let tl2 = host.timelines.get_mut("ag_gen").unwrap();
            assert!(cut_timeline_with(&host.io_lock, &host.timeline_io_gen, tl2, "m2").unwrap());
        }
        let (cut_outcomes, _) = flush_disk_batch(
            &host.home,
            &host.io_lock,
            vec![("ag_gen".into(), pre_cut_gen, pre_cut_batch)],
            None,
            false,
            0,
        );
        assert!(matches!(
            cut_outcomes[0].2,
            TimelineFlushOutcome::Superseded
        ));
        let after_cut = Timeline::load(home.join("timelines/ag_gen.jsonl")).unwrap();
        assert!(after_cut.sent("m2").is_none());

        let tl3 = host.timeline("ag_gen").unwrap();
        tl3.push(&json!({"type": "user_message", "text": "m3", "messageId": "m3"}));
        let pre_del_batch = tl3.snapshot_unsaved_log().unwrap();
        let pre_del_gen = host.timeline_io_gen.get().wrapping_add(1);
        host.timeline_io_gen.set(pre_del_gen);
        host.forget(&["ag_gen".into()]).unwrap();
        let (del_outcomes, _) = flush_disk_batch(
            &host.home,
            &host.io_lock,
            vec![("ag_gen".into(), pre_del_gen, pre_del_batch)],
            None,
            false,
            0,
        );
        assert!(matches!(
            del_outcomes[0].2,
            TimelineFlushOutcome::Superseded
        ));
        assert!(!home.join("timelines/ag_gen.jsonl").exists());
    }

    #[tokio::test]
    async fn shutdown_joins_flusher_and_flushes_coalesced_state_and_timelines() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let dir = tempfile::tempdir().unwrap();
                let home = dir.path();
                let mut state = State::default();
                state.agents.insert(
                    "ag_sd".into(),
                    json!({
                        "id": "ag_sd",
                        "provider": "claude",
                        "status": "idle",
                        "cwd": home.display().to_string(),
                        "title": "before",
                        "archivedAt": Value::Null,
                    }),
                );
                let host = Rc::new(RefCell::new(Host::new(home.to_owned(), state).unwrap()));
                start_background_flusher(&host);
                {
                    let mut h = host.borrow_mut();
                    h.state.agents.get_mut("ag_sd").unwrap()["title"] = json!("after");
                    h.persist_coalesced().unwrap();
                    h.append(
                        "ag_sd",
                        json!({"type": "tool_call", "callId": "c1", "status": "running"}),
                    )
                    .unwrap();
                }
                flush_all_on_shutdown(&host).await;
                assert!(host.borrow().io_flusher_task.is_none());
                assert!(!host.borrow().io_background_active.get());
                let on_disk = State::load(home).unwrap();
                assert_eq!(on_disk.agents["ag_sd"]["title"], "after");
                let tl = Timeline::load(home.join("timelines/ag_sd.jsonl")).unwrap();
                assert_eq!(tl.call("c1").unwrap()["status"], "running");
            })
            .await;
    }

    #[test]
    fn timeline_cut_lru_eviction_preserves_seq_floor_and_failed_save_refuses_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        let total = MAX_WARM_TIMELINES + 6;
        for i in 0..total {
            let id = format!("ag_{i:03}");
            state.agents.insert(
                id.clone(),
                json!({
                    "id": id,
                    "provider": "claude",
                    "status": "idle",
                    "cwd": home.display().to_string(),
                    "archivedAt": Value::Null,
                }),
            );
        }
        let mut host = Host::new(home.to_owned(), state).unwrap();
        host.timeline("ag_000").unwrap();
        {
            let tl = host.timelines.get_mut("ag_000").unwrap();
            tl.push(&json!({"type": "user_message", "text": "u1", "messageId": "u1"}));
            tl.push(&json!({"type": "assistant_message", "text": "a1"}));
            tl.push(&json!({"type": "user_message", "text": "u2", "messageId": "u2"}));
            for n in 0..5 {
                tl.push(
                    &json!({"type": "tool_call", "callId": format!("t{n}"), "status": "completed"}),
                );
            }
            save_timeline_with(&host.io_lock, &host.timeline_io_gen, tl).unwrap();
            assert_eq!(tl.seq(), 8);
            assert!(cut_timeline_with(&host.io_lock, &host.timeline_io_gen, tl, "u2").unwrap());
            assert_eq!(tl.seq(), 8);
        }

        let blocked_path = home.join("timelines/ag_001.jsonl");
        {
            let tl = host.timeline("ag_001").unwrap();
            tl.push(&json!({"type": "assistant_message", "text": "unsaved"}));
        }
        std::fs::create_dir_all(&blocked_path).unwrap();

        for i in 2..total {
            let id = format!("ag_{i:03}");
            let _ = host.timeline(&id).unwrap();
        }
        assert!(!host.timelines.contains_key("ag_000"));
        assert!(host.timelines.contains_key("ag_001"));
        assert!(host.timelines.get("ag_001").unwrap().has_unsaved());

        let reloaded = host.timeline("ag_000").unwrap();
        assert_eq!(reloaded.seq(), 8);
        assert_eq!(
            reloaded.push(&json!({"type": "user_message", "text": "u3", "messageId": "u3"})),
            9
        );
    }

    #[test]
    fn is_artifact_invalidates_after_rewind_deleted_file_and_symlink_repoint() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let work = dir.path().join("work");
        std::fs::create_dir_all(home.join("timelines")).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let img_a = work.join("a.png");
        let img_b = work.join("b.png");
        std::fs::write(&img_a, b"\x89PNG\r\n\x1a\n").unwrap();
        std::fs::write(&img_b, b"\x89PNG\r\n\x1a\n").unwrap();

        let now_str = chrono::Utc::now().to_rfc3339();
        let mut state = State::default();
        state.agents.insert(
            "ag_rw".into(),
            json!({
                "id": "ag_rw",
                "cwd": work.display().to_string(),
                "createdAt": now_str,
                "updatedAt": now_str,
                "archivedAt": Value::Null,
            }),
        );
        let mut host = Host::new(home, state).unwrap();
        host.append(
            "ag_rw",
            json!({"type": "user_message", "text": "turn1", "messageId": "m1"}),
        )
        .unwrap();
        host.append(
            "ag_rw",
            json!({"type": "tool_call", "detail": {"type": "write", "filePath": img_a.display().to_string()}}),
        )
        .unwrap();
        host.append(
            "ag_rw",
            json!({"type": "user_message", "text": "turn2", "messageId": "m2"}),
        )
        .unwrap();
        host.append(
            "ag_rw",
            json!({"type": "tool_call", "detail": {"type": "write", "filePath": img_b.display().to_string()}}),
        )
        .unwrap();

        assert!(host.is_artifact("ag_rw", &img_a));
        assert!(host.is_artifact("ag_rw", &img_b));

        host.rewinds
            .insert("ag_rw".into(), (json!("req-1"), "m2".into(), true));
        host.heard("ag_rw", Event::Rewound(Ok(())));
        assert!(host.is_artifact("ag_rw", &img_a));
        assert!(!host.is_artifact("ag_rw", &img_b));

        std::fs::remove_file(&img_a).unwrap();
        assert!(!host.is_artifact("ag_rw", &img_a));

        #[cfg(unix)]
        {
            let target_1 = work.join("t1.png");
            let target_2 = work.join("t2.png");
            let link = work.join("link.png");
            std::fs::write(&target_1, b"\x89PNG\r\n\x1a\n").unwrap();
            std::fs::write(&target_2, b"\x89PNG\r\n\x1a\n").unwrap();
            std::os::unix::fs::symlink(&target_1, &link).unwrap();
            host.append(
                "ag_rw",
                json!({"type": "tool_call", "detail": {"type": "write", "filePath": link.display().to_string()}}),
            )
            .unwrap();
            assert!(host.is_artifact("ag_rw", &target_1));
            std::fs::remove_file(&link).unwrap();
            std::os::unix::fs::symlink(&target_2, &link).unwrap();
            assert!(!host.is_artifact("ag_rw", &target_1));
            assert!(host.is_artifact("ag_rw", &target_2));
        }
    }

    #[test]
    fn append_stamps_at_on_tool_call_and_assistant_message_but_not_reasoning() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        state.agents.insert(
            "ag_at".into(),
            json!({
                "id": "ag_at",
                "provider": "claude",
                "status": "idle",
                "cwd": home.display().to_string(),
                "archivedAt": Value::Null,
            }),
        );
        let mut host = Host::new(home.to_owned(), state).unwrap();
        host.append(
            "ag_at",
            json!({"type": "tool_call", "callId": "c1", "status": "running"}),
        )
        .unwrap();
        host.append("ag_at", json!({"type": "reasoning", "text": "thinking"}))
            .unwrap();
        host.append(
            "ag_at",
            json!({"type": "assistant_message", "text": "answer"}),
        )
        .unwrap();
        host.append(
            "ag_at",
            json!({
                "type": "tool_call",
                "callId": "c2",
                "status": "completed",
                "at": "2026-01-01T00:00:00Z",
            }),
        )
        .unwrap();

        let items: Vec<Value> = host.timeline("ag_at").unwrap().items().cloned().collect();
        assert_eq!(items.len(), 4);

        let tool_at = items[0]["at"].as_str().expect("tool_call must carry at");
        assert!(chrono::DateTime::parse_from_rfc3339(tool_at).is_ok());

        assert!(items[1].get("at").is_none());

        let assistant_at = items[2]["at"]
            .as_str()
            .expect("assistant_message must carry at");
        assert!(chrono::DateTime::parse_from_rfc3339(assistant_at).is_ok());

        assert_eq!(items[3]["at"], "2026-01-01T00:00:00Z");
    }
}
