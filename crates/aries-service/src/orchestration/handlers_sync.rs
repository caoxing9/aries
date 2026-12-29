use super::board::{ensure_board, sanitize_board_filename, validate_rel_path};
use super::lifecycle::{ancestors_to_root, maybe_release_deferred_parent_notification};
use super::router::{RouteResolution, agent_route_or_default, resolve_target_or_route_with_quota};
use super::*;
use cap_std::{ambient_authority, fs::Dir};

fn resolve_board_id_scoped(
    state: &State,
    request: &Value,
    require_active_caller: bool,
) -> Result<String, String> {
    if let Some(tok) = request["token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let caller = agent_by_token(state, tok)?;
        if require_active_caller
            && state
                .agents
                .get(&caller)
                .is_some_and(|a| !a["archivedAt"].is_null())
        {
            return Err("Agent conversation is archived".into());
        }
        let caller_root = root_of(state, &caller);
        if let Some(aid) = request["agentId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && aid != caller
        {
            return Err("agentId does not match authenticated agent token".into());
        }
        if let Some(bid) = request["boardId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && bid != caller_root
        {
            return Err("Cannot access a board outside this orchestration tree".into());
        }
        return Ok(caller_root);
    }
    if let Some(bid) = request["boardId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !is_safe_id(bid) {
            return Err("Invalid boardId".into());
        }
        return Ok(bid.to_owned());
    }
    if let Some(aid) = request["agentId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(root_of(state, aid));
    }
    Err("Missing token, agentId, or boardId".into())
}

fn summarize_board_text(body: &str) -> String {
    let collapsed: String = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");
    truncate_chars(&collapsed, 180)
}

fn content_digest_hex(bytes: &[u8]) -> String {
    // Two independent 64-bit FNV-1a lanes (128-bit digest) for fast O(1) dedup screening;
    // publish always confirms digest matches with bounded byte-for-byte streaming comparison.
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in bytes {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= u64::from(b).wrapping_add(0x9e);
        h2 = h2.wrapping_mul(0x100000001b3);
        h2 = h2.rotate_left(7);
    }
    format!("{h1:016x}{h2:016x}")
}

pub(crate) fn shared_entry_name(rel: &str) -> Result<String, String> {
    let clean = validate_rel_path(rel)?;
    let mut comps = clean.components();
    let first = comps.next();
    let second = comps.next();
    let third = comps.next();
    match (first, second, third) {
        (
            Some(std::path::Component::Normal(dir)),
            Some(std::path::Component::Normal(name)),
            None,
        ) if dir == "shared" => name
            .to_str()
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .map(str::to_owned)
            .ok_or_else(|| "Invalid board item filename".to_owned()),
        _ => Err("Board item path escapes shared directory".into()),
    }
}

enum SharedDirLookup {
    Open(Dir),
    Missing,
}

fn open_board_shared_dir_opt(home: &Path, board_id: &str) -> Result<SharedDirLookup, String> {
    if !is_safe_id(board_id) {
        return Err("Invalid boardId".into());
    }
    let home_dir = match Dir::open_ambient_dir(home, ambient_authority()) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(SharedDirLookup::Missing),
        Err(e) => return Err(format!("Service home directory is unavailable: {e}")),
    };
    let open_real_subdir = |parent: &Dir, name: &str| -> Result<Option<Dir>, String> {
        let meta = match parent.symlink_metadata(name) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("Could not inspect board directory: {e}")),
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("Board directory path must not be a symlink".into());
        }
        match parent.open_dir(name) {
            Ok(d) => Ok(Some(d)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("Could not open board directory: {e}")),
        }
    };
    let Some(boards_dir) = open_real_subdir(&home_dir, "boards")? else {
        return Ok(SharedDirLookup::Missing);
    };
    let Some(bdir) = open_real_subdir(&boards_dir, board_id)? else {
        return Ok(SharedDirLookup::Missing);
    };
    let Some(shared_dir) = open_real_subdir(&bdir, "shared")? else {
        return Ok(SharedDirLookup::Missing);
    };
    Ok(SharedDirLookup::Open(shared_dir))
}

fn open_board_shared_dir(home: &Path, board_id: &str) -> Result<Dir, String> {
    match open_board_shared_dir_opt(home, board_id)? {
        SharedDirLookup::Open(d) => Ok(d),
        SharedDirLookup::Missing => Err("Board directory no longer exists".into()),
    }
}

fn write_board_entry_atomic(shared_dir: &Dir, filename: &str, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let tmp_name = format!(".tmp-{}.part", id());
    {
        let mut f = shared_dir
            .open_with(
                &tmp_name,
                cap_std::fs::OpenOptions::new().create_new(true).write(true),
            )
            .map_err(|e| format!("Could not stage board file: {e}"))?;
        if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
            drop(f);
            let _ = shared_dir.remove_file(&tmp_name);
            return Err(format!("Could not write board file: {e}"));
        }
    }
    if let Err(e) = shared_dir.rename(&tmp_name, shared_dir, filename) {
        let _ = shared_dir.remove_file(&tmp_name);
        return Err(format!("Could not persist board file: {e}"));
    }
    Ok(())
}

