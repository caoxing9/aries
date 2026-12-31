mod apply;
mod handoff;
mod inspect;
mod maintain;
mod spawn;
mod spawn_prep;
mod sync;
mod targets;
mod wait;

use super::followup;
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

pub(crate) async fn handle_async(
    shared: &Shared,
    request: &Value,
) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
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
