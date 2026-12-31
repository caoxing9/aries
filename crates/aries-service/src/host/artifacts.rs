use super::{Host, Shared, text};
use crate::{artifacts as scan, config, history, provider, timeline::Timeline};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const MAX_ARTIFACT_CACHE: usize = 256;

#[derive(Clone, Default, PartialEq, Eq)]
struct FileStamp {
    exists: bool,
    modified: Option<SystemTime>,
    size: u64,
}

impl FileStamp {
    fn read(path: &Path) -> Self {
        let Ok(m) = std::fs::metadata(path) else {
            return Self::default();
        };
        Self {
            exists: true,
            modified: m.modified().ok(),
            size: m.len(),
        }
    }
}

#[derive(Default, PartialEq, Eq)]
struct RevisionKey {
    cuts: u64,
    timeline_rev: Option<(u64, usize)>,
    timeline_stamp: FileStamp,
    transcript_stamp: Option<FileStamp>,
}

pub(super) struct CachedAgentArtifacts {
    rev: RevisionKey,
    cwd: String,
    since: Option<i64>,
    candidates: Vec<(String, &'static str)>,
}

pub(super) struct ArtifactCache {
    pub(super) entries: HashMap<String, CachedAgentArtifacts>,
}

impl ArtifactCache {
    pub(super) fn new() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }

    fn insert_bounded(&mut self, id: String, entry: CachedAgentArtifacts) {
        if self.entries.len() >= MAX_ARTIFACT_CACHE && !self.entries.contains_key(&id) {
            self.entries.clear();
        }
        self.entries.insert(id, entry);
    }
}

struct ArtifactJob {
    id: String,
    cwd: String,
    since: Option<i64>,
    rev: RevisionKey,
    from_cache: bool,
    candidates: Option<Vec<(String, &'static str)>>,
    pending: Option<std::io::Result<crate::timeline::Snapshot>>,
    timeline_path: PathBuf,
    transcript_path: Option<PathBuf>,
    family: Option<&'static str>,
    settings: Value,
    session: Option<String>,
}

fn timeline_candidates(timeline: &Timeline) -> std::io::Result<Vec<(String, &'static str)>> {
    let mut found = Vec::new();
    timeline.visit(|item| {
        found.extend(scan::candidates(std::iter::once(item)));
        Ok(())
    })?;
    Ok(found)
}

impl ArtifactJob {
    fn read_candidates(&mut self) -> std::io::Result<Vec<(String, &'static str)>> {
        if let Some(pending) = self.pending.take() {
            let mut found = Vec::new();
            for item in pending?.items() {
                found.extend(scan::candidates(std::iter::once(&item?)));
            }
            return Ok(found);
        }
        let timeline = Timeline::read_only(&self.timeline_path)?;
        if !timeline.is_empty() {
            return timeline_candidates(&timeline);
        }
        let (Some(family), Some(session)) = (self.family, self.session.as_deref()) else {
            return Ok(Vec::new());
        };
        if family == "codex" {
            let mut found = Vec::new();
            let path = self
                .transcript_path
                .clone()
                .or_else(|| history::record(family, &self.settings, session));
            if let Some(path) = path {
                history::stream_codex(&path, 0, |item| {
                    found.extend(scan::candidates(std::iter::once(&item)));
                    Ok(())
                })?;
            }
            return Ok(found);
        }
        let items = match self.transcript_path.as_deref() {
            Some(path) => history::since(family, path, 0)?.0,
            None => history::read(family, &self.settings, session),
        };
        Ok(scan::candidates(items.iter()))
    }