fn remove_board_item_entry(shared_dir: &Dir, rel: &str) -> Result<(), String> {
    let filename = shared_entry_name(rel)?;
    match shared_dir.remove_file(&filename) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not remove board file {filename}: {e}")),
    }
}

fn read_bounded_preview_from_shared(
    shared_dir: &Dir,
    filename: &str,
    max_bytes: usize,
) -> Result<(String, bool, bool, u64), String> {
    use std::io::Read;
    let sym = shared_dir
        .symlink_metadata(filename)
        .map_err(|_| "Board item file no longer exists".to_owned())?;
    if sym.file_type().is_symlink() || !sym.is_file() {
        return Err("Board item file must be a regular file".into());
    }
    let mut file = shared_dir
        .open(filename)
        .map_err(|_| "Board item file no longer exists".to_owned())?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Could not read file: {e}"))?;
    if !meta.is_file() {
        return Err("Board item file must be a regular file".into());
    }
    let total_size = meta.len();
    let mut buf = Vec::new();
    file.by_ref()
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Could not read file: {e}"))?;
    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
    }
    if buf.iter().take(8192).any(|&b| b == 0) {
        return Ok((String::new(), truncated, true, total_size));
    }
    match std::str::from_utf8(&buf) {
        Ok(s) => Ok((s.to_owned(), truncated, false, total_size)),
        Err(err) => {
            if truncated && err.error_len().is_none() {
                let valid = std::str::from_utf8(&buf[..err.valid_up_to()])
                    .unwrap_or_default()
                    .to_owned();
                Ok((valid, true, false, total_size))
            } else {
                Ok((String::new(), truncated, true, total_size))
            }
        }
    }
}

fn board_entry_equals_bytes(shared_dir: &Dir, rel: &str, expected: &[u8]) -> bool {
    use std::io::Read;
    let Ok(filename) = shared_entry_name(rel) else {
        return false;
    };
    let Ok(sym) = shared_dir.symlink_metadata(&filename) else {
        return false;
    };
    if sym.file_type().is_symlink() || !sym.is_file() || sym.len() != expected.len() as u64 {
        return false;
    }
    if sym.len() as usize > MAX_BOARD_SOURCE_BYTES {
        return false;
    }
    let Ok(mut file) = shared_dir.open(&filename) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if !meta.is_file() || meta.len() != expected.len() as u64 {
        return false;
    }
    let mut buf = [0u8; 8192];
    let mut offset = 0usize;
    loop {
        match file.read(&mut buf) {
            Ok(0) => return offset == expected.len(),
            Ok(n) => {
                if offset + n > expected.len() || &buf[..n] != &expected[offset..offset + n] {
                    return false;
                }
                offset += n;
            }
            Err(_) => return false,
        }
    }
}

