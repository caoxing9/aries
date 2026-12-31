mod artifacts;
mod bootstrap;
mod checkouts;
mod events;
mod flusher;
mod history_sync;
mod import_sessions;
mod projection;
mod provider_ops;
mod recovery;
mod rpc;
mod sessions;
mod storage;
mod subagents;
#[cfg(test)]
mod tests;
mod timeline_load;
mod turn_events;
mod turns;

use crate::state::State;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    rc::Rc,
    sync::Arc,
    time::Instant,
};
use tokio::sync::{Notify, broadcast};

pub use artifacts::artifact_read;
pub(crate) use artifacts::artifacts_request_async;
pub use checkouts::{unwatch_diff, watch_checkouts, watch_diff};
pub use events::EventFrame;
pub use flusher::{flush_all_on_shutdown, start_background_flusher};
pub(crate) use projection::{enrich, enrich_batch, provider_features};
pub use provider_ops::commands;
pub(crate) use rpc::handles_async;
pub use rpc::{create, dispatch, slow};
pub(crate) use turns::{check_input, send_message, send_turn};

use artifacts::ArtifactCache;
use checkouts::CheckoutWatch;
use projection::ProjectionCache;
use sessions::SessionPool;
use storage::StorageEngine;

#[cfg(test)]
use crate::{
    provider::{Event, Outcome},
    timeline::Timeline,
};
#[cfg(test)]
use flusher::{StateFlushOutcome, TimelineFlushOutcome, flush_disk_batch};
#[cfg(test)]
use projection::standing;
#[cfg(test)]
use recovery::host_port_of_url;
#[cfg(test)]
use sessions::LiveSession;
#[cfg(test)]
use std::time::Duration;
#[cfg(test)]
use storage::{MAX_WARM_TIMELINES, cut_timeline_with, save_timeline_with};
#[cfg(test)]
use subagents::resolve_subagent_parent;
#[cfg(test)]
use turn_events::handle_event;
#[cfg(test)]
use turns::{AUTOMATION_OUTPUT_LIMIT, ActiveTurn};

pub type Shared = Rc<RefCell<Host>>;

pub(crate) struct OrchestrationRuntime {
    pub(crate) inbox_retry: HashMap<String, (u32, Instant)>,
    pub(crate) pending_worker_spawns: HashMap<(String, Option<String>), usize>,
    pub(crate) settling_workers: HashSet<String>,
    pub(crate) worker_notify: Rc<Notify>,
    pub(crate) active_waiters: HashMap<String, usize>,
    pub(crate) review_patches: VecDeque<(String, String, crate::git::ReviewPatch)>,
}

impl OrchestrationRuntime {
    pub(super) fn new() -> Self {
        Self {
            inbox_retry: HashMap::new(),
            pending_worker_spawns: HashMap::new(),
            settling_workers: HashSet::new(),
            worker_notify: Rc::new(Notify::new()),
            active_waiters: HashMap::new(),
            review_patches: VecDeque::new(),
        }
    }
}

pub struct Host {
    pub home: PathBuf,
    pub state: State,
    pub events: broadcast::Sender<Arc<EventFrame>>,
    pub(crate) models: crate::models::watch::Watch,
    pub(crate) approvals: crate::provider::approvals::Approvals,
    pub restart: bool,
    pub terminals: crate::terminal::Terminals,
    pub probing: HashSet<String>,
    pub push: crate::push::Pusher,
    pub(crate) outbox: crate::schedule::Outbox,
    pub(crate) worktree_sweep_running: bool,
    pub(crate) orch: OrchestrationRuntime,
    storage: StorageEngine,
    sessions: SessionPool,
    checkouts: CheckoutWatch,
    artifacts: ArtifactCache,
    projection: ProjectionCache,
}

pub fn envelope(kind: &str, payload: Value) -> Value {
    json!({"type":"session","message":{"type":kind,"payload":payload}})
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

impl Host {
    pub(crate) fn notify_worker_waiters(&self) {
        self.orch.worker_notify.notify_waiters();
    }

    pub(crate) fn is_known_cwd(&self, cwd: &str) -> bool {
        if cwd.is_empty() {
            return false;
        }
        self.state
            .workspaces
            .values()
            .any(|workspace| workspace["workspaceDirectory"].as_str() == Some(cwd))
            || self
                .state
                .projects
                .values()
                .any(|project| project["projectRootPath"].as_str() == Some(cwd))
    }
}
