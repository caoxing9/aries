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
mod tests {
    use super::{State, workspace_record};
    use serde_json::{Value, json};

    #[test]
    fn workspace_record_only_projects_identity_fields() {
        let project = json!({
            "projectId": "p1",
            "projectRootPath": "/tmp/demo",
            "projectDisplayName": "Demo Alias",
            "projectKind": "git",
            "archivedAt": "2026-11-29T13:24:39.167767+00:00",
            "customProjectField": "should-not-leak"
        });
        let workspace =
            workspace_record(&project, "w1", "/tmp/worktrees/w1", "aries/w1", "worktree");
        assert_eq!(workspace["id"], "w1");
        assert_eq!(workspace["projectId"], "p1");
        assert_eq!(workspace["projectRootPath"], "/tmp/demo");
        assert_eq!(workspace["projectDisplayName"], "Demo Alias");
        assert_eq!(workspace["projectKind"], "git");
        assert_eq!(workspace["workspaceDirectory"], "/tmp/worktrees/w1");
        assert_eq!(workspace["name"], "aries/w1");
        assert_eq!(workspace["workspaceKind"], "worktree");
        assert!(workspace.get("archivedAt").is_none());
        assert!(workspace.get("customProjectField").is_none());
    }

    #[test]
    fn re_adding_archived_project_reactivates_it_and_reuses_new_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::default();
        let project = state.project(dir.path().to_str().unwrap()).unwrap();
        let pid = project["projectId"].as_str().unwrap().to_owned();
        let first_ws = state.workspace(&project);
        let first_ws_id = first_ws["id"].as_str().unwrap().to_owned();

        // Simulate removing the project.
        let archived_at = "2026-11-29T13:24:39.167767+00:00";
        state.projects.get_mut(&pid).unwrap()["archivedAt"] = json!(archived_at);
        state.workspaces.get_mut(&first_ws_id).unwrap()["archivedAt"] = json!(archived_at);

        // Re-adding the same folder reactivates the project and creates one clean workspace.
        let reactivated = state.project(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(reactivated["projectId"], pid);
        assert!(reactivated["archivedAt"].is_null());
        assert!(state.projects[&pid]["archivedAt"].is_null());

        let second_ws = state.workspace(&reactivated);
        assert_ne!(second_ws["id"], first_ws_id);
        assert!(second_ws["archivedAt"].is_null());

        // Calling workspace() again reuses the active workspace instead of duplicating it.
        let third_ws = state.workspace(&reactivated);
        assert_eq!(third_ws["id"], second_ws["id"]);
    }

