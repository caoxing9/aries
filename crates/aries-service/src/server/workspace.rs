use super::{
    dispatch::{RequestOutcome, SessionContext, response_envelope, rpc_error},
    guards::Done,
};
use crate::{
    files, git,
    host::{self, envelope},
    transfer, worktree_gc,
};
use serde_json::{Value, json};
use std::path::Path;
use tokio_tungstenite::tungstenite::Message;

fn has_workspace(ctx: &SessionContext, cwd: &str) -> bool {
    ctx.shared
        .borrow()
        .state
        .workspaces
        .values()
        .any(|w| w["workspaceDirectory"] == cwd)
}

pub(super) fn handle_upload(ctx: &mut SessionContext, request: &Value) -> RequestOutcome {
    match transfer::Upload::begin(&ctx.home(), request, &mut ctx.uploads) {
        Ok(()) => RequestOutcome::Handled,
        Err(e) => RequestOutcome::Reply(rpc_error(&request["requestId"], e.to_string())),
    }
}

pub(super) fn handle_binary_download(ctx: &SessionContext, request: &Value) -> RequestOutcome {
    let cwd = request["cwd"].as_str().unwrap_or_default().to_owned();
    if has_workspace(ctx, &cwd) || host::artifact_read(&mut ctx.shared.borrow_mut(), &cwd, request)
    {
        let (dl_tx, sem, req, done) = (
            ctx.dl_tx.clone(),
            ctx.download_sem.clone(),
            request.clone(),
            ctx.done.clone(),
        );
        tokio::task::spawn_local(async move {
            if let Err(e) = transfer::download(dl_tx, sem, cwd, req.clone()).await {
                let _ = done.send(Done::Reply(rpc_error(&req["requestId"], e)));
            }
        });
        return RequestOutcome::Handled;
    }
    RequestOutcome::Reply(rpc_error(
        &request["requestId"],
        "Unknown workspace directory",
    ))
}

pub(super) fn handle_files(ctx: &SessionContext, kind: &str, request: &Value) -> RequestOutcome {
    let req_id = &request["requestId"];
    let cwd = request["cwd"].as_str().unwrap_or_default().to_owned();
    if cwd.is_empty() {
        return RequestOutcome::Reply(rpc_error(req_id, "Missing cwd"));
    }
    let known = has_workspace(ctx, &cwd)
        || ctx
            .shared
            .borrow()
            .state
            .projects
            .values()
            .any(|p| p["projectRootPath"] == cwd.as_str());
    let allowed = known || host::artifact_read(&mut ctx.shared.borrow_mut(), &cwd, request);
    let list_dirs_only = !allowed
        && kind == "file_explorer_request"
        && request["mode"] == "list"
        && request["path"].as_str().is_none_or(|p| p == ".")
        && Path::new(&cwd).is_absolute();
    if !allowed && !list_dirs_only {
        return RequestOutcome::Reply(rpc_error(req_id, "Unknown workspace directory"));
    }
    let (kind_owned, req) = (kind.to_owned(), request.clone());
    ctx.spawn_reply(req_id, async move {
        let (cwd_clone, req_clone) = (cwd.clone(), req.clone());
        let executed =
            tokio::task::spawn_blocking(move || files::execute(Path::new(&cwd_clone), &req_clone))
                .await
                .map_err(|e| e.to_string())
                .and_then(|res| res.map_err(|e| e.to_string()));
        let response_kind = kind_owned.replace("request", "response");
        if list_dirs_only {
            let mut listed = executed?;
            if let Some(entries) = listed
                .pointer_mut("/directory/entries")
                .and_then(Value::as_array_mut)
            {
                entries.retain(|entry| entry["kind"] == "directory");
            }
            return Ok(response_envelope(&response_kind, &req["requestId"], listed));
        }
        let payload = executed.unwrap_or_else(|e| {
            json!({
                "cwd": cwd,
                "path": req["path"],
                "mode": req["mode"],
                "error": e,
                "result": {"status": "error", "error": e}
            })
        });
        Ok(response_envelope(
            &response_kind,
            &req["requestId"],
            payload,
        ))
    })
}

