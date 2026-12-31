use super::{Host, flusher::IoDiskState, now};
use crate::{provider, timeline::Timeline};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    rc::Rc,
    sync::Arc,
};
use tokio::sync::Notify;

pub(super) const MAX_WARM_TIMELINES: usize = 48;

pub(super) struct StorageEngine {
    pub(super) timelines: HashMap<String, Timeline>,
    pub(super) timeline_lru: HashMap<String, u64>,
    pub(super) timeline_tick: u64,
    pub(super) watched_agents: HashMap<String, usize>,
    pub(super) dirty_timelines: HashSet<String>,
    pub(super) in_flight_timelines: HashSet<String>,
    pub(super) timeline_io_gen: Cell<u64>,
    pub(super) persist_dirty_gen: Cell<u64>,
    pub(super) persist_written_gen: Cell<u64>,
    pub(super) persist_synced_gen: Cell<u64>,
    pub(super) io_notify: Rc<Notify>,
    pub(super) io_background_active: Cell<bool>,
    pub(super) io_flusher_stop: Option<tokio::sync::watch::Sender<bool>>,
    pub(super) io_flusher_task: Option<tokio::task::JoinHandle<()>>,
    pub(super) io_lock: Arc<std::sync::Mutex<IoDiskState>>,
}

impl StorageEngine {
    pub(super) fn new() -> Self {
        Self {
            timelines: HashMap::new(),
            timeline_lru: HashMap::new(),
            timeline_tick: 0,
            watched_agents: HashMap::new(),
            dirty_timelines: HashSet::new(),
            in_flight_timelines: HashSet::new(),
            timeline_io_gen: Cell::new(0),
            persist_dirty_gen: Cell::new(0),
            persist_written_gen: Cell::new(0),
            persist_synced_gen: Cell::new(0),
            io_notify: Rc::new(Notify::new()),
            io_background_active: Cell::new(false),
            io_flusher_stop: None,
            io_flusher_task: None,
            io_lock: Arc::new(std::sync::Mutex::new(IoDiskState::default())),
        }
    }
}

