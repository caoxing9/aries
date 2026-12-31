use super::{Host, Shared, storage::save_timeline_with};
use crate::{
    history, provider,
    timeline::{Import, Timeline},
};
use serde_json::{Value, json};
use std::{io, path::PathBuf};

#[derive(PartialEq)]
struct Load {
    home: PathBuf,
    path: PathBuf,
    provider: Option<String>,
    session: Option<String>,
    generation: u64,
}

enum Prepared {
    Existing(Timeline, usize),
    Imported(Import),
}

impl Load {
    fn plan(host: &Host, agent: &str) -> Result<Self, String> {
        let record = host
            .state
            .agents
            .get(agent)
            .filter(|_| {
                !agent.is_empty()
                    && agent
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            })
            .ok_or("Unknown conversation")?;
        let path = host.home.join("timelines").join(format!("{agent}.jsonl"));
        let disk = host
            .storage
            .io_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        Ok(Self {
            home: host.home.clone(),
            generation: disk.effective_timeline_gen(&path),
            path,
            provider: record["provider"].as_str().map(str::to_owned),
            session: record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }

    fn prepare(&self) -> io::Result<Prepared> {
        let mut timeline = Timeline::preload(&self.path)?;
        if !timeline.is_empty() || timeline.seq() != 0 {
            return Ok(Prepared::Existing(timeline, 0));
        }
        let (Some(provider), Some(session)) = (&self.provider, &self.session) else {
            return Ok(Prepared::Existing(timeline, 0));
        };
        let config = crate::config::read(&self.home)?;
        let settings = &config["providers"][provider];
        let Some(family) = provider::family(provider, settings) else {
            return Ok(Prepared::Existing(timeline, 0));
        };
        let source = history::record(family, settings, session);
        if family == "codex" {
            return match source {
                Some(source) => Import::prepare(&self.path, &source).map(Prepared::Imported),
                None => Ok(Prepared::Existing(timeline, 0)),
            };
        }
        let (items, end) = match source {
            Some(path) => history::since(family, &path, 0).unwrap_or_default(),
            None => (history::read(family, settings, session), 0),
        };
        for item in items {
            timeline.push_owned(item);
        }
        Ok(Prepared::Existing(timeline, end))
    }
}

impl Host {
    fn install_timeline(&mut self, agent: &str, prepared: Prepared) -> io::Result<()> {
        let (mut timeline, end) = match prepared {
            Prepared::Imported(import) => {
                let mut disk = self
                    .storage
                    .io_lock
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                let result = import.publish()?;
                let generation = self.storage.timeline_io_gen.get().wrapping_add(1);
                self.storage.timeline_io_gen.set(generation);
                disk.record_timeline_gen(result.0.path().to_owned(), generation);
                result
            }
            Prepared::Existing(timeline, end) => (timeline, end),
        };
        timeline.compact_if_needed()?;
        if !self.sessions.live.contains_key(agent) {
            for item in timeline.unfinished("canceled") {
                timeline.push_owned(item);
            }
        }
        save_timeline_with(
            &self.storage.io_lock,
            &self.storage.timeline_io_gen,
            &mut timeline,
        )?;
        if end > 0 && !timeline.is_empty() {
            self.state.agents.get_mut(agent).unwrap()["readTo"] = json!(end);
            self.persist()?;
        }
        self.insert_timeline(agent.to_owned(), timeline);
        Ok(())
    }

    pub(super) fn load_agent_timeline(&mut self, agent: &str) -> Result<(), String> {
        let plan = Load::plan(self, agent)?;
        let prepared = plan.prepare().map_err(|e| e.to_string())?;
        self.install_timeline(agent, prepared)
            .map_err(|e| e.to_string())
    }
}

pub(super) async fn warm(shared: &Shared, agent: &str, existing_only: bool) -> Result<(), String> {
    let queue = {
        let host = shared.borrow();
        if host.storage.timelines.contains_key(agent) {
            return Ok(());
        }
        host.storage.load_queue.clone()
    };
    let _guard = queue.lock().await;
    let plan = {
        let host = shared.borrow();
        if host.storage.timelines.contains_key(agent) {
            return Ok(());
        }
        Load::plan(&host, agent)?
    };
    if existing_only && !plan.path.exists() {
        return Ok(());
    }
    let (plan, prepared) = tokio::task::spawn_blocking(move || {
        let prepared = plan.prepare();
        (plan, prepared)
    })
    .await
    .map_err(|e| e.to_string())?;
    let mut host = shared.borrow_mut();
    if host.storage.timelines.contains_key(agent) || Load::plan(&host, agent)? != plan {
        return Ok(());
    }
    host.install_timeline(agent, prepared.map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}