pub(super) async fn subscribe_terminal(
    ctx: &mut SessionContext,
    request: &Value,
) -> RequestOutcome {
    let id = request["terminalId"].as_str().unwrap_or_default();
    ctx.slots.remove(id);
    let replay = ctx.shared.borrow().terminals.replay(id);
    let next_slot = (0..=255).find(|slot| !ctx.slots.values().any(|(used, _)| used == slot));
    if let (Ok((end, bytes)), Some(slot)) = (replay, next_slot) {
        if ctx.terminal_output.is_none() {
            ctx.terminal_output = Some(ctx.shared.borrow().terminals.output.subscribe());
        }
        ctx.slots.insert(id.to_owned(), (slot, end));
        let msg = envelope(
            "subscribe_terminal_response",
            json!({"requestId": request["requestId"], "terminalId": id, "slot": slot}),
        );
        if ctx
            .out_tx
            .send(Message::text(msg.to_string()))
            .await
            .is_err()
        {
            return RequestOutcome::Disconnect;
        }
        let mut frame = vec![5, slot];
        frame.extend_from_slice(&bytes);
        return if ctx.out_tx.send(Message::binary(frame)).await.is_err() {
            RequestOutcome::Disconnect
        } else {
            RequestOutcome::Handled
        };
    }
    RequestOutcome::Reply(rpc_error(&request["requestId"], "Cannot attach terminal"))
}

pub(super) fn unsubscribe_terminal(ctx: &mut SessionContext, request: &Value) -> RequestOutcome {
    ctx.slots
        .remove(request["terminalId"].as_str().unwrap_or_default());
    if ctx.slots.is_empty() {
        ctx.terminal_output = None;
    }
    RequestOutcome::Handled
}

pub(super) fn handle_git(ctx: &SessionContext, kind: &str, request: &Value) -> RequestOutcome {
    let cwd = request["cwd"].as_str().unwrap_or_default().to_owned();
    let known = has_workspace(ctx, &cwd)
        || ctx.shared.borrow().state.agents.values().any(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/worktreeDir").and_then(Value::as_str) == Some(cwd.as_str())
        });
    if !known {
        return RequestOutcome::Reply(rpc_error(&request["requestId"], "Unknown workspace"));
    }
    let (shared_git, kind, mut req, done) = (
        ctx.shared.clone(),
        kind.to_owned(),
        request.clone(),
        ctx.done.clone(),
    );
    if kind == "checkout_merge_request" && req["baseRef"].is_null() {
        req["baseRef"] = ctx
            .shared
            .borrow()
            .state
            .workspaces
            .values()
            .find(|w| w["workspaceDirectory"] == cwd.as_str())
            .map(|w| w["gitRuntime"]["baseBranch"].clone())
            .unwrap_or(Value::Null);
    }
    tokio::task::spawn_local(async move {
        let pre_digest = if kind == "subscribe_checkout_diff_request" {
            git::diff_digest(&cwd).await.ok()
        } else {
            None
        };
        let result = git::execute(&kind, &cwd, &req).await;
        let auto_archived = if let Ok(ref res) = result
            && matches!(
                kind.as_str(),
                "checkout_merge_request" | "checkout_pr_merge_request"
            ) {
            worktree_gc::after_workspace_merge(&shared_git, &cwd, res["mergedHeadSha"].as_str())
                .await
        } else {
            None
        };
        let subscribed = result.is_ok();
        let mut payload = result.unwrap_or_else(|e| json!({"cwd": cwd, "error": {"message": e}}));
        if let Some(ws_id) = auto_archived {
            payload["autoArchivedWorkspaceId"] = json!(ws_id);
        }
        let reply = response_envelope(
            &kind.replace("request", "response"),
            &req["requestId"],
            payload,
        );
        let _ = done.send(if kind == "subscribe_checkout_diff_request" {
            Done::Diff {
                cwd,
                subscribed,
                digest: subscribed.then_some(pre_digest).flatten(),
                reply,
            }
        } else {
            Done::Reply(reply)
        });
    });
    RequestOutcome::Handled
}
