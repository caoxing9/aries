use super::{Host, Shared, storage::save_timeline_with};
use crate::{history, provider, timeline::StagedLog};
use serde_json::{Value, json};
use std::{io, path::PathBuf};

#[derive(PartialEq)]
struct Load {
    home: PathBuf,
    path: PathBuf,
    provider: Option<String>,
    session: Option<String>,
    generation: u64,
    live: bool,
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
            live: host.sessions.live.contains_key(agent),
            generation: disk.effective_timeline_gen(&path),
            path,
            provider: record["provider"].as_str().map(str::to_owned),
            session: record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }

    fn prepare(&self) -> io::Result<StagedLog> {
        let mut prepared = StagedLog::open(&self.path, !self.live)?;
        if !prepared.timeline.is_empty() || prepared.timeline.seq() != 0 {
            return Ok(prepared);
        }
        let (Some(provider), Some(session)) = (&self.provider, &self.session) else {
            return Ok(prepared);
        };
        let config = crate::config::read(&self.home)?;
        let settings = &config["providers"][provider];
        let Some(family) = provider::family(provider, settings) else {
            return Ok(prepared);
        };
        let source = history::record(family, settings, session);
        if family == "codex" {
            return match source {
                Some(source) => StagedLog::import(&self.path, &source),
                None => Ok(prepared),
            };
        }
        let (items, end) = match source {
            Some(path) => history::since(family, &path, 0).unwrap_or_default(),
            None => (history::read(family, settings, session), 0),
        };
        for item in items {
            prepared.timeline.push_owned(item);
        }
        if !self.live {
            for item in prepared.timeline.unfinished("canceled") {
                prepared.timeline.push_owned(item);
            }
        }
        prepared.end = end;
        Ok(prepared)
    }
}

impl Host {
    fn install_timeline(
        &mut self,
        agent: &str,
        mut prepared: StagedLog,
        generation: u64,
    ) -> io::Result<()> {
        let archive = prepared.archive.take();
        let (mut timeline, end) = self.publish_staged(prepared, generation)?;
        save_timeline_with(
            &self.storage.io_lock,
            &self.storage.timeline_io_gen,
            &mut timeline,
        )?;
        if end > 0 && !timeline.is_empty() {
            let record = self.state.agents.get_mut(agent).unwrap();
            record["readTo"] = json!(end);
            super::history_sync::set_archive(record, archive);
            self.persist()?;
        }
        self.insert_timeline(agent.to_owned(), timeline);
        Ok(())
    }

    pub(super) fn load_agent_timeline(&mut self, agent: &str) -> Result<(), String> {
        let plan = Load::plan(self, agent)?;
        let prepared = plan.prepare().map_err(|e| e.to_string())?;
        self.install_timeline(agent, prepared, plan.generation)
            .map_err(|e| e.to_string())
    }
}

pub(super) async fn warm(shared: &Shared, agent: &str, existing_only: bool) -> Result<(), String> {
    let (queue, slots) = {
        let mut host = shared.borrow_mut();
        if host.storage.timelines.contains_key(agent) {
            return Ok(());
        }
        (
            host.storage.load_queue(agent),
            host.storage.load_slots.clone(),
        )
    };
    let _guard = queue.lock().await;
    if shared.borrow().storage.timelines.contains_key(agent) {
        return Ok(());
    }
    let _slot = slots.acquire().await.map_err(|e| e.to_string())?;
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
    host.install_timeline(agent, prepared.map_err(|e| e.to_string())?, plan.generation)
        .map_err(|e| e.to_string())
}
