use super::{Host, Shared, now};
use super::{sessions::clear_prediction, storage::save_timeline_with, turns::SETTLES};
use crate::provider::ops::sessions;
use crate::{history, provider};
use chrono::{DateTime, FixedOffset, Utc};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(PartialEq)]
struct Outside {
    family: &'static str,
    settings: Value,
    session: String,
    read_to: Option<usize>,
    ended: DateTime<FixedOffset>,
    known: HashSet<String>,
}

impl Outside {
    fn record(&self) -> Option<PathBuf> {
        history::record(self.family, &self.settings, &self.session)
    }

    fn read(&self, path: &Path) -> std::io::Result<(Vec<Value>, usize)> {
        let (mut said, end) = history::since(self.family, path, self.read_to.unwrap_or(0))?;
        if self.read_to.is_none() {
            let begins = said.iter().position(|m| {
                m["type"] == "user_message"
                    && m["messageId"]
                        .as_str()
                        .is_none_or(|id| !self.known.contains(id))
                    && m["at"]
                        .as_str()
                        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                        .is_some_and(|at| at > self.ended)
            });
            said = begins.map(|at| said.split_off(at)).unwrap_or_default();
        }
        Ok((said, end))
    }
}

#[derive(Clone)]
pub(super) enum Told {
    Archived(bool),
    Named(String),
}

pub(super) async fn follow(shared: &Shared, agent: &str) -> Result<(), String> {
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
    if host.outside(agent).as_ref() != Some(&outside) {
        return Ok(());
    }
    host.went_on(agent, said, end)
}

pub(super) fn tell_codex(host: &Host, agents: &[String], told: &Told) {
    let Ok(cfg) = crate::config::read(&host.home) else {
        return;
    };
    let threads: Vec<(Value, String)> = agents
        .iter()
        .filter_map(|id| host.state.agents.get(id))
        .filter_map(|agent| {
            let p = agent["provider"].as_str()?;
            let s = cfg["providers"][p].clone();
            let t = agent.pointer("/persistence/sessionId")?.as_str()?;
            (provider::family(p, &s) == Some("codex")).then(|| (s, t.to_owned()))
        })
        .collect();
    if threads.is_empty() {
        return;
    }
    let told = told.clone();
    let what = match &told {
        Told::Archived(true) => "Archiving",
        Told::Archived(false) => "Unarchiving",
        Told::Named(_) => "Naming",
    };
    tokio::task::spawn_local(async move {
        for (cfg, id) in threads {
            let done = match &told {
                Told::Archived(a) => sessions::archive_thread("codex", &cfg, &id, *a).await,
                Told::Named(n) => sessions::rename_thread("codex", &cfg, &id, n).await,
            };
            if let Err(error) = done {
                eprintln!("{what} Codex thread {id}: {error}");
            }
        }
    });
}

impl Host {
    fn outside(&mut self, agent: &str) -> Option<Outside> {
        let r = self.state.agents.get(agent)?;
        if r["status"] == "running" {
            return None;
        }
        let session = r.pointer("/persistence/sessionId")?.as_str()?.to_owned();
        let p = r["provider"].as_str()?;
        let settings = crate::config::read(&self.home).ok()?["providers"][p].clone();
        let family = provider::family(p, &settings).filter(|f| matches!(*f, "claude" | "codex"))?;
        let ended = DateTime::parse_from_rfc3339(r["updatedAt"].as_str()?).ok()?;
        let read_to = r["readTo"].as_u64().map(|end| end as usize);
        let path = self.home.join("timelines").join(format!("{agent}.jsonl"));
        if !self.storage.timelines.contains_key(agent) && !path.exists() {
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

    fn went_on(&mut self, agent: &str, said: Vec<Value>, end: usize) -> Result<(), String> {
        if said.is_empty() {
            return Ok(());
        }
        let timeline = self.timeline(agent)?;
        for item in &said {
            timeline.push(item);
        }
        let st = &mut self.storage;
        let tl = st.timelines.get_mut(agent).unwrap();
        save_timeline_with(&st.io_lock, &st.timeline_io_gen, tl).map_err(|e| e.to_string())?;
        st.dirty_timelines.remove(agent);
        self.sessions.behind.insert(agent.to_owned());
        let record = self.state.agents.get_mut(agent).ok_or("Unknown agent")?;
        record["readTo"] = json!(end);
        record["updatedAt"] = now();
        clear_prediction(record, self.sessions.live.get(agent));
        let _ = crate::habits::clear_for_agent(&self.home, agent, record);
        self.persist().map_err(|error| error.to_string())?;
        self.publish("agent.timeline.replacement", json!({"agentId":agent}));
        self.maybe_publish_turn_subagents(agent);
        Ok(())
    }

    pub(super) fn catch_up(&mut self, agent: &str) -> Result<(), String> {
        let Some((o, path)) = self.outside(agent).and_then(|o| o.record().map(|p| (o, p))) else {
            return Ok(());
        };
        let meta = std::fs::metadata(&path).map_err(|error| error.to_string())?;
        let written = match o.read_to {
            Some(end) => meta.len() > end as u64,
            None => meta
                .modified()
                .is_ok_and(|at| DateTime::<Utc>::from(at) > o.ended + SETTLES),
        };
        if !written {
            return Ok(());
        }
        let (said, end) = o.read(&path).map_err(|error| error.to_string())?;
        self.went_on(agent, said, end)
    }
}
