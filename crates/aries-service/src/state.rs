use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::Path,
};

pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Builds a fresh workspace record carrying only the project's identity and
/// display fields, never project lifecycle metadata such as `archivedAt`.
pub fn workspace_record(
    project: &Value,
    workspace_id: &str,
    directory: &str,
    name: &str,
    kind: &str,
) -> Value {
    json!({
        "id": workspace_id,
        "projectId": project["projectId"],
        "projectRootPath": project["projectRootPath"],
        "projectDisplayName": project["projectDisplayName"],
        "projectKind": project["projectKind"],
        "workspaceDirectory": directory,
        "name": name,
        "workspaceKind": kind,
    })
}

fn parse_time(value: &Value) -> Option<chrono::DateTime<chrono::Utc>> {
    value
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&chrono::Utc))
}

fn latest_agent_time(agent: &Value) -> Option<chrono::DateTime<chrono::Utc>> {
    ["createdAt", "updatedAt", "lastUserMessageAt"]
        .iter()
        .filter_map(|field| parse_time(&agent[*field]))
        .max()
}

pub fn write(home: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    use io::Write;
    let mut file = tempfile::NamedTempFile::new_in(home)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(home.join(name))?;
    Ok(())
}

pub fn write_atomic_nosync(home: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    use io::Write;
    let mut file = tempfile::NamedTempFile::new_in(home)?;
    file.write_all(bytes)?;
    file.persist(home.join(name))?;
    Ok(())
}

pub fn sync_file(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    let file = fs::OpenOptions::new().write(true).open(path)?;
    #[cfg(not(windows))]
    let file = fs::File::open(path)?;
    file.sync_all()
}

#[derive(Default, Serialize, Deserialize)]
pub struct State {
    pub projects: BTreeMap<String, Value>,
    pub workspaces: BTreeMap<String, Value>,
    pub agents: BTreeMap<String, Value>,
    /// Conversations from when they were kept here, one row an item:
    /// read once, to give each its own log (`timeline`), and not
    /// written again.
    #[serde(default, skip_serializing)]
    pub history: BTreeMap<String, Vec<Value>>,
    #[serde(default)]
    pub creations: BTreeMap<String, String>,
    #[serde(default)]
    pub schedules: BTreeMap<String, Value>,
    #[serde(default)]
    pub runs: BTreeMap<String, Vec<Value>>,
    /// The events each automation has had, by their ids: one is acted
    /// on once.
    #[serde(default)]
    pub seen: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub labels: BTreeMap<String, Value>,
    /// The agents each agent has started, as its provider told of them.
    #[serde(default)]
    pub subagents: BTreeMap<String, Vec<Value>>,
    /// Coalesced worker completion deliveries waiting for their parent agent.
    #[serde(default)]
    pub inbox: BTreeMap<String, Vec<Value>>,
    #[serde(default)]
    pub operations: BTreeMap<String, Value>,
    #[serde(default)]
    pub worker_queues: BTreeMap<String, Vec<Value>>,
    /// Lazily created collaboration board metadata keyed by root agent id.
    #[serde(default)]
    pub boards: BTreeMap<String, Value>,
    /// The sidebar's groups the user made (a customer, a matter), in
    /// their order: `{id, name}`. A conversation is in one by its
    /// `aries.group` label.
    #[serde(default)]
    pub sidebar_groups: Vec<Value>,
}