/// Fast synchronous orchestration requests handled directly inside `host::dispatch`.
pub(crate) fn handle_sync(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.orchestration.targets.request" => (|| {
            let host = shared.borrow();
            if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                let _ = agent_by_token(&host.state, tok)?;
            }
            let config = crate::config::read(&host.home).map_err(|e| e.to_string())?;
            Ok(reply(list_targets(&config)))
        })(),

        "agent.orchestration.route.request" => (|| {
            let host = shared.borrow();
            let agent_initiated = request["token"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty());
            let caller_provider: Option<String> = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller_id = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["agentId"]
                    .as_str()
                    .or_else(|| request["parentAgentId"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit != caller_id
                {
                    return Err("agentId does not match authenticated agent token".into());
                }
                host.state
                    .agents
                    .get(&caller_id)
                    .and_then(|a| a["provider"].as_str())
                    .map(str::to_owned)
            } else if let Some(explicit) = request["callerProvider"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(explicit.to_owned())
            } else if let Some(aid) = request["agentId"]
                .as_str()
                .or_else(|| request["parentAgentId"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                host.state
                    .agents
                    .get(aid)
                    .and_then(|a| a["provider"].as_str())
                    .map(str::to_owned)
            } else {
                None
            };
            let config = crate::config::read(&host.home).map_err(|e| e.to_string())?;
            let raw_to = request["to"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let raw_route = request.get("route").filter(|v| !v.is_null());
            let res = if raw_to.is_none() {
                let route_val = agent_route_or_default(raw_route, raw_to, agent_initiated)
                    .unwrap_or_else(|| json!({}));
                resolve_route(&config, caller_provider.as_deref(), &route_val)?
            } else {
                let (provider, family, label, model, route_reason, used_fallback, candidates) =
                    resolve_target_or_route_with_quota(
                        &config,
                        caller_provider.as_deref(),
                        raw_to,
                        raw_route,
                        agent_initiated,
                        crate::account::cached_quota,
                    )?;
                RouteResolution {
                    provider,
                    family,
                    label,
                    model,
                    reason: route_reason.unwrap_or_else(|| "explicit target".to_owned()),
                    used_fallback,
                    candidates,
                }
            };
            Ok(reply(res.to_json()))
        })(),

        "agent.worker.list.request" => (|| {
            let mut host = shared.borrow_mut();
            let token_caller = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["parentAgentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit != caller
                {
                    return Err("parentAgentId does not match authenticated agent token".into());
                }
                Some(caller)
            } else {
                None
            };
            let parent_id = match &token_caller {
                Some(caller) => caller.clone(),
                None => text(request, "parentAgentId")?.to_owned(),
            };
            let filter_ids: Option<Vec<&str>> = request["workerIds"]
                .as_array()
                .map(|arr| arr.iter().filter_map(Value::as_str).collect());
            let matching_ids: Vec<String> = {
                let mut rows: Vec<(String, String)> = host
                    .state
                    .agents
                    .values()
                    .filter(|a| {
                        a["archivedAt"].is_null()
                            && (a["parentAgentId"].as_str() == Some(parent_id.as_str())
                                || a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                    == Some(parent_id.as_str()))
                    })
                    .filter(|a| {
                        filter_ids.as_ref().is_none_or(|ids| {
                            ids.is_empty() || a["id"].as_str().is_some_and(|id| ids.contains(&id))
                        })
                    })
                    .filter_map(|a| {
                        Some((
                            a["createdAt"].as_str().unwrap_or_default().to_owned(),
                            a["id"].as_str()?.to_owned(),
                        ))
                    })
                    .collect();
                rows.sort();
                rows.into_iter().map(|(_, id)| id).collect()
            };
            let mut summary = Vec::with_capacity(matching_ids.len());
            for wid in &matching_ids {
                let is_live = host.state.agents.get(wid).is_some_and(|w| {
                    matches!(w["status"].as_str(), Some("running" | "initializing"))
                });
                let activity = if is_live {
                    host.timeline(wid).ok().map(|tl| tl.current_turn_activity())
                } else {
                    None
                };
                let silent_secs = is_live
                    .then(|| host.last_activity(wid).map(|t| t.elapsed().as_secs()))
                    .flatten();
                if let Some(worker) = host.state.agents.get(wid) {
                    summary.push(operation::worker_status_projection(
                        &host.state,
                        token_caller.as_deref(),
                        worker,
                        activity,
                        silent_secs,
                    ));
                }
            }
            let matching: Vec<&Value> = matching_ids
                .iter()
                .filter_map(|wid| host.state.agents.get(wid))
                .collect();
            let workers = host::enrich_batch(&host.home, &host.state, matching);
            let pending_inbox = token_caller
                .as_deref()
                .and_then(|cid| host.state.inbox.get(cid))
                .map(|q| inbox::pending_inbox_preview(q))
                .unwrap_or_default();
            let requested_op = request["operationId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|oid| host.state.operations.get(oid))
                .filter(|op| {
                    token_caller
                        .as_deref()
                        .is_none_or(|cid| op["callerAgentId"].as_str() == Some(cid))
                })
                .cloned();
            let mut payload = json!({
                "parentAgentId": parent_id,
                "workers": workers,
                "summary": summary,
            });
            if let Some(op) = requested_op {
                payload["operation"] = op;
            }
            if !pending_inbox.is_empty() {
                payload["pendingInbox"] = json!(pending_inbox);
            }
            Ok(reply(payload))
        })(),

        "agent.worker.cancel.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let (force_canceled, pending_inbox) = {
                let mut host = shared.borrow_mut();
                let from_token = request["token"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let mut token_caller = None;
                if let Some(ref tok) = from_token {
                    let caller = agent_by_token(&host.state, tok)?;
                    if caller == worker_id
                        || root_of(&host.state, &caller) != root_of(&host.state, &worker_id)
                        || is_ancestor(&host.state, &caller, &worker_id)
                        || !is_ancestor(&host.state, &worker_id, &caller)
                    {
                        return Err("Cannot cancel an ancestor or unrelated agent".into());
                    }
                    token_caller = Some(caller);
                }
                if !host.state.agents.contains_key(&worker_id) {
                    return Err("Unknown worker".into());
                }
                operation::cancel_queued_operations_for_target(&mut host.state, &worker_id);
                if from_token.is_some()
                    && let Some(worker) = host.state.agents.get_mut(&worker_id)
                {
                    crate::orchestration::execution::mark_canceled_by_parent(worker);
                }
                let canceled = host.cancel_single(&worker_id);
                let pending = token_caller
                    .as_deref()
                    .and_then(|cid| host.state.inbox.get(cid))
                    .map(|q| inbox::pending_inbox_preview(q))
                    .unwrap_or_default();
                let _ = host.persist();
                host.notify_worker_waiters();
                (canceled, pending)
            };
            if force_canceled {
                on_finished(shared, &worker_id, &Outcome::Canceled, None);
            }
            let mut out = json!({
                "workerId": worker_id,
                "canceled": true,
                "next": "Cancel requested; queued follow-ups were cleared.",
            });
            if !pending_inbox.is_empty() {
                out["pendingInbox"] = json!(pending_inbox);
            }
            Ok(reply(out))
        })(),

        "agent.worker.promote.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let (out, parent_id) = {
                let mut host = shared.borrow_mut();
                host.orch.settling_workers.remove(worker_id.as_str());
                let agent = host
                    .state
                    .agents
                    .get_mut(&worker_id)
                    .ok_or("Unknown worker")?;
                let parent_id = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned);
                if !agent["lineage"].is_object() {
                    agent["lineage"] = json!({});
                }
                crate::orchestration::execution::promote_to_user(agent, "user_promoted");
                crate::orchestration::execution::clear_settling(agent);
                if let Some(lineage) = agent["lineage"].as_object_mut() {
                    lineage.insert("visibility".into(), json!("promoted"));
                    lineage.insert("notifyParent".into(), json!(false));
                    lineage.remove("wakeGroupId");
                    lineage.remove("deferredParentNotification");
                    lineage.remove("deferredReply");
                }
                agent["updatedAt"] = now();
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);
                host.notify_worker_waiters();
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
                (out, parent_id)
            };
            if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
                maybe_release_deferred_parent_notification(shared, &parent_id);
                shared.borrow_mut().update_agent(&parent_id);
            }
            Ok(reply(json!({"agent": out})))
        })(),

        "agent.inbox.resume.request" => (|| {
            let agent_id = text(request, "agentId")?.to_owned();
            {
                let mut host = shared.borrow_mut();
                if !host.state.agents.contains_key(&agent_id) {
                    return Err("Unknown agent".into());
                }
                // Walk the full ancestor chain up to root so intermediate depth >= 2
                // barriers (`collaborationStopped` or `subtreeStopped`) cannot keep
                // blocking `maybe_flush_inbox` after the user explicitly resumes.
                let chain = ancestors_to_root(&host.state, &agent_id);
                let mut updated = Vec::new();
                for node_id in &chain {
                    host.orch.inbox_retry.remove(node_id);
                    if let Some(node) = host.state.agents.get_mut(node_id) {
                        let mut touched = node_id == &agent_id;
                        if node["collaborationStopped"] == true {
                            node["collaborationStopped"] = json!(false);
                            touched = true;
                        }
                        if node["subtreeStopped"] == true {
                            node["subtreeStopped"] = json!(false);
                            touched = true;
                        }
                        if node_id == &agent_id {
                            node["consecutiveWorkerFailures"] = json!(0);
                            let was_error = node["status"] == "error";
                            if node["status"] == "error" {
                                node["status"] = json!("idle");
                            }
                            if was_error {
                                crate::orchestration::execution::mark_resumed(node);
                            }
                            if matches!(
                                node["attentionReason"].as_str(),
                                Some("error" | "interrupted")
                            ) {
                                node["requiresAttention"] = json!(false);
                            }
                        }
                        if touched {
                            updated.push(node_id.clone());
                        }
                    }
                }
                host.persist().map_err(|e| e.to_string())?;
                for node_id in &updated {
                    host.update_agent(node_id);
                }
            }
            maybe_flush_inbox(shared, &agent_id);
            let host = shared.borrow();
            let pending = host.state.inbox.get(&agent_id).map_or(0, Vec::len);
            Ok(reply(
                json!({"agentId": agent_id, "remainingInbox": pending}),
            ))
        })(),

        "agent.board.list.request" => (|| {
            let host = shared.borrow();
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_board = request["boardId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_agent = request["agentId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if from_token.is_none() && explicit_board.is_none() && explicit_agent.is_none() {
                let boards: Vec<Value> = host.state.boards.values().cloned().collect();
                return Ok(reply(json!({ "boards": boards })));
            }
            let board_id = if let Some(tok) = from_token {
                let caller = agent_by_token(&host.state, tok)?;
                let caller_root = root_of(&host.state, &caller);
                if let Some(aid) = explicit_agent
                    && aid != caller
                {
                    return Err("agentId does not match authenticated agent token".into());
                }
                if let Some(bid) = explicit_board
                    && bid != caller_root
                {
                    return Err("Cannot list a board outside this orchestration tree".into());
                }
                caller_root
            } else if let Some(bid) = explicit_board {
                if !is_safe_id(bid) {
                    return Err("Invalid boardId".into());
                }
                bid.to_owned()
            } else {
                let aid = explicit_agent.ok_or("Missing agentId or boardId")?;
                root_of(&host.state, aid)
            };
            let board = host.state.boards.get(&board_id).cloned();
            let shared_dir = board.as_ref().map(|_| {
                let dir = board_shared_dir(&host.home, &board_id);
                fs::canonicalize(&dir).unwrap_or(dir).display().to_string()
            });
            let items = board
                .as_ref()
                .and_then(|b| b["items"].as_array())
                .cloned()
                .unwrap_or_default();
            Ok(reply(json!({
                "boardId": board_id,
                "sharedDir": shared_dir,
                "board": board,
                "items": items,
            })))
        })(),

        "agent.board.read.request" => (|| {
            let item_id = text(request, "itemId")?.to_owned();
            if !is_safe_id(&item_id) {
                return Err("Invalid itemId".into());
            }
            let max_bytes = request["maxBytes"]
                .as_u64()
                .map(|n| (n as usize).clamp(1024, MAX_PREVIEW_BYTES))
                .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES);
            let host = shared.borrow();
            let board_id = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller = agent_by_token(&host.state, tok)?;
                let caller_root = root_of(&host.state, &caller);
                if let Some(aid) = request["agentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && aid != caller
                {
                    return Err("agentId does not match authenticated agent token".into());
                }
                if let Some(bid) = request["boardId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && bid != caller_root
                {
                    return Err("Cannot read a board outside this orchestration tree".into());
                }
                caller_root
            } else if let Some(bid) = request["boardId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !is_safe_id(bid) {
                    return Err("Invalid boardId".into());
                }
                bid.to_owned()
            } else if let Some(aid) = request["agentId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                root_of(&host.state, aid)
            } else {
                return Err("Missing token, agentId, or boardId".into());
            };
            let board = host
                .state
                .boards
                .get(&board_id)
                .ok_or("No collaboration board exists for this conversation")?;
            let item = board["items"]
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|it| it["id"].as_str() == Some(item_id.as_str()))
                })
                .ok_or("Unknown board item")?
                .clone();
            let rel = item["path"]
                .as_str()
                .ok_or("Board item has no backing file")?;
            let filename = shared_entry_name(rel)?;
            let shared_dir = open_board_shared_dir(&host.home, &board_id)?;
            let (content, truncated, is_binary, size_bytes) =
                read_bounded_preview_from_shared(&shared_dir, &filename, max_bytes)?;
            let abs_path = board_shared_dir(&host.home, &board_id).join(&filename);
            Ok(reply(json!({
                "boardId": board_id,
                "item": item,
                "absolutePath": abs_path.display().to_string(),
                "content": content,
                "truncated": truncated,
                "isBinary": is_binary,
                "sizeBytes": size_bytes,
            })))
        })(),

        "agent.board.publish.request" => (|| {
            let title = truncate_chars(text(request, "title")?, 160);
            let kind = request["kind"]
                .as_str()
                .map(str::trim)
                .filter(|s| matches!(*s, "note" | "file" | "diff" | "verdict"))
                .unwrap_or("note")
                .to_owned();
            let explicit_summary = request["summary"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 280));
            let content = request["content"].as_str();
            let source_path = request["sourcePath"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if content.is_none() && source_path.is_none() {
                return Err("Either content or sourcePath is required".into());
            }

            let mut host = shared.borrow_mut();
            let caller_id = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["agentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit != caller
                {
                    return Err("agentId does not match authenticated agent token".into());
                }
                caller
            } else {
                text(request, "agentId")?.to_owned()
            };
            let caller = host
                .state
                .agents
                .get(&caller_id)
                .ok_or("Unknown agent")?
                .clone();
            if !caller["archivedAt"].is_null() {
                return Err("Agent conversation is archived".into());
            }
            let board_id = root_of(&host.state, &caller_id);
            let workspace_dir = host
                .state
                .agents
                .get(&board_id)
                .and_then(|a| a["cwd"].as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    caller
                        .pointer("/lineage/workspaceDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| caller["cwd"].as_str().filter(|s| !s.is_empty()))
                .unwrap_or_default()
                .to_owned();
            let _ = open_board_shared_dir_opt(&host.home, &board_id)?;
            let shared_root = ensure_board(&mut host, &board_id, &workspace_dir)?;
            let shared_dir = open_board_shared_dir(&host.home, &board_id)?;

            let (bytes, source_ext, auto_summary): (Vec<u8>, Option<String>, String) =
                if let Some(src_raw) = source_path {
                    let caller_cwd = caller["cwd"].as_str().unwrap_or_default();
                    let candidate = {
                        let p = Path::new(src_raw);
                        if p.is_absolute() {
                            p.to_path_buf()
                        } else {
                            let rel = validate_rel_path(src_raw)?;
                            Path::new(caller_cwd).join(rel)
                        }
                    };
                    let meta = fs::symlink_metadata(&candidate)
                        .map_err(|_| format!("Source file not found: {src_raw}"))?;
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        return Err("sourcePath must refer to a regular file".into());
                    }
                    let canon_src = fs::canonicalize(&candidate)
                        .map_err(|e| format!("Invalid sourcePath: {e}"))?;
                    let mut allowed_roots: Vec<std::path::PathBuf> = Vec::new();
                    for raw_root in [
                        caller["cwd"].as_str(),
                        caller.pointer("/lineage/runDir").and_then(Value::as_str),
                        caller
                            .pointer("/lineage/worktreeDir")
                            .and_then(Value::as_str),
                        caller
                            .pointer("/lineage/workspaceDir")
                            .and_then(Value::as_str),
                    ]
                    .into_iter()
                    .flatten()
                    .chain(
                        caller["additionalDirectories"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str),
                    ) {
                        let trimmed = raw_root.trim();
                        if !trimmed.is_empty()
                            && let Ok(c) = fs::canonicalize(trimmed)
                        {
                            allowed_roots.push(c);
                        }
                    }
                    if !allowed_roots.iter().any(|r| canon_src.starts_with(r)) {
                        return Err(
                            "sourcePath must be inside the caller's workspace or run directory"
                                .into(),
                        );
                    }
                    let len = fs::metadata(&canon_src).map_err(|e| e.to_string())?.len();
                    if len as usize > MAX_BOARD_SOURCE_BYTES {
                        return Err(format!(
                            "Source file exceeds {} MiB board limit",
                            MAX_BOARD_SOURCE_BYTES / (1024 * 1024)
                        ));
                    }
                    let data = fs::read(&canon_src).map_err(|e| e.to_string())?;
                    let ext = canon_src
                        .extension()
                        .and_then(|s| s.to_str())
                        .map(str::to_owned);
                    let fname = canon_src
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "file".to_owned());
                    let summary = std::str::from_utf8(&data)
                        .ok()
                        .map(summarize_board_text)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("{fname} ({len} bytes)"));
                    (data, ext, summary)
                } else {
                    let text_body = content.unwrap_or_default();
                    if text_body.len() > MAX_BOARD_CONTENT_BYTES {
                        return Err(format!(
                            "Board item content exceeds {} MiB limit",
                            MAX_BOARD_CONTENT_BYTES / (1024 * 1024)
                        ));
                    }
                    (
                        text_body.as_bytes().to_vec(),
                        None,
                        summarize_board_text(text_body),
                    )
                };

            let replace_existing = request["replaceExisting"] == true;
            let digest = content_digest_hex(&bytes);
            let mut legacy_checks = 0usize;
            let existing_match: Option<(usize, String, Value, Option<String>)> = host
                .state
                .boards
                .get(&board_id)
                .and_then(|b| b["items"].as_array())
                .and_then(|arr| {
                    arr.iter().enumerate().rev().find_map(|(idx, it)| {
                        let same_meta = it["authorAgentId"].as_str() == Some(caller_id.as_str())
                            && it["kind"].as_str() == Some(kind.as_str())
                            && it["title"].as_str() == Some(title.as_str());
                        if !same_meta {
                            return None;
                        }
                        let should_replace = if replace_existing || kind == "verdict" {
                            true
                        } else if it["sizeBytes"].as_u64() == Some(bytes.len() as u64) {
                            match it["contentDigest"].as_str() {
                                Some(existing_digest) => {
                                    existing_digest == digest
                                        && it["path"].as_str().is_some_and(|old_rel| {
                                            board_entry_equals_bytes(&shared_dir, old_rel, &bytes)
                                        })
                                }
                                None => {
                                    if legacy_checks >= 8 {
                                        false
                                    } else {
                                        legacy_checks += 1;
                                        it["path"].as_str().is_some_and(|old_rel| {
                                            board_entry_equals_bytes(&shared_dir, old_rel, &bytes)
                                        })
                                    }
                                }
                            }
                        } else {
                            false
                        };
                        if !should_replace {
                            return None;
                        }
                        let old_id = it["id"].as_str()?.to_owned();
                        let old_created = it["createdAt"].clone();
                        let old_path = it["path"].as_str().map(str::to_owned);
                        Some((idx, old_id, old_created, old_path))
                    })
                });

            let item_id = existing_match
                .as_ref()
                .map(|(_, old_id, _, _)| old_id.clone())
                .unwrap_or_else(id);
            let filename = sanitize_board_filename(&item_id, &title, &kind, source_ext.as_deref());
            let new_rel = format!("shared/{filename}");
            shared_entry_name(&new_rel)?;
            write_board_entry_atomic(&shared_dir, &filename, &bytes)?;
            let target_file = shared_root.join(&filename);
            let size_bytes = bytes.len() as u64;
            let ts = now();
            let created_at = existing_match
                .as_ref()
                .map(|(_, _, c, _)| c.clone())
                .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                .unwrap_or_else(|| ts.clone());
            let mut item = json!({
                "id": item_id,
                "kind": kind,
                "title": title,
                "summary": explicit_summary.unwrap_or(auto_summary),
                "path": new_rel,
                "authorAgentId": caller_id,
                "provider": caller["provider"],
                "model": caller["model"],
                "sizeBytes": size_bytes,
                "contentDigest": digest,
                "createdAt": created_at,
            });
            if existing_match.is_some() {
                item["updatedAt"] = ts.clone();
            }
            let prev_board = host.state.boards.get(&board_id).cloned();
            let mut pruned_rels: Vec<String> = Vec::new();
            let updated_board = {
                let board = host
                    .state
                    .boards
                    .get_mut(&board_id)
                    .ok_or("Board missing after init")?;
                if !board["items"].is_array() {
                    board["items"] = json!([]);
                }
                let arr = board["items"].as_array_mut().unwrap();
                if let Some((idx, _, _, _)) = existing_match
                    && idx < arr.len()
                {
                    arr.remove(idx);
                }
                arr.push(item.clone());
                if arr.len() > MAX_BOARD_ITEMS {
                    let excess = arr.len() - MAX_BOARD_ITEMS;
                    for old in arr.drain(0..excess) {
                        if let Some(rel) = old["path"].as_str() {
                            pruned_rels.push(rel.to_owned());
                        }
                    }
                }
                board["updatedAt"] = ts;
                board.clone()
            };
            if let Err(err) = host.persist() {
                if let Some(prev) = prev_board {
                    host.state.boards.insert(board_id.clone(), prev);
                }
                let overwrote_same_path = existing_match
                    .as_ref()
                    .and_then(|(_, _, _, old_rel)| old_rel.as_deref())
                    == Some(new_rel.as_str());
                if !overwrote_same_path {
                    let _ = remove_board_item_entry(&shared_dir, &new_rel);
                }
                return Err(err.to_string());
            }
            if let Some((_, _, _, Some(old_rel))) = &existing_match
                && old_rel != &new_rel
            {
                let _ = remove_board_item_entry(&shared_dir, old_rel);
            }
            for old_rel in &pruned_rels {
                let _ = remove_board_item_entry(&shared_dir, old_rel);
            }
            host.publish(
                "board_update",
                json!({"kind": "upsert", "board": updated_board}),
            );
            Ok(reply(json!({
                "boardId": board_id,
                "item": item,
                "absolutePath": target_file.display().to_string(),
                "board": updated_board,
            })))
        })(),

        "agent.board.update.request" => (|| {
            let item_id = text(request, "itemId")?.to_owned();
            if !is_safe_id(&item_id) {
                return Err("Invalid itemId".into());
            }
            let new_content = request["content"].as_str().ok_or("Missing content")?;
            if new_content.len() > MAX_BOARD_CONTENT_BYTES {
                return Err(format!(
                    "Board item content exceeds {} MiB limit",
                    MAX_BOARD_CONTENT_BYTES / (1024 * 1024)
                ));
            }
            let new_title = request["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 160));
            let explicit_summary = request["summary"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 280));
            let expected_updated_at = request["expectedUpdatedAt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let mut host = shared.borrow_mut();
            let board_id = resolve_board_id_scoped(&host.state, request, true)?;
            let (rel, current_rev) = {
                let board = host
                    .state
                    .boards
                    .get(&board_id)
                    .ok_or("No collaboration board exists for this conversation")?;
                let item = board["items"]
                    .as_array()
                    .and_then(|arr| {
                        arr.iter()
                            .find(|it| it["id"].as_str() == Some(item_id.as_str()))
                    })
                    .ok_or("Unknown board item")?;
                let path = item["path"]
                    .as_str()
                    .ok_or("Board item has no backing file")?
                    .to_owned();
                let rev = item["updatedAt"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| item["createdAt"].as_str().filter(|s| !s.is_empty()))
                    .map(str::to_owned);
                (path, rev)
            };
            if let Some(expected) = expected_updated_at
                && current_rev.as_deref() != Some(expected)
            {
                return Err(
                    "Shared note changed while you were editing; refresh to view the latest version"
                        .into(),
                );
            }
            let filename = shared_entry_name(&rel)?;
            let shared_dir = open_board_shared_dir(&host.home, &board_id)?;
            // Refuse inline text overwrite on symlinks, non-regular files, or binary attachments.
            let (_, _, is_binary, _) =
                read_bounded_preview_from_shared(&shared_dir, &filename, 8192)?;
            if is_binary {
                return Err("Binary board items cannot be edited inline".into());
            }
            let new_bytes = new_content.as_bytes();
            let digest = content_digest_hex(new_bytes);
            write_board_entry_atomic(&shared_dir, &filename, new_bytes)?;
            let abs_path = board_shared_dir(&host.home, &board_id).join(&filename);
            let updated_at = now();
            let size_bytes = new_bytes.len() as u64;
            let summary = explicit_summary.unwrap_or_else(|| summarize_board_text(new_content));
            let prev_board = host.state.boards.get(&board_id).cloned();
            let (updated_item, updated_board) = {
                let board = host
                    .state
                    .boards
                    .get_mut(&board_id)
                    .ok_or("No collaboration board exists for this conversation")?;
                let arr = board["items"].as_array_mut().ok_or("Unknown board item")?;
                let slot = arr
                    .iter_mut()
                    .find(|it| it["id"].as_str() == Some(item_id.as_str()))
                    .ok_or("Unknown board item")?;
                if let Some(title) = new_title {
                    slot["title"] = json!(title);
                }
                slot["summary"] = json!(summary);
                slot["sizeBytes"] = json!(size_bytes);
                slot["contentDigest"] = json!(digest);
                slot["updatedAt"] = updated_at.clone();
                let item_clone = slot.clone();
                board["updatedAt"] = updated_at;
                (item_clone, board.clone())
            };
            if let Err(err) = host.persist() {
                if let Some(prev) = prev_board {
                    host.state.boards.insert(board_id.clone(), prev);
                }
                return Err(err.to_string());
            }
            host.publish(
                "board_update",
                json!({"kind": "upsert", "board": updated_board}),
            );
            Ok(reply(json!({
                "boardId": board_id,
                "item": updated_item,
                "absolutePath": abs_path.display().to_string(),
                "board": updated_board,
            })))
        })(),

        "agent.board.delete.request" => (|| {
            let clear_all = request["clearAll"] == true;
            let item_id = request["itemId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if !clear_all && item_id.is_none() {
                return Err("Missing itemId or clearAll".into());
            }
            if clear_all && item_id.is_some() {
                return Err("Specify either itemId or clearAll, not both".into());
            }
            if let Some(ref iid) = item_id
                && !is_safe_id(iid)
            {
                return Err("Invalid itemId".into());
            }

            let mut host = shared.borrow_mut();
            let board_id = resolve_board_id_scoped(&host.state, request, true)?;
            if !host.state.boards.contains_key(&board_id) {
                if clear_all {
                    return Ok(reply(json!({
                        "boardId": board_id,
                        "deletedIds": [],
                        "deletedCount": 0,
                        "board": Value::Null,
                    })));
                }
                return Err("No collaboration board exists for this conversation".into());
            }

            // Validate the board directory boundary BEFORE mutating metadata or unlinking anything.
            let shared_dir_lookup = open_board_shared_dir_opt(&host.home, &board_id)?;
            let prev_board = host.state.boards.get(&board_id).cloned();
            let updated_at = now();
            let (removed_items, updated_board) = {
                let board = host
                    .state
                    .boards
                    .get_mut(&board_id)
                    .ok_or("No collaboration board exists for this conversation")?;
                if !board["items"].is_array() {
                    board["items"] = json!([]);
                }
                let arr = board["items"].as_array_mut().unwrap();
                let removed: Vec<Value> = if clear_all {
                    std::mem::take(arr)
                } else {
                    let target_id = item_id.as_deref().unwrap();
                    let pos = arr
                        .iter()
                        .position(|it| it["id"].as_str() == Some(target_id))
                        .ok_or("Unknown board item")?;
                    vec![arr.remove(pos)]
                };
                board["updatedAt"] = updated_at;
                (removed, board.clone())
            };
            // Persist metadata removal FIRST so a persist failure never loses backing note files.
            if let Err(err) = host.persist() {
                if let Some(prev) = prev_board {
                    host.state.boards.insert(board_id.clone(), prev);
                }
                return Err(err.to_string());
            }
            let mut deleted_ids = Vec::with_capacity(removed_items.len());
            let mut cleanup_errors: Vec<String> = Vec::new();
            for old in &removed_items {
                if let Some(oid) = old["id"].as_str() {
                    deleted_ids.push(oid.to_owned());
                }
                if let SharedDirLookup::Open(ref shared_dir) = shared_dir_lookup
                    && let Some(old_rel) = old["path"].as_str()
                    && let Err(err) = remove_board_item_entry(shared_dir, old_rel)
                {
                    cleanup_errors.push(err);
                }
            }
            host.publish(
                "board_update",
                json!({"kind": "upsert", "board": updated_board}),
            );
            let mut payload = json!({
                "boardId": board_id,
                "deletedIds": deleted_ids,
                "deletedCount": removed_items.len(),
                "board": updated_board,
            });
            if !cleanup_errors.is_empty() {
                payload["cleanupErrors"] = json!(cleanup_errors);
            }
            Ok(reply(payload))
        })(),

        _ => return None,
    })
}
