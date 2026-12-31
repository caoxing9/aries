use super::Shared;
use crate::timeline::Timeline;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::Duration,
};

const IO_COALESCE_DELAY: Duration = Duration::from_millis(250);

pub(super) type TimelineBatch = (String, u64, crate::timeline::UnsavedLog);
pub(super) type TimelineFlushResults = Vec<(String, Vec<(u64, u64, u64)>, TimelineFlushOutcome)>;

#[derive(Default)]
pub(super) struct IoDiskState {
    pub(super) written_gen: u64,
    pub(super) synced_gen: u64,
    timeline_gen: HashMap<PathBuf, u64>,
    timeline_dir_gen: HashMap<PathBuf, u64>,
}

impl IoDiskState {
    pub(super) fn effective_timeline_gen(&self, path: &Path) -> u64 {
        let file_gen = self.timeline_gen.get(path).copied().unwrap_or(0);
        let dir_gen = path
            .parent()
            .and_then(|parent| self.timeline_dir_gen.get(parent))
            .copied()
            .unwrap_or(0);
        file_gen.max(dir_gen)
    }

    pub(super) fn record_timeline_gen(&mut self, path: PathBuf, io_gen: u64) {
        let entry = self.timeline_gen.entry(path).or_insert(0);
        if io_gen > *entry {
            *entry = io_gen;
        }
    }

    pub(super) fn record_timeline_dir_gen(&mut self, dir: PathBuf, io_gen: u64) {
        let entry = self.timeline_dir_gen.entry(dir).or_insert(0);
        if io_gen > *entry {
            *entry = io_gen;
        }
    }
}

pub(super) enum StateFlushOutcome {
    None,
    WrittenAndSynced(u64),
    Synced(u64),
    Failed,
}

pub(super) enum TimelineFlushOutcome {
    Written(u64),
    Superseded,
    Failed,
}

pub fn start_background_flusher(shared: &Shared) {
    let (notify, mut stop_rx) = {
        let mut host = shared.borrow_mut();
        if host.storage.io_flusher_task.is_some() {
            return;
        }
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        host.storage.io_background_active.set(true);
        host.storage.io_flusher_stop = Some(stop_tx);
        (host.storage.io_notify.clone(), stop_rx)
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
    shared.borrow_mut().storage.io_flusher_task = Some(handle);
}

pub(super) fn flush_disk_batch(
    home: &Path,
    io_lock: &std::sync::Mutex<IoDiskState>,
    timeline_batches: Vec<TimelineBatch>,
    state_bytes: Option<Vec<u8>>,
    state_sync_only: bool,
    target_gen: u64,
) -> (TimelineFlushResults, StateFlushOutcome) {
    let mut disk = io_lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut tl_outcomes = Vec::with_capacity(timeline_batches.len());
    for (key, io_gen, batch) in timeline_batches {
        let outcome = if io_gen <= disk.effective_timeline_gen(&batch.path) {
            TimelineFlushOutcome::Superseded
        } else {
            match Timeline::append_log(&batch.path, &batch.bytes, true) {
                Ok(offset) => {
                    disk.record_timeline_gen(batch.path, io_gen);
                    TimelineFlushOutcome::Written(offset)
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
        let dirty_keys: Vec<String> = host.storage.dirty_timelines.drain().collect();
        let mut timeline_batches = Vec::new();
        let mut in_flight_keys = Vec::new();
        for key in dirty_keys {
            if let Some(batch) = host
                .storage
                .timelines
                .get(&key)
                .and_then(Timeline::snapshot_unsaved_log)
            {
                let io_gen = host.storage.timeline_io_gen.get().wrapping_add(1);
                host.storage.timeline_io_gen.set(io_gen);
                host.storage.in_flight_timelines.insert(key.clone());
                in_flight_keys.push(key.clone());
                timeline_batches.push((key, io_gen, batch));
            }
        }
        let dirty_gen = host.storage.persist_dirty_gen.get();
        let written_gen = host.storage.persist_written_gen.get();
        let synced_gen = host.storage.persist_synced_gen.get();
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
            host.storage.io_lock.clone(),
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
                host.storage.in_flight_timelines.remove(&key);
                match outcome {
                    TimelineFlushOutcome::Written(offset) => {
                        if let Some(tl) = host.storage.timelines.get_mut(&key) {
                            tl.ack_saved(&rows, offset);
                        }
                    }
                    TimelineFlushOutcome::Superseded => {}
                    TimelineFlushOutcome::Failed => {
                        had_error = true;
                        if host.storage.timelines.contains_key(&key) {
                            host.storage.dirty_timelines.insert(key);
                        }
                    }
                }
            }
            match state_outcome {
                StateFlushOutcome::WrittenAndSynced(io_gen) => {
                    if host.storage.persist_written_gen.get() < io_gen {
                        host.storage.persist_written_gen.set(io_gen);
                    }
                    if host.storage.persist_synced_gen.get() < io_gen {
                        host.storage.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Synced(io_gen) => {
                    if host.storage.persist_synced_gen.get() < io_gen {
                        host.storage.persist_synced_gen.set(io_gen);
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
                host.storage.in_flight_timelines.remove(&key);
                if host.storage.timelines.contains_key(&key) {
                    host.storage.dirty_timelines.insert(key);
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
        host.storage.io_background_active.set(false);
        if let Some(stop_tx) = host.storage.io_flusher_stop.take() {
            let _ = stop_tx.send(true);
        }
        host.storage.io_flusher_task.take()
    };
    if let Some(handle) = flusher {
        let _ = handle.await;
    }
    let (home, io_lock, timeline_batches, in_flight_keys, state_bytes, sync_only, target_gen) = {
        let mut host = shared.borrow_mut();
        host.storage.dirty_timelines.clear();
        let mut timeline_batches = Vec::new();
        let mut in_flight_keys = Vec::new();
        let keys: Vec<String> = host.storage.timelines.keys().cloned().collect();
        for key in keys {
            if let Some(batch) = host
                .storage
                .timelines
                .get(&key)
                .and_then(Timeline::snapshot_unsaved_log)
            {
                let io_gen = host.storage.timeline_io_gen.get().wrapping_add(1);
                host.storage.timeline_io_gen.set(io_gen);
                host.storage.in_flight_timelines.insert(key.clone());
                in_flight_keys.push(key.clone());
                timeline_batches.push((key, io_gen, batch));
            }
        }
        let dirty_gen = host.storage.persist_dirty_gen.get();
        let written_gen = host.storage.persist_written_gen.get();
        let synced_gen = host.storage.persist_synced_gen.get();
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
            host.storage.io_lock.clone(),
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
                host.storage.in_flight_timelines.remove(&key);
                if let TimelineFlushOutcome::Written(offset) = outcome
                    && let Some(tl) = host.storage.timelines.get_mut(&key)
                {
                    tl.ack_saved(&rows, offset);
                }
            }
            match state_outcome {
                StateFlushOutcome::WrittenAndSynced(io_gen) => {
                    if host.storage.persist_written_gen.get() < io_gen {
                        host.storage.persist_written_gen.set(io_gen);
                    }
                    if host.storage.persist_synced_gen.get() < io_gen {
                        host.storage.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Synced(io_gen) => {
                    if host.storage.persist_synced_gen.get() < io_gen {
                        host.storage.persist_synced_gen.set(io_gen);
                    }
                }
                StateFlushOutcome::Failed | StateFlushOutcome::None => {}
            }
        }
        Err(_) => {
            for key in in_flight_keys {
                host.storage.in_flight_timelines.remove(&key);
            }
        }
    }
}