    #[test]
    fn reconcile_heals_re_added_conversations_and_archives_stale_orphans() {
        let mut state = State::default();
        let archived = "2026-11-29T13:24:39.167767+00:00";

        // Project 1: removed on Nov 29, then re-added under old bug with a new chat on Dec 3,
        // an already-archived Nov 27 chat, and a stale unarchived Nov 28 orphan.
        state.projects.insert(
            "p_readded".into(),
            json!({
                "projectId": "p_readded",
                "projectRootPath": "/tmp/readded",
                "projectDisplayName": "readded",
                "projectKind": "git",
                "archivedAt": archived,
            }),
        );
        state.workspaces.insert(
            "w_new".into(),
            json!({
                "id": "w_new",
                "projectId": "p_readded",
                "projectRootPath": "/tmp/readded",
                "workspaceDirectory": "/tmp/wt/new",
                "name": "aries/new",
                "workspaceKind": "worktree",
                "archivedAt": archived,
            }),
        );
        state.workspaces.insert(
            "w_old".into(),
            json!({
                "id": "w_old",
                "projectId": "p_readded",
                "projectRootPath": "/tmp/readded",
                "workspaceDirectory": "/tmp/wt/old",
                "name": "aries/old",
                "workspaceKind": "worktree",
                "archivedAt": archived,
            }),
        );
        state.workspaces.insert(
            "w_stale".into(),
            json!({
                "id": "w_stale",
                "projectId": "p_readded",
                "projectRootPath": "/tmp/readded",
                "workspaceDirectory": "/tmp/wt/stale",
                "name": "aries/stale",
                "workspaceKind": "worktree",
                "archivedAt": archived,
            }),
        );
        state.agents.insert(
            "a_new".into(),
            json!({
                "id": "a_new",
                "workspaceId": "w_new",
                "status": "running",
                "createdAt": "2026-12-03T15:31:03.839777+00:00",
                "updatedAt": "2026-12-03T15:31:03.874567+00:00",
            }),
        );
        state.agents.insert(
            "a_old".into(),
            json!({
                "id": "a_old",
                "workspaceId": "w_old",
                "status": "idle",
                "archivedAt": archived,
                "createdAt": "2026-11-27T12:00:00Z",
                "updatedAt": "2026-11-27T12:00:00Z",
            }),
        );
        state.agents.insert(
            "a_stale".into(),
            json!({
                "id": "a_stale",
                "workspaceId": "w_stale",
                "status": "running",
                "pendingPermissions": [{"id": "perm-1"}],
                "createdAt": "2026-11-28T00:00:00Z",
                "updatedAt": "2026-11-28T01:00:00Z",
            }),
        );

        // Project 2: removed on Dec 1, with a stale unarchived orphan and an unarchived empty workspace.
        let removed_at = "2026-12-01T00:00:00Z";
        state.projects.insert(
            "p_removed".into(),
            json!({
                "projectId": "p_removed",
                "projectRootPath": "/tmp/removed",
                "projectDisplayName": "removed",
                "projectKind": "directory",
                "archivedAt": removed_at,
            }),
        );
        state.workspaces.insert(
            "w_removed".into(),
            json!({
                "id": "w_removed",
                "projectId": "p_removed",
                "projectRootPath": "/tmp/removed",
                "workspaceDirectory": "/tmp/removed",
                "name": "removed",
                "workspaceKind": "directory",
                "archivedAt": removed_at,
            }),
        );
        state.workspaces.insert(
            "w_dangling".into(),
            json!({
                "id": "w_dangling",
                "projectId": "p_removed",
                "projectRootPath": "/tmp/removed",
                "workspaceDirectory": "/tmp/removed",
                "name": "removed",
                "workspaceKind": "directory",
            }),
        );
        state.agents.insert(
            "a_removed_orphan".into(),
            json!({
                "id": "a_removed_orphan",
                "workspaceId": "w_removed",
                "status": "idle",
                "createdAt": "2026-11-30T00:00:00Z",
                "updatedAt": "2026-11-30T00:00:00Z",
            }),
        );

        state.reconcile();

        // Project 1 and its Dec 3 workspace are reactivated; older archived workspaces stay archived.
        assert!(state.projects["p_readded"]["archivedAt"].is_null());
        assert!(state.workspaces["w_new"]["archivedAt"].is_null());
        assert!(state.agents["a_new"]["archivedAt"].is_null());
        assert_eq!(state.workspaces["w_old"]["archivedAt"], archived);
        assert_eq!(state.agents["a_old"]["archivedAt"], archived);
        assert_eq!(state.workspaces["w_stale"]["archivedAt"], archived);
        assert_eq!(state.agents["a_stale"]["archivedAt"], archived);
        assert_eq!(state.agents["a_stale"]["status"], "idle");
        assert_eq!(state.agents["a_stale"]["pendingPermissions"], json!([]));

        // Project 2 stays removed; its stale orphan agent and dangling workspace are archived.
        assert_eq!(state.projects["p_removed"]["archivedAt"], removed_at);
        assert_eq!(state.workspaces["w_removed"]["archivedAt"], removed_at);
        assert_eq!(state.workspaces["w_dangling"]["archivedAt"], removed_at);
        assert_eq!(state.agents["a_removed_orphan"]["archivedAt"], removed_at);

        // Idempotent when run again.
        let snapshot: Value = serde_json::to_value(&state).unwrap();
        state.reconcile();
        assert_eq!(serde_json::to_value(&state).unwrap(), snapshot);
    }

