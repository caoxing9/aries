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
    let workspace = workspace_record(&project, "w1", "/tmp/worktrees/w1", "aries/w1", "worktree");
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
