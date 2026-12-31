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
    archive: Option<String>,
    ended: DateTime<FixedOffset>,
    known: HashSet<String>,
}

struct Source {
    path: PathBuf,
    archive: Option<String>,
}

pub(super) fn set_archive(record: &mut Value, stamp: Option<String>) {
    if let Some(stamp) = stamp {
        record["readArchive"] = Value::String(stamp);
    } else if let Some(record) = record.as_object_mut() {
        record.remove("readArchive");
    }
}

struct Batch {
    said: Vec<Value>,
    end: usize,
    more: Option<history::CodexStream>,
}

impl Outside {
    fn record(&self, changed_only: bool) -> std::io::Result<Option<Source>> {
        let Some(path) = history::record(self.family, &self.settings, &self.session) else {
            return Ok(None);
        };
        let archive = history::archive_stamp(&path);
        if archive.is_some() && archive == self.archive {
            return Ok(None);
        }
        if changed_only {
            let meta = path.metadata()?;
            let written = match self.read_to {
                Some(_) if history::is_archive(&path) => true,
                Some(end) => meta.len() > end as u64,
                None => meta
                    .modified()
                    .is_ok_and(|at| DateTime::<Utc>::from(at) > self.ended + SETTLES),
            };
            if !written {
                return Ok(None);
            }
        }
        Ok(Some(Source { path, archive }))
    }

    fn read(&self, path: &Path, stream: Option<history::CodexStream>) -> std::io::Result<Batch> {
        let starts_new_turn = |m: &Value| {
            m["type"] == "user_message"
                && m["messageId"]
                    .as_str()
                    .is_none_or(|id| !self.known.contains(id))
                && m["at"]
                    .as_str()
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                    .is_some_and(|at| at > self.ended)
        };
        let from = self.read_to.unwrap_or(0);
        if self.family == "codex" {
            let mut stream = match stream {
                Some(stream) => stream,
                None => history::CodexStream::open(path, from)?,
            };
            let mut said = Vec::new();
            let mut start = stream.offset().max(from);
            while let Some(item) = stream.next_item()? {
                if self.read_to.is_none() && said.is_empty() && !starts_new_turn(&item) {
                    start = stream.offset();
                    continue;
                }
                said.push(item);
                if said.len() >= 512 || stream.offset() - start >= 4 * 1024 * 1024 {
                    return Ok(Batch {
                        said,
                        end: stream.offset(),
                        more: Some(stream),
                    });
                }
            }
            return Ok(Batch {
                said,
                end: stream.offset(),
                more: None,
            });
        }
        let (mut said, end) = history::since(self.family, path, from)?;
        if self.read_to.is_none() {
            let begins = said.iter().position(starts_new_turn);
            said = begins.map(|at| said.split_off(at)).unwrap_or_default();
        }
        Ok(Batch {
            said,
            end,
            more: None,
        })
    }
}

#[derive(Clone)]
pub(super) enum Told {
    Archived(bool),
    Named(String),
}

pub(super) async fn follow(shared: &Shared, agent: &str) -> Result<(), String> {
    follow_updates(shared, agent, false).await
}

pub(super) async fn follow_updates(
    shared: &Shared,
    agent: &str,
    changed_only: bool,
) -> Result<(), String> {
    let Some(mut outside) = shared.borrow_mut().outside(agent) else {
        return Ok(());
    };
    let mut source = None;
    let mut stream = None;
    loop {
        let read = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
            let source = match source {
                Some(source) => source,
                None => {
                    let Some(source) = outside.record(changed_only)? else {
                        return Ok(None);
                    };
                    source
                }
            };
            let batch = outside.read(&source.path, stream)?;
            Ok(Some((outside, source, batch)))
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        let Some((expected, mut record, batch)) = read else {
            return Ok(());
        };
        let mut host = shared.borrow_mut();
        if host.outside(agent).as_ref() != Some(&expected) {
            return Ok(());
        }
        let archive = if batch.more.is_none() {
            record.archive.take()
        } else {
            None
        };
        host.went_on(agent, batch.said, batch.end, archive)?;
        if batch.more.is_none() {
            return Ok(());
        }
        let Some(next) = host.outside(agent) else {
            return Ok(());
        };
        outside = next;
        source = Some(record);
        stream = batch.more;
    }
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
        let archive = r["readArchive"].as_str().map(str::to_owned);
        let path = self.home.join("timelines").join(format!("{agent}.jsonl"));
        if !self.storage.timelines.contains_key(agent) && !path.exists() {
            return None;
        }
        let known = if read_to.is_some() {
            HashSet::new()
        } else {
            self.timeline(agent)
                .ok()?
                .resident_items()
                .filter(|item| item["type"] == "user_message")
                .filter_map(|item| item["messageId"].as_str().map(str::to_owned))
                .collect()
        };
        Some(Outside {
            family,
            settings,
            session,
            read_to,
            archive,
            ended,
            known,
        })
    }

    fn went_on(
        &mut self,
        agent: &str,
        said: Vec<Value>,
        end: usize,
        archive: Option<String>,
    ) -> Result<(), String> {
        if said.is_empty() {
            if archive.is_some() {
                let record = self.state.agents.get_mut(agent).ok_or("Unknown agent")?;
                set_archive(record, archive);
                self.persist().map_err(|error| error.to_string())?;
            }
            return Ok(());
        }
        let timeline = self.timeline(agent)?;
        for item in said {
            timeline.push_owned(item);
        }
        let st = &mut self.storage;
        let tl = st.timelines.get_mut(agent).unwrap();
        save_timeline_with(&st.io_lock, &st.timeline_io_gen, tl).map_err(|e| e.to_string())?;
        st.dirty_timelines.remove(agent);
        self.sessions.behind.insert(agent.to_owned());
        let record = self.state.agents.get_mut(agent).ok_or("Unknown agent")?;
        record["readTo"] = json!(end);
        set_archive(record, archive);
        record["updatedAt"] = now();
        clear_prediction(record, self.sessions.live.get(agent));
        let _ = crate::habits::clear_for_agent(&self.home, agent, record);
        self.persist().map_err(|error| error.to_string())?;
        self.publish("agent.timeline.replacement", json!({"agentId":agent}));
        self.maybe_publish_turn_subagents(agent);
        Ok(())
    }

    pub(super) fn catch_up(&mut self, agent: &str) -> Result<(), String> {
        let Some(mut outside) = self.outside(agent) else {
            return Ok(());
        };
        let Some(mut record) = outside.record(true).map_err(|e| e.to_string())? else {
            return Ok(());
        };
        let mut stream = None;
        loop {
            let batch = outside
                .read(&record.path, stream)
                .map_err(|error| error.to_string())?;
            let archive = if batch.more.is_none() {
                record.archive.take()
            } else {
                None
            };
            self.went_on(agent, batch.said, batch.end, archive)?;
            if batch.more.is_none() {
                return Ok(());
            }
            outside.read_to = Some(batch.end);
            stream = batch.more;
        }
    }
}