    #[test]
    fn reconcile_migrates_legacy_collaboration_stopped_on_supervised_workers_only() {
        let mut state = State::default();
        // Legacy timed-out supervised worker (empty inbox): must migrate to subtreeStopped.
        state.agents.insert(
            "w_timed_out".into(),
            json!({
                "id": "w_timed_out",
                "parentAgentId": "root_1",
                "status": "error",
                "collaborationStopped": true,
                "requiresAttention": false,
                "lineage": {
                    "parentAgentId": "root_1",
                    "rootAgentId": "root_1",
                    "role": "worker",
                    "visibility": "supervised",
                    "outcome": "failed"
                }
            }),
        );
        // Legacy terminated automation root (empty inbox): must migrate to subtreeStopped.
        state.agents.insert(
            "auto_root".into(),
            json!({
                "id": "auto_root",
                "status": "error",
                "collaborationStopped": true,
                "labels": { "aries.schedule-id": "sched-1" }
            }),
        );
        // Genuine user-paused root conversation: must keep collaborationStopped = true.
        state.agents.insert(
            "root_paused".into(),
            json!({
                "id": "root_paused",
                "status": "idle",
                "collaborationStopped": true
            }),
        );
        // Promoted standalone conversation (retains parentAgentId): must keep collaborationStopped = true.
        state.agents.insert(
            "promoted_chat".into(),
            json!({
                "id": "promoted_chat",
                "parentAgentId": "root_1",
                "status": "idle",
                "collaborationStopped": true,
                "lineage": {
                    "parentAgentId": "root_1",
                    "role": "worker",
                    "visibility": "promoted"
                }
            }),
        );
        // Handoff conversation (retains parentAgentId): must keep collaborationStopped = true.
        state.agents.insert(
            "handoff_chat".into(),
            json!({
                "id": "handoff_chat",
                "parentAgentId": "root_1",
                "status": "idle",
                "collaborationStopped": true,
                "lineage": {
                    "parentAgentId": "root_1",
                    "role": "handoff",
                    "visibility": "supervised"
                }
            }),
        );
        // Supervised worker with non-empty queued inbox: must NOT be silently migrated.
        state.agents.insert(
            "w_with_inbox".into(),
            json!({
                "id": "w_with_inbox",
                "parentAgentId": "root_1",
                "status": "idle",
                "collaborationStopped": true,
                "lineage": {
                    "parentAgentId": "root_1",
                    "role": "worker",
                    "visibility": "supervised"
                }
            }),
        );
        state
            .inbox
            .insert("w_with_inbox".into(), vec![json!({"id": "d1"})]);

        state.reconcile();

        assert_eq!(state.agents["w_timed_out"]["collaborationStopped"], false);
        assert_eq!(state.agents["w_timed_out"]["subtreeStopped"], true);
        assert_eq!(state.agents["auto_root"]["collaborationStopped"], false);
        assert_eq!(state.agents["auto_root"]["subtreeStopped"], true);
        assert_eq!(state.agents["root_paused"]["collaborationStopped"], true);
        assert!(state.agents["root_paused"].get("subtreeStopped").is_none());
        assert_eq!(state.agents["promoted_chat"]["collaborationStopped"], true);
        assert!(
            state.agents["promoted_chat"]
                .get("subtreeStopped")
                .is_none()
        );
        assert_eq!(state.agents["handoff_chat"]["collaborationStopped"], true);
        assert!(state.agents["handoff_chat"].get("subtreeStopped").is_none());
        assert_eq!(state.agents["w_with_inbox"]["collaborationStopped"], true);

        // Idempotent when run again.
        let snapshot: Value = serde_json::to_value(&state).unwrap();
        state.reconcile();
        assert_eq!(serde_json::to_value(&state).unwrap(), snapshot);
    }

    #[test]
    fn sync_file_flushes_existing_file_without_truncating() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        std::fs::write(&path, b"{\"ok\":true}").unwrap();
        super::sync_file(&path).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"ok\":true}");
        assert_eq!(
            super::sync_file(&dir.path().join("missing.json"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::NotFound
        );
    }
}