    fn resolve(mut self) -> (String, CachedAgentArtifacts, bool) {
        let candidates = match self.candidates.take() {
            Some(candidates) => Ok(candidates),
            None => self.read_candidates(),
        };
        let cacheable = !self.from_cache && candidates.is_ok();
        let entry = CachedAgentArtifacts {
            rev: self.rev,
            cwd: self.cwd,
            since: self.since,
            candidates: candidates.unwrap_or_default(),
        };
        (self.id, entry, cacheable)
    }
}

fn sort_agents(agents: &mut Vec<(String, Value)>, limit: usize) {
    agents.sort_by(|a, b| b.1["updatedAt"].as_str().cmp(&a.1["updatedAt"].as_str()));
    agents.truncate(limit);
}

fn run_artifact_jobs(jobs: Vec<ArtifactJob>) -> (Vec<Value>, Vec<(String, CachedAgentArtifacts)>) {
    let mut artifacts = Vec::new();
    let mut seen = HashSet::new();
    let mut updates = Vec::new();
    for job in jobs {
        let (id, entry, store) = job.resolve();
        for artifact in scan::existing(&entry.candidates, &entry.cwd, entry.since, &id) {
            if let Some(path) = artifact["path"].as_str()
                && seen.insert(path.to_owned())
            {
                artifacts.push(artifact);
            }
        }
        if store {
            updates.push((id, entry));
        }
    }
    artifacts.sort_by_key(|a| std::cmp::Reverse(a["modifiedAt"].as_i64().unwrap_or(0)));
    artifacts.truncate(300);
    (artifacts, updates)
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
    let jobs = {
        let host = shared.borrow();
        let (agents, limit) = if is_all {
            (host.open_agents(), 150)
        } else {
            let agent = agent_opt.as_deref().unwrap_or_default();
            (host.artifact_agents(agent, scope == "project")?, 60)
        };
        host.artifact_jobs(agents, limit)
    };
    let (artifacts, updates) = tokio::task::spawn_blocking(move || run_artifact_jobs(jobs))
        .await
        .map_err(|error| error.to_string())?;
    if !updates.is_empty() {
        shared.borrow_mut().apply_artifact_updates(updates);
    }
    if is_all {
        Ok(json!({"scope":"all","artifacts":artifacts}))
    } else {
        Ok(json!({"agentId":agent_opt.unwrap_or_default(),"scope":scope,"artifacts":artifacts}))
    }
}

pub fn artifact_read(host: &mut Host, cwd: &str, request: &Value) -> bool {
    let (Some(agent), Some(name)) = (request["artifactOf"].as_str(), request["path"].as_str())
    else {
        return false;
    };
    let dir = Path::new(cwd);
    request["type"] == "file_explorer_request"
        && request["mode"] == "file"
        && dir.is_absolute()
        && Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name)
        && host.is_artifact(agent, &dir.join(name))
}

impl Host {
    fn open_agents(&self) -> Vec<(String, Value)> {
        self.state
            .agents
            .iter()
            .filter(|(_, a)| a["archivedAt"].is_null())
            .map(|(id, a)| (id.clone(), a.clone()))
            .collect()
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
        if !project_scope || project.is_none() {
            return Ok(vec![(agent.to_owned(), record)]);
        }
        let workspaces: HashSet<&str> = self
            .state
            .workspaces
            .iter()
            .filter(|(_, ws)| ws["projectId"].as_str() == project.as_deref())
            .map(|(id, _)| id.as_str())
            .collect();
        Ok(self
            .state
            .agents
            .iter()
            .filter(|(_, a)| {
                a["archivedAt"].is_null()
                    && a["workspaceId"]
                        .as_str()
                        .is_some_and(|ws| workspaces.contains(ws))
            })
            .map(|(id, a)| (id.clone(), a.clone()))
            .collect())
    }

    fn artifact_revision(
        &self,
        id: &str,
        record: &Value,
        timeline_path: &Path,
        config_cache: &mut Option<Value>,
    ) -> (RevisionKey, Option<PathBuf>) {
        let mut rev = RevisionKey {
            cuts: record["cuts"].as_u64().unwrap_or(0),
            ..RevisionKey::default()
        };
        if let Some(timeline) = self.storage.timelines.get(id) {
            rev.timeline_rev = Some((timeline.seq(), timeline.rows_len()));
            return (rev, None);
        }
        rev.timeline_stamp = FileStamp::read(timeline_path);
        let mut transcript_path = None;
        if (!rev.timeline_stamp.exists || rev.timeline_stamp.size == 0)
            && let Some(session) = record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
            && let Some(prov) = record["provider"].as_str()
        {
            let cfg =
                config_cache.get_or_insert_with(|| config::read(&self.home).unwrap_or_default());
            let settings = &cfg["providers"][prov];
            if let Some(family) = provider::family(prov, settings)
                && let Some(p) = history::record(family, settings, session)
            {
                rev.transcript_stamp = Some(FileStamp::read(&p));
                transcript_path = Some(p);
            }
        }
        (rev, transcript_path)
    }

