mod apply;
mod handoff;
mod inspect;
mod maintain;
mod spawn;
mod spawn_prep;
mod sync;
mod targets;
mod wait;

use super::{followup, tree::is_notifying_worker};
use crate::host::{Shared, envelope};
use serde_json::Value;

pub(crate) use sync::handle_sync;

pub(crate) fn handles_async(kind: &str) -> bool {
    matches!(
        kind,
        "agent.handoff.prepare.request"
            | "agent.handoff.request"
            | "agent.orchestration.targets.request"
            | "agent.orchestration.route.request"
            | "agent.worker.mention.request"
            | "agent.worker.spawn.request"
            | "agent.worker.read.request"
            | "agent.worker.wait.request"
            | "agent.worker.diff.request"
            | "agent.worker.artifacts.request"
            | "agent.worker.send.request"
            | "agent.worker.apply.request"
            | "agent.worker.cleanup.request"
            | "agent.worker.reconcile.request"
            | "agent.worker.cleanup_settled.request"
    )
}

async fn wait_for_independent_scan(shared: &Shared, worker_id: &str) {
    let changes = shared.borrow().orch.worker_notify.clone();
    loop {
        let changed = changes.notified();
        {
            let host = shared.borrow();
            if !host.orch.settling_workers.contains(worker_id)
                || host
                    .state
                    .worker_queues
                    .get(worker_id)
                    .is_some_and(|q| !q.is_empty())
                || host
                    .state
                    .agents
                    .get(worker_id)
                    .is_none_or(is_notifying_worker)
            {
                return;
            }
        }
        changed.await;
    }
}

pub(crate) async fn handle_async(
    shared: &Shared,
    request: &Value,
) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    if matches!(
        kind,
        "agent.worker.send.request" | "agent.worker.apply.request" | "agent.worker.cleanup.request"
    ) && let Some(worker_id) = request["workerId"].as_str()
    {
        wait_for_independent_scan(shared, worker_id).await;
    }
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    let result = match kind {
        "agent.handoff.prepare.request" => handoff::handle_prepare(shared, request).await,
        "agent.handoff.request" => handoff::handle_handoff(shared, request).await,
        "agent.orchestration.targets.request" => targets::handle_targets(shared, request).await,
        "agent.orchestration.route.request" => targets::handle_route(shared, request).await,
        "agent.worker.spawn.request" | "agent.worker.mention.request" => {
            spawn::handle_spawn(shared, kind, request).await
        }
        "agent.worker.send.request" => followup::send(shared, request).await,
        "agent.worker.wait.request" => wait::handle_wait(shared, request).await,
        "agent.worker.read.request" => inspect::handle_read(shared, request).await,
        "agent.worker.diff.request" => inspect::handle_diff(shared, request).await,
        "agent.worker.artifacts.request" => inspect::handle_artifacts(shared, request).await,
        "agent.worker.apply.request" => apply::handle_apply(shared, request).await,
        "agent.worker.cleanup.request" => maintain::handle_cleanup(shared, request).await,
        "agent.worker.reconcile.request" => maintain::handle_reconcile(shared, request).await,
        "agent.worker.cleanup_settled.request" => {
            maintain::handle_cleanup_settled(shared, request).await
        }
        _ => return None,
    };
    Some(result.map(reply))
}
