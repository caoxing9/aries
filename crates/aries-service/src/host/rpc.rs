mod agent_data;
mod agents;
mod config;
mod delete;
mod pictures;
mod projects;
mod workspaces;

use super::{
    Shared, envelope, import_sessions, provider_ops, text,
    turns::{AgentSetup, agent_setup},
};
use crate::{git, habits, orchestration, provider::Outcome, worktree_gc};
use serde_json::Value;
use workspaces::restore_recovery;

pub(super) enum Reply {
    Payload(Value),
    Envelope(Value),
}

#[derive(Default)]
pub(super) struct PostEffects {
    pub(super) force_canceled: Vec<String>,
    pub(super) flush_parents: Vec<String>,
    pub(super) archived_workspaces_cleanup: Vec<String>,
    pub(super) archived_workers_cleanup: Vec<String>,
    pub(super) trigger_worktree_sweep: bool,
    pub(super) trigger_habit_analyze: bool,
    pub(super) refresh_push_gateway: bool,
}

impl PostEffects {
    fn apply(self, shared: &Shared) {
        for id in self.force_canceled {
            orchestration::on_finished(shared, &id, &Outcome::Canceled, None);
        }
        for parent_id in self.flush_parents {
            orchestration::maybe_flush_inbox(shared, &parent_id);
            shared.borrow_mut().update_agent(&parent_id);
        }
        for ws_id in self.archived_workspaces_cleanup {
            worktree_gc::maybe_cleanup_archived_workspace(shared, ws_id);
        }
        if !self.archived_workers_cleanup.is_empty() {
            worktree_gc::spawn_cleanup_workers(shared, self.archived_workers_cleanup, true);
        }
        if self.trigger_worktree_sweep {
            worktree_gc::spawn_periodic_sweep(shared);
        }
        if self.trigger_habit_analyze {
            habits::spawn_analyze(shared, false);
        }
        if self.refresh_push_gateway {
            crate::push::refresh_gateway(shared);
        }
    }
}

pub(crate) fn handles_async(kind: &str) -> bool {
    matches!(
        kind,
        "provider_diagnostic_request"
            | "provider.install.request"
            | "provider.installs.request"
            | "provider.install.cancel.request"
            | "provider.models.freshen.request"
            | "refresh_providers_snapshot_request"
            | "fetch_recent_provider_sessions_request"
            | "workspace.recovery.restore.request"
            | "import.projects.request"
            | "import_agent_request"
            | "refresh_agent_request"
            | "fetch_agent_timeline_request"
            | "agent.tool_call.get.request"
            | "agent.fork_context.request"
            | "provider.login.start.request"
            | "provider.login.wait.request"
            | "provider.login.cancel.request"
            | "provider.login.callback.request"
            | "provider.logout.request"
            | "delete_agents_request"
            | "worktrees.storage.request"
            | "worktrees.cleanup.request"
            | "agent.pictures.request"
            | "pictures.storage.request"
            | "pictures.clear.request"
            | "agent.pictures.find_legacy.request"
    )
}

pub async fn create(shared: &Shared, request: &Value) -> Result<Value, String> {
    if request["type"] == "send_agent_message_request" {
        let mut payload = super::send_message(shared, request).await?;
        payload["requestId"] = request["requestId"].clone();
        return Ok(envelope("send_agent_message_response", payload));
    }
    let source = &request["source"];
    if request["type"] != "workspace.create.request" || source["kind"] != "worktree" {
        return dispatch(shared, request);
    }
    let key = request["idempotencyKey"].as_str();
    let (home, project, setup) = {
        let mut host = shared.borrow_mut();
        if key.is_some_and(|key| host.state.creations.contains_key(key)) {
            drop(host);
            return dispatch(shared, request);
        }
        if key.is_some_and(|key| host.checkouts.creating.contains(key)) {
            return Err("This workspace is being created".into());
        }
        let setup = agent_setup(&host.home, request.get("agent").unwrap_or(request))?;
        let project = host.state.project(text(source, "cwd")?)?;
        if let Some(key) = key {
            host.checkouts.creating.insert(key.to_owned());
        }
        (host.home.clone(), project, setup)
    };
    let made = git::worktree(&home, &project, source).await;
    if let Some(key) = key {
        shared.borrow_mut().checkouts.creating.remove(key);
    }
    answer(shared, request, Some((made?, setup)))
}

pub async fn slow(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    if let Some(res) = provider_ops::handle_async(shared, kind, request, &reply).await {
        return Some(res);
    }
    if let Some(res) = import_sessions::handle_async(shared, kind, request, &reply).await {
        return Some(res);
    }
    Some(match kind {
        "agent.tool_call.get.request" | "agent.fork_context.request" => {
            agent_data::read_history(shared, request).await.map(reply)
        }
        "workspace.recovery.restore.request" => restore_recovery(shared, request, reply).await,
        "delete_agents_request" => delete::handle(shared, request, reply).await,
        "worktrees.storage.request" => worktree_gc::storage_report(shared).await.map(reply),
        "worktrees.cleanup.request" => worktree_gc::cleanup_all_eligible(shared).await.map(reply),
        "agent.pictures.request"
        | "pictures.storage.request"
        | "pictures.clear.request"
        | "agent.pictures.find_legacy.request" => pictures::handle_async(shared, kind, request)
            .await
            .map(reply),
        _ => return None,
    })
}

pub fn dispatch(shared: &Shared, request: &Value) -> Result<Value, String> {
    if let Some(res) = orchestration::handle_sync(shared, request) {
        return res;
    }
    answer(shared, request, None)
}

pub(super) fn answer(
    shared: &Shared,
    req: &Value,
    checkout: Option<(Value, AgentSetup)>,
) -> Result<Value, String> {
    let mut host = shared.borrow_mut();
    let kind = text(req, "type")?;
    let mut effects = PostEffects::default();
    let reply = config::handle(shared, &mut host, kind, req, &mut effects)
        .or_else(|| agent_data::handle(shared, &mut host, kind, req))
        .or_else(|| agents::handle(shared, &mut host, kind, req, &mut effects))
        .or_else(|| workspaces::handle(shared, &mut host, kind, req, checkout, &mut effects))
        .or_else(|| projects::handle(&mut host, kind, req, &mut effects))
        .ok_or_else(|| format!("Unsupported service request: {kind}"))??;
    drop(host);
    effects.apply(shared);
    match reply {
        Reply::Envelope(frame) => Ok(frame),
        Reply::Payload(mut payload) => {
            payload["requestId"] = req["requestId"].clone();
            Ok(envelope(&kind.replace("request", "response"), payload))
        }
    }
}
