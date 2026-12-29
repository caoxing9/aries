use super::{Host, Shared, envelope};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Semaphore, broadcast};
use tokio_tungstenite::tungstenite::Utf8Bytes;

const CHECKOUT_WATCH_CONCURRENCY: usize = 6;

pub(crate) struct DiffWatcher {
    subscribers: usize,
    tx: broadcast::Sender<Utf8Bytes>,
    task: tokio::task::JoinHandle<()>,
}

pub(super) struct CheckoutWatch {
    pub(super) creating: HashSet<String>,
    pub(super) watch_sem: Arc<Semaphore>,
    pub(super) diff_watchers: HashMap<String, DiffWatcher>,
    pub(super) counted: HashSet<String>,
    pub(super) stale: HashSet<String>,
    pub(super) counting: HashSet<String>,
}

impl CheckoutWatch {
    pub(super) fn new() -> Self {
        Self {
            creating: HashSet::new(),
            watch_sem: Arc::new(Semaphore::new(CHECKOUT_WATCH_CONCURRENCY)),
            diff_watchers: HashMap::new(),
            counted: HashSet::new(),
            stale: HashSet::new(),
            counting: HashSet::new(),
        }
    }
}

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
            let new = !host.checkouts.counted.contains(&id);
            if (new || host.checkouts.stale.contains(&id)) && !host.checkouts.counting.contains(&id)
            {
                host.checkouts.stale.remove(&id);
                host.checkouts.counted.insert(id.clone());
                host.checkouts.counting.insert(id.clone());
                due.push((id, dir));
            }
        }
        (due, host.checkouts.watch_sem.clone())
    };
    for (id, dir) in due {
        let shared = shared.clone();
        let sem = sem.clone();
        tokio::task::spawn_local(async move {
            let Ok(_permit) = sem.acquire_owned().await else {
                shared.borrow_mut().checkouts.counting.remove(&id);
                return;
            };
            let summary = crate::git::summary(&dir).await;
            let mut host = shared.borrow_mut();
            host.checkouts.counting.remove(&id);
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

pub fn watch_diff(
    shared: &Shared,
    cwd: &str,
    initial_digest: Option<Vec<u8>>,
) -> broadcast::Receiver<Utf8Bytes> {
    let mut host = shared.borrow_mut();
    if let Some(watcher) = host.checkouts.diff_watchers.get_mut(cwd) {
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
    host.checkouts.diff_watchers.insert(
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
    let remove = if let Some(watcher) = host.checkouts.diff_watchers.get_mut(cwd) {
        watcher.subscribers = watcher.subscribers.saturating_sub(1);
        watcher.subscribers == 0
    } else {
        false
    };
    if remove && let Some(watcher) = host.checkouts.diff_watchers.remove(cwd) {
        watcher.task.abort();
    }
}

impl Host {
    pub(crate) fn mark_workspace_stale(&mut self, workspace: &str) {
        self.checkouts.stale.insert(workspace.to_owned());
    }
}
