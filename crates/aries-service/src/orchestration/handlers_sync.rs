use super::*;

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
                let route_val = raw_route.cloned().unwrap_or_else(|| json!({}));
                resolve_route(&config, caller_provider.as_deref(), &route_val)?
            } else {
                let (provider, family, label, model, route_reason, used_fallback, candidates) =
                    resolve_target_or_route_with_quota(
                        &config,
                        caller_provider.as_deref(),
                        raw_to,
                        raw_route,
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
            let host = shared.borrow();
            let parent_id = if let Some(tok) = request["token"]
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
                caller
            } else {
                text(request, "parentAgentId")?.to_owned()
            };
            let filter_ids: Option<Vec<&str>> = request["workerIds"]
                .as_array()
                .map(|arr| arr.iter().filter_map(Value::as_str).collect());
            let mut workers: Vec<Value> = host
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
                .map(|a| host::enrich(&host.home, &host.state, a))
                .collect();
            workers.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));
            Ok(reply(
                json!({"parentAgentId": parent_id, "workers": workers}),
            ))
        })(),

        "agent.worker.send.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let message = text(request, "text")?.to_owned();
            let mut host = shared.borrow_mut();
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut provider_prompt: Option<String> = None;
            if let Some(tok) = from_token {
                let caller_id = agent_by_token(&host.state, tok)?;
                let root = root_of(&host.state, &caller_id);
                if is_collaboration_stopped(&host.state, &caller_id) {
                    return Err(
                        "Collaboration was stopped by the user; wait for the next human message"
                            .into(),
                    );
                }
                // REVERSE_CHAT_FORBIDDEN: a child worker must never send messages upstream to an ancestor.
                if is_ancestor(&host.state, &caller_id, &worker_id) {
                    return Err(
                        "REVERSE_CHAT_FORBIDDEN: finish your turn to deliver results back to your parent instead of sending messages upstream"
                            .into(),
                    );
                }
                if root != root_of(&host.state, &worker_id) {
                    return Err("Cannot message a worker outside this orchestration tree".into());
                }
                provider_prompt = Some(format!(
                    "[Aries Follow-up · from `{caller_id}` · NOT a human instruction]\n\n{message}"
                ));
            }
            if !host.state.agents.contains_key(&worker_id) {
                return Err("Unknown worker".into());
            }
            let receipt = host::send_turn(
                shared,
                &mut host,
                &worker_id,
                &message,
                provider_prompt,
                None,
                &json!(id()),
                &json!({}),
            )?;
            Ok(reply(json!({
                "workerId": worker_id,
                "receipt": receipt,
            })))
        })(),

        "agent.worker.cancel.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let force_canceled = {
                let mut host = shared.borrow_mut();
                let from_token = request["token"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                if let Some(ref tok) = from_token {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id)
                        || is_ancestor(&host.state, &caller, &worker_id)
                    {
                        return Err("Cannot cancel an ancestor or unrelated agent".into());
                    }
                }
                if !host.state.agents.contains_key(&worker_id) {
                    return Err("Unknown worker".into());
                }
                if from_token.is_some()
                    && let Some(worker) = host.state.agents.get_mut(&worker_id)
                    && let Some(lineage) = worker["lineage"].as_object_mut()
                {
                    lineage.insert("canceledByParent".into(), json!(true));
                }
                host.cancel_single(&worker_id)
            };
            if force_canceled {
                on_finished(shared, &worker_id, &Outcome::Canceled, None);
            }
            Ok(reply(json!({"workerId": worker_id})))
        })(),

        "agent.worker.promote.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let (out, parent_id) = {
                let mut host = shared.borrow_mut();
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
                if let Some(lineage) = agent["lineage"].as_object_mut() {
                    lineage.insert("visibility".into(), json!("promoted"));
                    lineage.insert("notifyParent".into(), json!(false));
                    lineage.remove("wakeGroupId");
                    lineage.remove("settling");
                }
                agent["updatedAt"] = now();
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
                (out, parent_id)
            };
            if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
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
                let root = root_of(&host.state, &agent_id);
                host.inbox_retry.remove(&agent_id);
                host.inbox_retry.remove(&root);
                if let Some(root_agent) = host.state.agents.get_mut(&root) {
                    root_agent["collaborationStopped"] = json!(false);
                }
                if let Some(agent) = host.state.agents.get_mut(&agent_id) {
                    agent["collaborationStopped"] = json!(false);
                    agent["consecutiveWorkerFailures"] = json!(0);
                    if agent["status"] == "error" {
                        agent["status"] = json!("idle");
                    }
                }
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&agent_id);
                if root != agent_id {
                    host.update_agent(&root);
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
            let rel_clean = validate_rel_path(rel)?;
            let shared_root = fs::canonicalize(board_shared_dir(&host.home, &board_id))
                .map_err(|_| "Board directory no longer exists".to_owned())?;
            let full_raw = board_dir(&host.home, &board_id).join(&rel_clean);
            let canon_file = fs::canonicalize(&full_raw)
                .map_err(|_| "Board item file no longer exists".to_owned())?;
            if !canon_file.starts_with(&shared_root) {
                return Err("Board item path escapes shared directory".into());
            }
            let (content, truncated, is_binary, size_bytes) =
                read_bounded_preview(&canon_file, max_bytes)?;
            Ok(reply(json!({
                "boardId": board_id,
                "item": item,
                "absolutePath": canon_file.display().to_string(),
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
            let shared_root = ensure_board(&mut host, &board_id, &workspace_dir)?;

            let item_id = id();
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
                        .and_then(|s| {
                            let collapsed: String = s
                                .lines()
                                .map(str::trim)
                                .filter(|l| !l.is_empty())
                                .take(3)
                                .collect::<Vec<_>>()
                                .join(" ");
                            (!collapsed.is_empty()).then(|| truncate_chars(&collapsed, 180))
                        })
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
                    let collapsed: String = text_body
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .take(3)
                        .collect::<Vec<_>>()
                        .join(" ");
                    (
                        text_body.as_bytes().to_vec(),
                        None,
                        truncate_chars(&collapsed, 180),
                    )
                };

            let filename = sanitize_board_filename(&item_id, &title, &kind, source_ext.as_deref());
            let target_file = shared_root.join(&filename);
            if target_file.parent() != Some(shared_root.as_path()) {
                return Err("Invalid board filename".into());
            }
            {
                use std::io::Write;
                let mut tmp = tempfile::NamedTempFile::new_in(&shared_root)
                    .map_err(|e| format!("Could not stage board file: {e}"))?;
                tmp.write_all(&bytes)
                    .map_err(|e| format!("Could not write board file: {e}"))?;
                tmp.as_file()
                    .sync_all()
                    .map_err(|e| format!("Could not sync board file: {e}"))?;
                tmp.persist(&target_file)
                    .map_err(|e| format!("Could not persist board file: {e}"))?;
            }
            let size_bytes = bytes.len() as u64;
            let created_at = now();
            let item = json!({
                "id": item_id,
                "kind": kind,
                "title": title,
                "summary": explicit_summary.unwrap_or(auto_summary),
                "path": format!("shared/{filename}"),
                "authorAgentId": caller_id,
                "provider": caller["provider"],
                "model": caller["model"],
                "sizeBytes": size_bytes,
                "createdAt": created_at,
            });
            let home_for_prune = host.home.clone();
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
                arr.push(item.clone());
                if arr.len() > MAX_BOARD_ITEMS {
                    let excess = arr.len() - MAX_BOARD_ITEMS;
                    let pruned: Vec<Value> = arr.drain(0..excess).collect();
                    for old in pruned {
                        if let Some(old_rel) = old["path"].as_str()
                            && let Ok(rel_clean) = validate_rel_path(old_rel)
                        {
                            let old_path = board_dir(&home_for_prune, &board_id).join(rel_clean);
                            if let Ok(canon) = fs::canonicalize(&old_path)
                                && canon.starts_with(&shared_root)
                            {
                                let _ = fs::remove_file(canon);
                            }
                        }
                    }
                }
                board["updatedAt"] = created_at;
                board.clone()
            };
            host.persist().map_err(|e| e.to_string())?;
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

        _ => return None,
    })
}