impl State {
    pub fn load(home: &Path) -> io::Result<Self> {
        match fs::read(home.join("state.json")) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error),
        }
    }

    pub fn save(&self, home: &Path) -> io::Result<()> {
        write(home, "state.json", &serde_json::to_vec(self)?)
    }

    /// Ensures an active (unarchived) project exists for `directory`.
    /// Re-adding a previously removed directory reactivates its record rather
    /// than returning it with `archivedAt` still set.
    pub fn project(&mut self, directory: &str) -> Result<Value, String> {
        let path = fs::canonicalize(directory).map_err(|error| error.to_string())?;
        if !path.is_dir() {
            return Err("A project must be a directory".into());
        }
        let cwd = path.to_str().ok_or("Invalid directory name")?;
        let existing_id = self
            .projects
            .iter()
            .find(|(_, project)| {
                project["projectRootPath"] == cwd && project["archivedAt"].is_null()
            })
            .or_else(|| {
                self.projects
                    .iter()
                    .find(|(_, project)| project["projectRootPath"] == cwd)
            })
            .map(|(id, _)| id.clone());
        if let Some(project_id) = existing_id {
            let project = self.projects.get_mut(&project_id).unwrap();
            if !project["archivedAt"].is_null() {
                project["archivedAt"] = Value::Null;
            }
            return Ok(project.clone());
        }
        let project_id = id();
        let project = json!({
            "projectId": project_id, "projectRootPath": cwd,
            "projectDisplayName": path.file_name().and_then(|part| part.to_str()).unwrap_or(cwd),
            "projectKind": if path.join(".git").exists() { "git" } else { "directory" }
        });
        self.projects.insert(project_id, project.clone());
        Ok(project)
    }

    pub fn workspace(&mut self, project: &Value) -> Value {
        if let Some(workspace) = self.workspaces.values().find(|entry| {
            entry["projectId"] == project["projectId"]
                && entry["workspaceDirectory"] == project["projectRootPath"]
                && entry["archivedAt"].is_null()
        }) {
            return workspace.clone();
        }
        let workspace_id = id();
        let directory = project["projectRootPath"].as_str().unwrap_or_default();
        let name = project["projectDisplayName"].as_str().unwrap_or_default();
        let workspace = workspace_record(project, &workspace_id, directory, name, "directory");
        self.workspaces.insert(workspace_id, workspace.clone());
        workspace
    }

    /// Enforces the archive hierarchy invariant (`active agent => active
    /// workspace => active project`) on loaded state, self-healing records left
    /// inconsistent by earlier versions:
    /// - An active agent with activity newer than its archived workspace or
    ///   project (created after re-adding a removed project) reactivates its
    ///   workspace and project.
    /// - An active agent whose activity predates its archived workspace or
    ///   project (left behind when removing a project did not cascade to
    ///   agents) is archived to match.
    /// - Any remaining active workspace under an archived project is reconciled
    ///   by the same rule.
    pub fn reconcile(&mut self) {
        let mut unarchive_workspaces = HashSet::new();
        let mut unarchive_projects = HashSet::new();
        let mut archive_agents: Vec<(String, Value)> = Vec::new();

        for (agent_id, agent) in &self.agents {
            if !agent["archivedAt"].is_null() {
                continue;
            }
            let Some(workspace_id) = agent["workspaceId"].as_str() else {
                continue;
            };
            let Some(workspace) = self.workspaces.get(workspace_id) else {
                continue;
            };
            let project_id = workspace["projectId"].as_str();
            let project = project_id.and_then(|id| self.projects.get(id));

            let ws_archived = !workspace["archivedAt"].is_null();
            let proj_archived = project.is_some_and(|p| !p["archivedAt"].is_null());
            if !ws_archived && !proj_archived {
                continue;
            }

            let ws_time = ws_archived
                .then(|| parse_time(&workspace["archivedAt"]))
                .flatten();
            let proj_time = proj_archived
                .then(|| project.and_then(|p| parse_time(&p["archivedAt"])))
                .flatten();
            let archive_time = match (ws_time, proj_time) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) | (None, Some(a)) => Some(a),
                (None, None) => None,
            };
            let agent_time = latest_agent_time(agent);

            if let (Some(a_time), Some(arch_time)) = (agent_time, archive_time)
                && a_time <= arch_time
            {
                let stamp = if ws_archived {
                    workspace["archivedAt"].clone()
                } else {
                    project.unwrap()["archivedAt"].clone()
                };
                archive_agents.push((agent_id.clone(), stamp));
            } else {
                if ws_archived {
                    unarchive_workspaces.insert(workspace_id.to_owned());
                }
                if proj_archived && let Some(pid) = project_id {
                    unarchive_projects.insert(pid.to_owned());
                }
            }
        }

        for (agent_id, stamp) in archive_agents {
            if let Some(agent) = self.agents.get_mut(&agent_id) {
                agent["archivedAt"] = stamp;
                agent["status"] = json!("idle");
                agent["pendingPermissions"] = json!([]);
            }
        }
        for workspace_id in unarchive_workspaces {
            if let Some(workspace) = self.workspaces.get_mut(&workspace_id) {
                workspace["archivedAt"] = Value::Null;
            }
        }
        for project_id in unarchive_projects {
            if let Some(project) = self.projects.get_mut(&project_id) {
                project["archivedAt"] = Value::Null;
            }
        }

        // Second pass: ensure no active workspace remains under an archived project.
        let mut reactivate_projects = HashSet::new();
        let mut archive_workspaces: Vec<(String, Value)> = Vec::new();
        for (workspace_id, workspace) in &self.workspaces {
            if !workspace["archivedAt"].is_null() {
                continue;
            }
            let Some(project_id) = workspace["projectId"].as_str() else {
                continue;
            };
            let Some(project) = self.projects.get(project_id) else {
                continue;
            };
            if project["archivedAt"].is_null() {
                continue;
            }
            let ws_time = parse_time(&workspace["activityAt"]);
            let proj_time = parse_time(&project["archivedAt"]);
            if let (Some(w_time), Some(p_time)) = (ws_time, proj_time)
                && w_time > p_time
            {
                reactivate_projects.insert(project_id.to_owned());
            } else {
                archive_workspaces.push((workspace_id.clone(), project["archivedAt"].clone()));
            }
        }
        for project_id in reactivate_projects {
            if let Some(project) = self.projects.get_mut(&project_id) {
                project["archivedAt"] = Value::Null;
            }
        }
        for (workspace_id, stamp) in archive_workspaces {
            if let Some(workspace) = self.workspaces.get_mut(&workspace_id) {
                let still_archived = workspace["projectId"]
                    .as_str()
                    .and_then(|id| self.projects.get(id))
                    .is_some_and(|p| !p["archivedAt"].is_null());
                if still_archived {
                    workspace["archivedAt"] = stamp;
                }
            }
        }

        // Third pass: migrate legacy `collaborationStopped: true` persisted by
        // earlier versions during timed-out worker or automation teardown to the
        // internal `subtreeStopped` barrier, so historical workers / terminated
        // automation runs no longer surface as user-paused collaborations.
        for (agent_id, agent) in &mut self.agents {
            if agent["collaborationStopped"] != true {
                continue;
            }
            if self.inbox.get(agent_id).is_some_and(|q| !q.is_empty()) {
                continue;
            }
            let is_supervised_worker = agent.pointer("/lineage/visibility").and_then(Value::as_str)
                == Some("supervised")
                && agent["parentAgentId"]
                    .as_str()
                    .is_some_and(|p| !p.is_empty())
                && agent.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff");
            let is_scheduled_root = agent
                .pointer("/labels/aries.schedule-id")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
            if is_supervised_worker || is_scheduled_root {
                agent["collaborationStopped"] = json!(false);
                agent["subtreeStopped"] = json!(true);
            }
        }
    }
}

#[cfg(test)]
mod tests;