pub(super) fn save_timeline_with(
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

pub(super) fn cut_timeline_with(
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

pub(super) fn remove_timeline_with(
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

impl Host {
    pub(crate) fn persist(&self) -> io::Result<()> {
        self.projection
            .agent_meta_epoch
            .set(self.projection.agent_meta_epoch.get().wrapping_add(1));
        let target_gen = self.storage.persist_dirty_gen.get().wrapping_add(1);
        self.storage.persist_dirty_gen.set(target_gen);
        let bytes = serde_json::to_vec(&self.state)?;
        let write_res = {
            let mut disk = self
                .storage
                .io_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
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
        if write_res.is_ok() && self.storage.persist_written_gen.get() < target_gen {
            self.storage.persist_written_gen.set(target_gen);
        }
        if self.storage.io_background_active.get() {
            self.storage.io_notify.notify_one();
        }
        write_res
    }

    pub(crate) fn persist_coalesced(&self) -> io::Result<()> {
        self.projection
            .agent_meta_epoch
            .set(self.projection.agent_meta_epoch.get().wrapping_add(1));
        let target_gen = self.storage.persist_dirty_gen.get().wrapping_add(1);
        self.storage.persist_dirty_gen.set(target_gen);
        if self.storage.io_background_active.get() {
            self.storage.io_notify.notify_one();
            return Ok(());
        }
        let bytes = serde_json::to_vec(&self.state)?;
        let write_res = {
            let mut disk = self
                .storage
                .io_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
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
        if write_res.is_ok() && self.storage.persist_written_gen.get() < target_gen {
            self.storage.persist_written_gen.set(target_gen);
        }
        write_res
    }

    pub(super) fn load_timeline_locked(&self, path: PathBuf) -> io::Result<Timeline> {
        let _disk = self
            .storage
            .io_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        Timeline::load(path)
    }

    pub(crate) fn watch_agents(&mut self, ids: &[String]) {
        for id in ids {
            *self.storage.watched_agents.entry(id.clone()).or_insert(0) += 1;
        }
    }

    pub(crate) fn unwatch_agents(&mut self, ids: &[String]) {
        for id in ids {
            if let Some(count) = self.storage.watched_agents.get_mut(id) {
                if *count <= 1 {
                    self.storage.watched_agents.remove(id);
                } else {
                    *count -= 1;
                }
            }
        }
    }

    fn touch_timeline(&mut self, key: &str) {
        self.storage.timeline_tick = self.storage.timeline_tick.wrapping_add(1);
        self.storage
            .timeline_lru
            .insert(key.to_owned(), self.storage.timeline_tick);
    }

    fn is_timeline_pinned(&self, key: &str) -> bool {
        if self.storage.in_flight_timelines.contains(key) {
            return true;
        }
        let owner = key.split('/').next().unwrap_or(key);
        self.sessions.live.contains_key(owner)
            || self.sessions.active_turns.contains_key(owner)
            || self.storage.watched_agents.contains_key(owner)
            || self.state.agents.get(owner).is_some_and(|agent| {
                matches!(agent["status"].as_str(), Some("running" | "initializing"))
            })
    }

    pub(super) fn evict_idle_timelines(&mut self, keep_key: &str) {
        let mut failed: HashSet<String> = HashSet::new();
        while self.storage.timelines.len() > MAX_WARM_TIMELINES {
            let victim = self
                .storage
                .timelines
                .keys()
                .filter(|key| {
                    key.as_str() != keep_key
                        && !failed.contains(key.as_str())
                        && !self.is_timeline_pinned(key)
                })
                .min_by_key(|key| self.storage.timeline_lru.get(*key).copied().unwrap_or(0))
                .cloned();
            let Some(victim) = victim else {
                break;
            };
            let save_err = if let Some(tl) = self.storage.timelines.get_mut(&victim)
                && tl.has_unsaved()
            {
                save_timeline_with(&self.storage.io_lock, &self.storage.timeline_io_gen, tl).err()
            } else {
                None
            };
            if let Some(error) = save_err {
                eprintln!("Saving timeline {victim} before eviction: {error}");
                self.storage.dirty_timelines.insert(victim.clone());
                failed.insert(victim);
                continue;
            }
            self.storage.dirty_timelines.remove(&victim);
            self.storage.timelines.remove(&victim);
            self.storage.timeline_lru.remove(&victim);
        }
    }

    pub(super) fn insert_timeline(&mut self, key: String, timeline: Timeline) {
        self.storage.timelines.insert(key.clone(), timeline);
        self.touch_timeline(&key);
        self.evict_idle_timelines(&key);
    }

    pub(crate) fn timeline(&mut self, agent: &str) -> Result<&mut Timeline, String> {
        if !self.state.agents.contains_key(agent) {
            return Err("Unknown conversation".into());
        }
        if !self.storage.timelines.contains_key(agent) {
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
                    save_timeline_with(
                        &self.storage.io_lock,
                        &self.storage.timeline_io_gen,
                        &mut timeline,
                    )
                    .map_err(|error| error.to_string())?;
                    if end > 0 && !said.is_empty() {
                        self.state.agents.get_mut(agent).unwrap()["readTo"] = json!(end);
                        self.persist().map_err(|error| error.to_string())?;
                    }
                }
            }
            if !self.sessions.live.contains_key(agent) {
                for item in timeline.unfinished("canceled") {
                    timeline.push(&item);
                }
                save_timeline_with(
                    &self.storage.io_lock,
                    &self.storage.timeline_io_gen,
                    &mut timeline,
                )
                .map_err(|error| error.to_string())?;
            }
            self.insert_timeline(agent.to_owned(), timeline);
        } else {
            self.touch_timeline(agent);
        }
        Ok(self.storage.timelines.get_mut(agent).unwrap())
    }

    pub(super) fn subtimeline(
        &mut self,
        agent: &str,
        started: &str,
    ) -> Result<&mut Timeline, String> {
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
        if !self.storage.timelines.contains_key(&key) {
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
        Ok(self.storage.timelines.get_mut(&key).unwrap())
    }

    pub(super) fn forget(&mut self, agents: &[String]) -> io::Result<()> {
        for agent in agents {
            let started = format!("{agent}/");
            if let Some(record) = self.state.agents.remove(agent) {
                crate::peers::orphaned(&record["agentHost"]);
            }
            self.state.subagents.remove(agent);
            self.state.dismissed_subagents.remove(agent);
            self.state.inbox.remove(agent);
            self.drop_session(agent);
            self.sessions.stopping.remove(agent);
            self.sessions.background.remove(agent);
            self.sessions.rewinds.remove(agent);
            self.sessions.behind.remove(agent);
            self.artifacts.entries.remove(agent);
            self.projection.usage_meta.remove(agent);
            self.projection.last_deliverable.remove(agent);
            self.projection.turn_subagents.remove(agent);
            self.storage
                .timelines
                .retain(|key, _| key != agent && !key.starts_with(&started));
            self.storage
                .timeline_lru
                .retain(|key, _| key != agent && !key.starts_with(&started));
            self.storage
                .dirty_timelines
                .retain(|key| key != agent && !key.starts_with(&started));
        }
        self.state
            .creations
            .retain(|_, agent| !agents.contains(agent));
        self.persist()?;
        for agent in agents {
            for gone in [
                remove_timeline_with(
                    &self.storage.io_lock,
                    &self.storage.timeline_io_gen,
                    &self.home,
                    agent,
                ),
                crate::pictures::remove(&self.home, agent),
            ] {
                if let Err(error) = gone {
                    eprintln!("Deleting what was kept of {agent}: {error}");
                }
            }
        }
        Ok(())
    }

    pub(crate) fn append(&mut self, agent: &str, mut item: Value) -> Result<u64, String> {
        if matches!(
            item["type"].as_str(),
            Some("assistant_message" | "tool_call")
        ) && item["at"].is_null()
        {
            item["at"] = now();
        }
        crate::timeline::normalize_item(&mut item);
        let item_kind = item["type"].as_str().unwrap_or_default().to_owned();
        let bg = self.storage.io_background_active.get();
        let seq = self.timeline(agent)?.push(&item);
        if matches!(item_kind.as_str(), "assistant_message" | "reasoning") {
        } else if bg && item_kind == "tool_call" {
            self.storage.dirty_timelines.insert(agent.to_owned());
            self.storage.io_notify.notify_one();
        } else {
            let save_res = {
                let timeline = self.storage.timelines.get_mut(agent).unwrap();
                save_timeline_with(
                    &self.storage.io_lock,
                    &self.storage.timeline_io_gen,
                    timeline,
                )
            };
            if let Err(error) = save_res {
                if bg {
                    self.storage.dirty_timelines.insert(agent.to_owned());
                    self.storage.io_notify.notify_one();
                }
                return Err(error.to_string());
            }
            self.storage.dirty_timelines.remove(agent);
        }
        let should_publish_turn_subagents = crate::timeline::is_human_user_message(&item)
            || crate::timeline::item_has_subagent_signal(&item)
            || (item_kind == "user_message" && self.projection.turn_subagents.contains_key(agent));
        let epoch = self.epoch(agent);
        self.publish(
            "agent_stream",
            json!({"agentId":agent,"seq":seq,"epoch":epoch,"event":{"type":"timeline","item":item}}),
        );
        if should_publish_turn_subagents {
            self.maybe_publish_turn_subagents(agent);
        }
        Ok(seq)
    }

    pub(crate) fn current_turn_key(&mut self, agent: &str) -> Option<String> {
        let epoch = self.epoch(agent);
        self.timeline(agent).ok()?.current_turn_key(&epoch)
    }

    pub(super) fn epoch(&self, agent: &str) -> String {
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
}