    fn prepare_artifact_job(
        &self,
        id: String,
        record: &Value,
        config_cache: &mut Option<Value>,
    ) -> Option<ArtifactJob> {
        if id.is_empty()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return None;
        }
        let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
        let since = record["createdAt"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .map(|at| at.timestamp_millis());
        let timeline_path = self.home.join("timelines").join(format!("{id}.jsonl"));
        let (rev, transcript_path) =
            self.artifact_revision(&id, record, &timeline_path, config_cache);
        let cached = self
            .artifacts
            .entries
            .get(&id)
            .filter(|c| c.rev == rev && c.cwd == cwd && c.since == since)
            .map(|c| c.candidates.clone());
        let from_cache = cached.is_some();
        let timeline = self.storage.timelines.get(&id);
        let candidates = cached.or_else(|| {
            timeline
                .filter(|tl| !tl.has_deferred_tools())
                .and_then(|tl| timeline_candidates(tl).ok())
        });
        let pending = timeline
            .filter(|tl| candidates.is_none() && tl.has_unsaved())
            .map(Timeline::snapshot);
        let (family, settings, session) = if candidates.is_none()
            && pending.is_none()
            && let Some(sess) = record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str)
            && let Some(prov) = record["provider"].as_str()
        {
            let cfg =
                config_cache.get_or_insert_with(|| config::read(&self.home).unwrap_or_default());
            let s = cfg["providers"][prov].clone();
            (provider::family(prov, &s), s, Some(sess.to_owned()))
        } else {
            (None, Value::Null, None)
        };
        Some(ArtifactJob {
            timeline_path,
            id,
            cwd,
            since,
            rev,
            from_cache,
            candidates,
            pending,
            transcript_path,
            family,
            settings,
            session,
        })
    }

    fn artifact_jobs(&self, mut agents: Vec<(String, Value)>, limit: usize) -> Vec<ArtifactJob> {
        sort_agents(&mut agents, limit);
        let mut config_cache: Option<Value> = None;
        agents
            .into_iter()
            .filter_map(|(id, record)| self.prepare_artifact_job(id, &record, &mut config_cache))
            .collect()
    }

    fn apply_artifact_updates(&mut self, updates: Vec<(String, CachedAgentArtifacts)>) {
        for (id, entry) in updates {
            if self.state.agents.contains_key(&id) {
                self.artifacts.insert_bounded(id, entry);
            }
        }
    }

    fn agent_has_artifact(
        &mut self,
        id: &str,
        record: &Value,
        real: &Path,
        config_cache: &mut Option<Value>,
    ) -> bool {
        let Some(job) = self.prepare_artifact_job(id.to_owned(), record, config_cache) else {
            return false;
        };
        let (id, entry, store) = job.resolve();
        let matched = !entry.candidates.is_empty()
            && scan::matches_candidate(&entry.candidates, &entry.cwd, entry.since, real);
        if store {
            self.artifacts.insert_bounded(id, entry);
        }
        matched
    }

    pub fn artifacts(&mut self, agent: &str, project_scope: bool) -> Result<Vec<Value>, String> {
        self.artifact_agents(agent, project_scope)
            .map(|agents| self.artifacts_of(agents, 60))
    }

    pub fn artifacts_all(&mut self) -> Vec<Value> {
        self.artifacts_of(self.open_agents(), 150)
    }

    fn artifacts_of(&mut self, agents: Vec<(String, Value)>, limit: usize) -> Vec<Value> {
        let (artifacts, updates) = run_artifact_jobs(self.artifact_jobs(agents, limit));
        self.apply_artifact_updates(updates);
        artifacts
    }

    pub fn is_artifact(&mut self, agent: &str, path: &Path) -> bool {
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
        sort_agents(&mut siblings, 60);
        siblings
            .into_iter()
            .filter(|(id, _)| id != agent)
            .any(|(id, rec)| self.agent_has_artifact(&id, &rec, &real, &mut config_cache))
    }
}
