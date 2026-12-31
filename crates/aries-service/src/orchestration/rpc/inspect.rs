use super::super::{
    DEFAULT_PREVIEW_MAX_BYTES, MAX_PREVIEW_BYTES,
    board::{read_bounded_preview, scan_run_dir_artifacts, validate_rel_path},
    delivery, inbox, operation, text,
    tree::{agent_by_token, root_of},
    truncate_chars,
};
use crate::{git, host::Shared};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

pub(super) async fn handle_read(shared: &Shared, request: &Value) -> Result<Value, String> {
    let worker_id = text(request, "workerId")?.to_owned();
    let full = request["full"].as_bool().unwrap_or(false);
    let tail = request["tail"].as_u64().unwrap_or(20).clamp(1, 200) as usize;
    let offset = request["offset"].as_u64().unwrap_or(0) as usize;
    let requested_op_id = request["operationId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let user_cap = if full { 32_000 } else { 4_000 };
    let assistant_cap = request["maxChars"]
        .as_u64()
        .map(|n| (n as usize).clamp(512, 120_000))
        .unwrap_or(if full { 120_000 } else { 24_000 });
    let (worker_info, wt_info) = {
        let mut host = shared.borrow_mut();
        let mut token_caller: Option<String> = None;
        if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
            let caller = agent_by_token(&host.state, tok)?;
            if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                return Err("Cannot read a conversation outside this orchestration tree".into());
            }
            token_caller = Some(caller);
        }
        let record = host
            .state
            .agents
            .get(&worker_id)
            .ok_or("Unknown worker")?
            .clone();
        let op_snapshot = requested_op_id
            .as_deref()
            .and_then(|oid| host.state.operations.get(oid))
            .filter(|op| op["targetAgentId"].as_str() == Some(worker_id.as_str()))
            .or_else(|| operation::latest_operation_for_target(&host.state, &worker_id))
            .cloned();
        let op_message_id = op_snapshot
            .as_ref()
            .and_then(|op| op["targetMessageId"].as_str())
            .map(str::to_owned);
        let timeline = host.timeline(&worker_id)?;
        let mut lines: Vec<Value> = Vec::new();
        for item in timeline.resident_items() {
            match item["type"].as_str() {
                Some("user_message") => lines.push(json!({
                    "role": "user",
                    "text": truncate_chars(item["text"].as_str().unwrap_or_default(), user_cap),
                })),
                Some("assistant_message") => lines.push(json!({
                    "role": "assistant",
                    "text": truncate_chars(item["text"].as_str().unwrap_or_default(), assistant_cap),
                })),
                Some("error") => lines.push(json!({
                    "role": "error",
                    "text": item["message"],
                })),
                _ => {}
            }
        }
        let from = lines.len().saturating_sub(tail);
        let excerpt = lines[from..].to_vec();
        let scoped_op_message_id = requested_op_id.as_ref().and(op_message_id.as_deref());
        let raw_reply = match scoped_op_message_id {
            Some(mid) => timeline.turn_reply_for(mid).unwrap_or_default(),
            None => timeline.last_turn_reply().unwrap_or_default(),
        };
        let (last_reply, reply_total_chars, reply_truncated, next_offset) =
            operation::slice_chars(&raw_reply, offset, assistant_cap);
        let tool_summary = timeline.turn_tool_summary(scoped_op_message_id);
        if offset == 0
            && let Some(ref caller) = token_caller
            && !matches!(record["status"].as_str(), Some("running" | "initializing"))
            && record.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
            && record
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                == Some(caller.as_str())
        {
            let mut consumed = 0usize;
            if let Some(queue) = host.state.inbox.get_mut(caller) {
                consumed =
                    inbox::consume_read_deliveries(queue, &worker_id, requested_op_id.as_deref());
                if queue.is_empty() {
                    host.state.inbox.remove(caller);
                }
            }
            operation::mark_consumed_by_read(
                &mut host.state,
                caller,
                &worker_id,
                requested_op_id.as_deref(),
            );
            if consumed > 0 {
                let _ = host.persist();
                host.update_agent(caller);
            }
        }
        let pending_inbox = token_caller
            .as_deref()
            .and_then(|cid| host.state.inbox.get(cid))
            .map(|q| inbox::pending_inbox_preview(q))
            .unwrap_or_default();
        let wt = record
            .pointer("/lineage/worktreeDir")
            .and_then(Value::as_str)
            .map(|d| {
                (
                    d.to_owned(),
                    record
                        .pointer("/lineage/baseSha")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            });
        let phase = record
            .pointer("/execution/phase")
            .and_then(Value::as_str)
            .unwrap_or_else(|| record["status"].as_str().unwrap_or("idle"));
        let next_hint = if let Some(no) = next_offset {
            format!(
                "Reply truncated ({}..{no} of {reply_total_chars} chars). Read remaining with offset={no}.",
                offset
            )
        } else if matches!(record["status"].as_str(), Some("running" | "initializing")) {
            "Worker is still running. End your turn so final results arrive automatically instead of polling.".to_owned()
        } else {
            "Full latest turn reply returned.".to_owned()
        };
        let mut payload = json!({
            "workerId": worker_id,
            "provider": record["provider"],
            "model": record["model"],
            "status": record["status"],
            "phase": phase,
            "title": record["title"],
            "lineage": record["lineage"],
            "lastReply": last_reply,
            "replyTotalChars": reply_total_chars,
            "replyTruncated": reply_truncated,
            "offset": offset,
            "toolSummary": tool_summary,
            "messages": excerpt,
            "totalMessages": lines.len(),
            "next": next_hint,
        });
        if let Some(no) = next_offset {
            payload["nextOffset"] = json!(no);
        }
        if let Some(ref op) = op_snapshot {
            if let Some(oid) = op["id"].as_str() {
                payload["operationId"] = json!(oid);
            }
            if op["failure"].is_object() {
                payload["lastFailure"] = op["failure"].clone();
            }
        }
        if let Some(arts) = record
            .pointer("/lineage/artifacts")
            .filter(|v| v.is_array())
        {
            payload["artifacts"] = arts.clone();
        }
        if !pending_inbox.is_empty() {
            payload["pendingInbox"] = json!(pending_inbox);
        }
        (payload, wt)
    };
    let mut out = worker_info;
    if let Some((dir, base)) = wt_info
        && let Some(diff) = git::diff_summary(&dir, base.as_deref()).await
    {
        out["diffStat"] = diff;
    }
    Ok(out)
}

pub(super) async fn handle_diff(shared: &Shared, request: &Value) -> Result<Value, String> {
    let worker_id = text(request, "workerId")?.to_owned();
    let (wt_dir, base_sha, from_dirty) = {
        let host = shared.borrow();
        if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
            let caller = agent_by_token(&host.state, tok)?;
            if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                return Err("Cannot inspect a worker outside this orchestration tree".into());
            }
        }
        let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
        let wt_dir = worker
            .pointer("/lineage/worktreeDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("This worker does not run in an isolated git worktree")?
            .to_owned();
        let base_sha = worker
            .pointer("/lineage/baseSha")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("Missing worker base commit")?
            .to_owned();
        let from_dirty = worker
            .pointer("/lineage/fromDirty")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        (wt_dir, base_sha, from_dirty)
    };
    let mut diff = git::worker_diff(&wt_dir, &base_sha).await?;
    diff["workerId"] = json!(worker_id);
    diff["fromDirty"] = json!(from_dirty);
    Ok(diff)
}

pub(super) async fn handle_artifacts(shared: &Shared, request: &Value) -> Result<Value, String> {
    let worker_id = text(request, "workerId")?.to_owned();
    let preview_path = request["path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let max_bytes = request["maxBytes"]
        .as_u64()
        .map(|n| (n as usize).clamp(1024, MAX_PREVIEW_BYTES))
        .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES);
    let (run_dir, workspace_dir) = {
        let host = shared.borrow();
        if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
            let caller = agent_by_token(&host.state, tok)?;
            if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                return Err("Cannot inspect a worker outside this orchestration tree".into());
            }
        }
        let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
        let run_dir = worker
            .pointer("/lineage/runDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("This worker does not have an isolated run directory")?
            .to_owned();
        let ws_dir = worker
            .pointer("/lineage/workspaceDir")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        (run_dir, ws_dir)
    };
    let run_path = PathBuf::from(&run_dir);
    let preview_rel = preview_path.clone();
    let (artifacts, file_preview) =
        tokio::task::spawn_blocking(move || -> Result<(Vec<Value>, Option<Value>), String> {
            let canon_run = fs::canonicalize(&run_path)
                .map_err(|_| "Worker run directory no longer exists".to_owned())?;
            let artifacts = scan_run_dir_artifacts(&canon_run);
            let file_preview = if let Some(raw_rel) = preview_rel {
                let rel = validate_rel_path(&raw_rel)?;
                let full_raw = canon_run.join(&rel);
                let meta = fs::symlink_metadata(&full_raw)
                    .map_err(|_| format!("Artifact not found: {raw_rel}"))?;
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(format!("Not a regular file: {raw_rel}"));
                }
                let canon_file = fs::canonicalize(&full_raw)
                    .map_err(|e| format!("Invalid artifact path: {e}"))?;
                if !canon_file.starts_with(&canon_run) {
                    return Err("Path escapes worker run directory".into());
                }
                let (content, truncated, is_binary, size_bytes) =
                    read_bounded_preview(&canon_file, max_bytes)?;
                Some(json!({
                    "relativePath": raw_rel,
                    "absolutePath": canon_file.display().to_string(),
                    "content": content,
                    "truncated": truncated,
                    "isBinary": is_binary,
                    "sizeBytes": size_bytes,
                }))
            } else {
                None
            };
            Ok((artifacts, file_preview))
        })
        .await
        .map_err(|e| e.to_string())??;

    {
        let mut host = shared.borrow_mut();
        if let Some(worker) = host.state.agents.get_mut(&worker_id)
            && worker["lineage"].is_object()
            && worker["lineage"]["artifacts"] != json!(artifacts)
        {
            delivery::set_artifacts(worker, json!(artifacts));
            let _ = host.persist();
            host.update_agent(&worker_id);
        }
    }

    let mut out = json!({
        "workerId": worker_id,
        "runDir": run_dir,
        "workspaceDir": workspace_dir,
        "artifacts": artifacts,
    });
    if let Some(file) = file_preview {
        out["file"] = file;
    }
    Ok(out)
}
