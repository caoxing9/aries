use super::board::{
    copy_isolated_dir_artifacts, ensure_board, list_all_run_dir_relative_paths_checked,
    merge_applied_paths, read_bounded_preview, remove_review_diff_artifact, scan_run_dir_artifacts,
    validate_rel_path,
};
use super::context::{
    SpawnContextAttachment, build_side_context_brief, format_review_diff_context,
    normalize_isolation, parse_spawn_context, read_attached_board_item, read_attached_context_file,
};
use super::lifecycle::{SpawnReservation, can_manage_mention};
use super::router::{agent_route_or_default, resolve_target_or_route_with_quota};
use super::tree::count_automation_run_workers;
use super::*;

/// Async orchestration requests (those that may run git commands off the Host borrow).
pub(crate) async fn handle_async(
    shared: &Shared,
    request: &Value,
) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.handoff.prepare.request" => async {
            let agent_id = text(request, "agentId")?.to_owned();
            let cwd = {
                let host = shared.borrow();
                host.state
                    .agents
                    .get(&agent_id)
                    .ok_or("Unknown agent")?["cwd"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            };
            let excerpt = if cwd.is_empty() {
                None
            } else {
                git::uncommitted_diff_excerpt(&cwd, 2400).await
            };
            let mut host = shared.borrow_mut();
            let prepared = build_handoff_brief(
                &mut host,
                &agent_id,
                excerpt.as_deref(),
                HANDOFF_BUDGET_CHARS,
            )?;
            Ok(reply(prepared))
        }
        .await,

        "agent.handoff.request" => async {
            let agent_id = text(request, "agentId")?.to_owned();
            let target_provider = text(request, "provider")?.to_owned();
            let handoff_mode = request["mode"].as_str().unwrap_or("in_place");
            let requested_model = request["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let requested_thinking = request["thinkingOptionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let requested_mode = request["modeId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let initial_prompt = request["initialPrompt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            let (cwd, need_brief) = {
                let host = shared.borrow();
                let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
                if handoff_mode == "in_place"
                    && (matches!(record["status"].as_str(), Some("running" | "initializing"))
                        || record.pointer("/lineage/settling").and_then(Value::as_bool)
                            == Some(true))
                {
                    return Err("The agent is working: stop it first".into());
                }
                let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
                let need = request["brief"]
                    .as_str()
                    .map(str::trim)
                    .is_none_or(str::is_empty);
                (cwd, need)
            };

            let auto_brief = if need_brief {
                let excerpt = if cwd.is_empty() {
                    None
                } else {
                    git::uncommitted_diff_excerpt(&cwd, 2000).await
                };
                let mut host = shared.borrow_mut();
                build_handoff_brief(&mut host, &agent_id, excerpt.as_deref(), HANDOFF_BUDGET_CHARS)?
                    ["brief"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            } else {
                truncate_chars(
                    request["brief"].as_str().unwrap_or_default().trim(),
                    HANDOFF_BUDGET_CHARS,
                )
            };

            let mut host = shared.borrow_mut();
            let config =
                crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][&target_provider];
            if settings["enabled"] == false {
                return Err("Target provider is disabled".into());
            }
            let target_family = provider::family(&target_provider, settings)
                .ok_or("Unknown target provider")?;
            let target_model = requested_model.or_else(|| {
                resolve_target(&config, &target_provider)
                    .ok()
                    .and_then(|(_, _, m)| m)
            });
            let source_rank = host
                .state
                .agents
                .get(&agent_id)
                .map(|src| {
                    let src_prov = src["provider"].as_str().unwrap_or("claude");
                    let src_fam =
                        provider::family(src_prov, &config["providers"][src_prov]).unwrap_or("claude");
                    let src_mode = src["currentModeId"].as_str().unwrap_or("default");
                    provider::mode_rank(src_fam, src_mode)
                })
                .unwrap_or(1);
            let target_mode = match requested_mode.as_deref() {
                Some(wanted) => provider::mode(target_family, Some(wanted)),
                None => provider::inherit_handoff_mode(
                    target_family,
                    source_rank,
                    handoff_mode == "new_conversation",
                ),
            };

            if handoff_mode == "new_conversation" {
                let source = host
                    .state
                    .agents
                    .get(&agent_id)
                    .ok_or("Unknown agent")?
                    .clone();
                let workspace_id = source["workspaceId"]
                    .as_str()
                    .ok_or("Source agent has no workspace")?
                    .to_owned();
                let new_id = id();
                let created = now();
                let given_title = request["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                // A name the user chose (here, or for the conversation this
                // one continues) is not the new provider's to replace.
                let title_custom = given_title.is_some() || source["titleCustom"] == true;
                let title = given_title.unwrap_or_else(|| {
                    let base = source["title"].as_str().unwrap_or("Handoff");
                    truncate_chars(base, 72)
                });
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&cwd),
                    &json!({}),
                );
                let mut agent = json!({
                    "id": new_id,
                    "provider": target_provider,
                    "cwd": cwd,
                    "workspaceId": workspace_id,
                    "status": "idle",
                    "model": target_model,
                    "thinkingOptionId": requested_thinking,
                    "labels": {},
                    "currentModeId": target_mode,
                    "availableModes": provider::modes(target_family),
                    "pendingPermissions": [],
                    "title": title,
                    "createdAt": created,
                    "updatedAt": created,
                    "lineage": {
                        "parentAgentId": agent_id,
                        "rootAgentId": root_of(&host.state, &agent_id),
                        "role": "handoff",
                        "visibility": "promoted",
                        "isolation": "shared-rw",
                        "depth": depth_of(&host.state, &agent_id),
                        "notifyParent": false,
                    }
                });
                if title_custom {
                    agent["titleCustom"] = json!(true);
                }
                if !features.is_empty() {
                    agent["features"] = Value::Array(features);
                }
                let handoff_item = json!({
                    "type": "handoff",
                    "fromProvider": source["provider"],
                    "fromModel": source["model"],
                    "toProvider": target_provider,
                    "toModel": target_model,
                    "summary": auto_brief,
                    "sourceAgentId": agent_id,
                    "at": now(),
                });
                let handoff_context = format!(
                    "[Handoff context from {} ({})]\n{}\n[End handoff context]",
                    source["provider"].as_str().unwrap_or("previous agent"),
                    source["model"].as_str().unwrap_or_default(),
                    auto_brief
                );
                if initial_prompt.is_none() {
                    agent["pendingHandoff"] = json!(handoff_context.clone());
                }
                crate::orchestration::execution::ensure(&mut agent);
                host.state.agents.insert(new_id.clone(), agent);
                host.append(&new_id, handoff_item)?;
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&new_id);
                if let Some(prompt) = initial_prompt {
                    let full = format!("{handoff_context}\n\n{prompt}");
                    host::send_turn(
                        shared,
                        &mut host,
                        &new_id,
                        &prompt,
                        Some(full),
                        None,
                        &json!(id()),
                        &json!({}),
                    )?;
                }
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&new_id]);
                Ok(reply(json!({"agent": out, "mode": "new_conversation"})))
            } else {
                // Seamless in-place provider segment switch! Re-verify idle after `.await`.
                let (from_provider, from_model, old_session) = {
                    let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
                    if matches!(record["status"].as_str(), Some("running" | "initializing"))
                        || record.pointer("/lineage/settling").and_then(Value::as_bool)
                            == Some(true)
                    {
                        return Err("The agent is working: stop it first".into());
                    }
                    (
                        record["provider"].as_str().unwrap_or_default().to_owned(),
                        record["model"].clone(),
                        record
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    )
                };
                // Drop live process of outgoing provider.
                host.drop_session(&agent_id);
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&cwd),
                    &json!({}),
                );
                let handoff_context = format!(
                    "[In-place handoff from {} ({})]\n{}\n[End handoff context]",
                    from_provider,
                    from_model.as_str().unwrap_or_default(),
                    auto_brief
                );
                {
                    let home = host.home.clone();
                    let record = host.state.agents.get_mut(&agent_id).ok_or("Unknown agent")?;
                    let segment = json!({
                        "provider": from_provider,
                        "model": from_model,
                        "sessionId": old_session,
                        "endedAt": now(),
                        "summary": truncate_chars(&auto_brief, 600),
                    });
                    match record["segments"].as_array_mut() {
                        Some(list) => list.push(segment),
                        None => record["segments"] = json!([segment]),
                    }
                    record["provider"] = json!(target_provider);
                    if let Some(fields) = record.as_object_mut() {
                        fields.remove("reviewScope");
                    }
                    record["model"] = json!(target_model);
                    record["thinkingOptionId"] = json!(requested_thinking);
                    record["currentModeId"] = json!(target_mode);
                    record["availableModes"] = provider::modes(target_family);
                    record["persistence"] = Value::Null;
                    record["promptSuggestion"] = Value::Null;
                    let _ = crate::habits::clear_for_agent(&home, &agent_id, record);
                    record["featureValues"] = json!({});
                    crate::limits::forget(record);
                    if !features.is_empty() {
                        record["features"] = Value::Array(features);
                    } else if let Some(obj) = record.as_object_mut() {
                        obj.remove("features");
                    }
                    record["updatedAt"] = now();
                    if initial_prompt.is_none() {
                        record["pendingHandoff"] = json!(handoff_context.clone());
                    }
                }
                host.append(
                    &agent_id,
                    json!({
                        "type": "handoff",
                        "fromProvider": from_provider,
                        "fromModel": from_model,
                        "toProvider": target_provider,
                        "toModel": target_model,
                        "summary": auto_brief,
                        "at": now(),
                    }),
                )?;
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&agent_id);
                if let Some(prompt) = initial_prompt {
                    let full = format!("{handoff_context}\n\n{prompt}");
                    host::send_turn(
                        shared,
                        &mut host,
                        &agent_id,
                        &prompt,
                        Some(full),
                        None,
                        &json!(id()),
                        &json!({}),
                    )?;
                }
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&agent_id]);
                Ok(reply(json!({"agent": out, "mode": "in_place"})))
            }
        }
        .await,

        "agent.worker.spawn.request" | "agent.worker.mention.request" => async {
            let mention = kind == "agent.worker.mention.request";
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let prompt = text(request, "prompt")?.to_owned();
            let role = request["role"]
                .as_str()
                .map(str::trim)
                .filter(|s| matches!(*s, "worker" | "reviewer" | "side" | "compare"))
                .unwrap_or("worker")
                .to_owned();
            let raw_isolation = request["isolation"].as_str().map(str::to_owned);
            let wake_group = request["wakeGroupId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let label = request["label"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let timeout_secs = request["timeoutSecs"].as_u64();
            let context_spec = parse_spawn_context(&request["context"])?;
            // Agent-initiated delegations (`token` present) always default to waking their
            // parent regardless of role (`worker` OR `reviewer`), while UI callers pass
            // `notifyParent` explicitly (`true` for delegated workers, `false` for `/btw` & Review).
            let notify_parent = request["notifyParent"]
                .as_bool()
                .unwrap_or(from_token.is_some() || role == "worker");
            let mention_task = if mention {
                if !request["token"].is_null()
                    || role != "worker"
                    || !notify_parent
                    || !request["route"].is_null()
                    || !matches!(raw_isolation.as_deref(), Some("shared-readonly" | "isolated"))
                {
                    return Err("Invalid user mention request".into());
                }
                host::check_input(request)?;
                for key in ["images", "attachments"] {
                    if !request[key].is_null() && !request[key].is_array() {
                        return Err(format!("Invalid {key}"));
                    }
                }
                for image in request["images"].as_array().into_iter().flatten() {
                    let (_, _, data) = provider::image(image).map_err(|error| error.to_string())?;
                    if data.is_empty()
                        || base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data).is_err()
                    {
                        return Err("Invalid image data".into());
                    }
                }
                Some(truncate_chars(text(request, "task")?, 2000))
            } else {
                None
            };

            // Step 1: validate parent, guardrails, target provider/model (or Meta-Router),
            // and validate any context attachments under short Host borrow (fail-fast before worktree creation).
            let (
                home,
                parent_id,
                root_id,
                automation_run_id,
                automation_run_was_running,
                stopped_at_step1,
                mut spawn_reservation,
                parent_cwd,
                workspace_id,
                parent_depth,
                effective_max_depth,
                effective_timeout_secs,
                parent_rank,
                parent_provider,
                parent_session_id,
                target_provider,
                target_family,
                target_model,
                route_reason,
                used_fallback,
                requested_thinking,
                requested_mode,
                resolved_attachments,
            ) = {
                let mut host = shared.borrow_mut();
                let parent_id = match &from_token {
                    Some(tok) => {
                        let caller = agent_by_token(&host.state, tok)?;
                        if let Some(explicit) = request["parentAgentId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            && explicit != caller
                        {
                            return Err(
                                "parentAgentId does not match authenticated agent token".into(),
                            );
                        }
                        caller
                    }
                    None => text(request, "parentAgentId")?.to_owned(),
                };
                let parent = host
                    .state
                    .agents
                    .get(&parent_id)
                    .ok_or("Unknown parent agent")?
                    .clone();
                if !parent["archivedAt"].is_null() {
                    return Err("Parent conversation is archived".into());
                }
                let root_id = root_of(&host.state, &parent_id);
                let automation_run_id = host
                    .state
                    .agents
                    .get(&root_id)
                    .and_then(|r| r.pointer("/labels/aries.run-id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let automation_schedule_id = host
                    .state
                    .agents
                    .get(&root_id)
                    .and_then(|r| r.pointer("/labels/aries.schedule-id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let automation_run_status = crate::schedule::run_status(
                    &host.state,
                    &root_id,
                    automation_run_id.as_deref(),
                );
                let automation_run_was_running =
                    automation_run_status.as_deref() == Some("running");
                let stopped_at_step1 = is_collaboration_stopped(&host.state, &parent_id);
                let parent_depth = depth_of(&host.state, &parent_id);
                let auto_policy = crate::schedule::orchestration_policy_in(
                    Some(&host.home),
                    &host.state,
                    &parent_id,
                );
                let effective_max_depth =
                    auto_policy.map_or(MAX_DEPTH, |p| p.max_depth.min(MAX_DEPTH));
                // Agent-initiated delegations (`from_token.is_some()`) always honor the user's
                // configured `orchestration.workerTimeoutSecs` (or automation policy cap) instead
                // of letting an LLM guess a shorter/custom per-worker `timeoutSecs` that overrides
                // user Settings. Host/UI/direct RPC callers (`from_token.is_none()`) may still pass
                // an explicit per-worker `timeoutSecs`.
                let requested_timeout_secs = if from_token.is_some() {
                    None
                } else {
                    timeout_secs
                };
                let effective_timeout_secs = match auto_policy {
                    Some(policy) => match policy.worker_timeout_secs {
                        Some(0) => requested_timeout_secs,
                        other => {
                            let cap = other
                                .unwrap_or(crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS);
                            match requested_timeout_secs {
                                Some(0) | None => Some(cap),
                                Some(req) => Some(req.min(cap)),
                            }
                        }
                    },
                    None => requested_timeout_secs,
                };
                let reservation_key = (root_id.clone(), automation_run_id.clone());
                if from_token.is_some() {
                    if let Some(policy) = auto_policy
                        && !policy.allow_orchestration
                    {
                        return Err("Orchestration is disabled for this automation".into());
                    }
                    if let Some(ref sid) = automation_schedule_id {
                        let schedule_gone = !host.state.schedules.contains_key(sid);
                        if schedule_gone
                            || matches!(
                                automation_run_status.as_deref(),
                                Some("canceled" | "failed")
                            )
                        {
                            return Err("Automation run is no longer running".into());
                        }
                    }
                    if stopped_at_step1 {
                        return Err(
                            "Collaboration was stopped by the user; wait for the next human message"
                                .into(),
                        );
                    }
                    if parent_depth >= effective_max_depth {
                        let _ = host.append(
                            &parent_id,
                            json!({
                                "type": "notification",
                                "message": format!(
                                    "Delegation stopped: reached maximum causal depth ({effective_max_depth}). Continue directly or start a new turn."
                                )
                            }),
                        );
                        return Err(format!(
                            "Maximum delegation depth ({effective_max_depth}) reached"
                        ));
                    }
                    if let Some(policy) = auto_policy {
                        let existing_workers = count_automation_run_workers(
                            &host.state,
                            &root_id,
                            automation_run_id.as_deref(),
                        );
                        let pending_workers = host
                            .orch
                            .pending_worker_spawns
                            .get(&reservation_key)
                            .copied()
                            .unwrap_or(0);
                        if policy.max_workers == 0
                            || existing_workers.saturating_add(pending_workers) >= policy.max_workers
                        {
                            return Err(format!(
                                "Automation reached maximum worker limit ({})",
                                policy.max_workers
                            ));
                        }
                    }
                    if !can_orchestrate_in(Some(&host.home), &host.state, &parent_id) {
                        return Err(
                            "Orchestration is disabled or not allowed for this agent".into(),
                        );
                    }
                    if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                        >= MAX_CONSECUTIVE_FAILURES
                    {
                        return Err(format!(
                            "Circuit breaker active after {MAX_CONSECUTIVE_FAILURES} consecutive worker failures; user must resume"
                        ));
                    }
                    if let Some(ref g) = wake_group {
                        let group_count = host
                            .state
                            .agents
                            .values()
                            .filter(|a| {
                                a["archivedAt"].is_null()
                                    && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(parent_id.as_str())
                                    && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                                        == Some(g.as_str())
                            })
                            .count();
                        if group_count >= MAX_WORKERS_PER_GROUP {
                            return Err(format!(
                                "Wake group '{g}' already reached limit of {MAX_WORKERS_PER_GROUP} workers"
                            ));
                        }
                    }
                }

                let config =
                    crate::config::read(&host.home).map_err(|e| e.to_string())?;
                if from_token.is_some() && !orchestration_enabled(&config) {
                    return Err("Cross-provider orchestration is disabled in settings".into());
                }
                let parent_prov = parent["provider"].as_str().unwrap_or("claude");
                let raw_to = request["to"]
                    .as_str()
                    .or_else(|| request["provider"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let raw_route = request.get("route").filter(|v| !v.is_null());
                let route_for_resolve =
                    agent_route_or_default(raw_route, raw_to, from_token.is_some());
                let (prov, family, _label, resolved_model, route_reason, used_fallback, _candidates) =
                    resolve_target_or_route_with_quota(
                        &config,
                        Some(parent_prov),
                        raw_to,
                        route_for_resolve.as_ref(),
                        from_token.is_some(),
                        crate::account::cached_quota,
                    )?;
                if mention && (used_fallback || raw_to != Some(prov.as_str())) {
                    return Err("The mentioned provider is not available".into());
                }
                let explicit_model = if used_fallback {
                    // Never leak a failed primary target's explicit `model` onto a fallback provider.
                    resolved_model
                } else {
                    request["model"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or(resolved_model)
                };
                let parent_family =
                    provider::family(parent_prov, &config["providers"][parent_prov])
                        .unwrap_or("claude");
                let parent_mode = parent["currentModeId"].as_str().unwrap_or("default");
                let parent_rank = provider::mode_rank(parent_family, parent_mode);
                if mention {
                    if raw_isolation.as_deref() == Some("shared-readonly") {
                        if provider::capabilities(family)["enforcesReadOnly"] != true {
                            return Err("This model cannot enforce read-only access".into());
                        }
                    } else if parent["lineage"]["isolation"] == "shared-readonly"
                        || provider::mode_rank(family, &provider::mode_for_rank(family, parent_rank)) == 0
                    {
                        return Err("This model is read-only with the current permissions. Request a review or choose a compatible model".into());
                    }
                }
                let parent_session_id = parent
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let cwd = parent["cwd"].as_str().ok_or("Missing parent cwd")?.to_owned();
                let ws_id = parent["workspaceId"]
                    .as_str()
                    .ok_or("Missing parent workspaceId")?
                    .to_owned();

                // Pre-validate & materialize explicit context attachments (messages, files, board items)
                // BEFORE allocating any worktree or isolated run dir so path-traversal rejections leave zero residue.
                let mut resolved_attachments: Vec<String> = Vec::new();
                if let Some(ref ctx) = context_spec {
                    for att in &ctx.attachments {
                        match att {
                            SpawnContextAttachment::Message { text: body, label } => {
                                let header = match label.as_deref() {
                                    Some(lbl) => format!("### Attached Message ({lbl})"),
                                    None => "### Attached Message".to_owned(),
                                };
                                resolved_attachments.push(format!("{header}\n{body}"));
                            }
                            SpawnContextAttachment::File { path } => {
                                resolved_attachments.push(read_attached_context_file(
                                    &host.home,
                                    &root_id,
                                    &cwd,
                                    path,
                                )?);
                            }
                            SpawnContextAttachment::Board { item_id } => {
                                resolved_attachments.push(read_attached_board_item(
                                    &host.home,
                                    &host.state,
                                    &root_id,
                                    item_id,
                                )?);
                            }
                        }
                    }
                }
                let spawn_reservation =
                    SpawnReservation::acquire(shared, &mut host, reservation_key);
                (
                    host.home.clone(),
                    parent_id,
                    root_id,
                    automation_run_id,
                    automation_run_was_running,
                    stopped_at_step1,
                    spawn_reservation,
                    cwd,
                    ws_id,
                    parent_depth,
                    effective_max_depth,
                    effective_timeout_secs,
                    parent_rank,
                    parent_prov.to_owned(),
                    parent_session_id,
                    prov,
                    family,
                    explicit_model,
                    route_reason,
                    used_fallback,
                    if used_fallback {
                        None
                    } else {
                        request["thinkingOptionId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    },
                    if used_fallback {
                        None
                    } else {
                        request["modeId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    },
                    resolved_attachments,
                )
            };

            // Step 2: determine isolation, create worktree if needed, and capture
            // read-only workspace context asynchronously before holding `Host`.
            let from_dirty = request["fromDirty"].as_bool().unwrap_or(true);
            let has_git_head = git::head_sha(&parent_cwd).await.is_some();
            let isolation = normalize_isolation(raw_isolation.as_deref(), &role, has_git_head);
            let worktree = if isolation == "worktree" {
                let wt_label = label.as_deref().unwrap_or(&role);
                Some(
                    git::worktree_for_worker(&home, &parent_cwd, None, wt_label, from_dirty)
                        .await?,
                )
            } else {
                None
            };
            let side_git_snapshot = if context_spec.is_none() && role == "side" {
                git::workspace_snapshot(&parent_cwd, 3_000).await
            } else {
                None
            };
            let wants_review_diff = match &context_spec {
                Some(ctx) => ctx.mode == "diff" || ctx.include_diff,
                None => role == "reviewer",
            };
            let review_diff = if wants_review_diff {
                git::review_diff_context(&parent_cwd, 24_000).await
            } else {
                None
            };

            // Step 3: re-verify parent/run/quota invariants after Step 2 `.await`s,
            // create child Agent with `lineage`, and start its turn.
            // Scope `host` borrow strictly inside this block so no RefMut is ever held across `.await`.
            let mut allocated_run_dir: Option<String> = None;
            let spawn_result: Result<Value, String> = (|| {
                let mut host = shared.borrow_mut();
                let parent_now = host
                    .state
                    .agents
                    .get(&parent_id)
                    .ok_or("Parent conversation no longer exists")?
                    .clone();
                if !parent_now["archivedAt"].is_null() {
                    return Err("Parent conversation is archived".into());
                }
                if mention {
                    let config = crate::config::read(&host.home).map_err(|err| err.to_string())?;
                    let family = provider::family(&parent_provider, &config["providers"][&parent_provider])
                        .ok_or("Unknown parent provider")?;
                    let mode = parent_now["currentModeId"].as_str().unwrap_or("default");
                    if parent_now["provider"] != parent_provider
                        || provider::mode_rank(family, mode) < parent_rank
                    {
                        return Err("Parent provider or permissions changed, please retry".into());
                    }
                }
                if (from_token.is_some() || !stopped_at_step1)
                    && is_collaboration_stopped(&host.state, &parent_id)
                {
                    return Err(
                        "Collaboration was stopped by the user; wait for the next human message"
                            .into(),
                    );
                }
                if automation_run_was_running
                    && !crate::schedule::is_run_running(
                        &host.state,
                        &root_id,
                        automation_run_id.as_deref(),
                    )
                {
                    return Err("Automation run is no longer running".into());
                }
                if from_token.is_some() {
                    let step3_policy = crate::schedule::orchestration_policy_in(
                        Some(&host.home),
                        &host.state,
                        &parent_id,
                    );
                    if let Some(policy) = step3_policy {
                        if !policy.allow_orchestration {
                            return Err("Orchestration is disabled for this automation".into());
                        }
                        if let Some(sid) = host
                            .state
                            .agents
                            .get(&root_id)
                            .and_then(|r| r.pointer("/labels/aries.schedule-id"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            let status = crate::schedule::run_status(
                                &host.state,
                                &root_id,
                                automation_run_id.as_deref(),
                            );
                            if !host.state.schedules.contains_key(sid)
                                || matches!(status.as_deref(), Some("canceled" | "failed"))
                            {
                                return Err("Automation run is no longer running".into());
                            }
                        }
                        let existing_workers = count_automation_run_workers(
                            &host.state,
                            &root_id,
                            automation_run_id.as_deref(),
                        );
                        if policy.max_workers == 0 || existing_workers >= policy.max_workers {
                            return Err(format!(
                                "Automation reached maximum worker limit ({})",
                                policy.max_workers
                            ));
                        }
                    }
                    if parent_now["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                        >= MAX_CONSECUTIVE_FAILURES
                    {
                        return Err(format!(
                            "Circuit breaker active after {MAX_CONSECUTIVE_FAILURES} consecutive worker failures; user must resume"
                        ));
                    }
                    if let Some(ref g) = wake_group {
                        let group_count = host
                            .state
                            .agents
                            .values()
                            .filter(|a| {
                                a["archivedAt"].is_null()
                                    && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(parent_id.as_str())
                                    && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                                        == Some(g.as_str())
                            })
                            .count();
                        if group_count >= MAX_WORKERS_PER_GROUP {
                            return Err(format!(
                                "Wake group '{g}' already reached limit of {MAX_WORKERS_PER_GROUP} workers"
                            ));
                        }
                    }
                }
                let worker_id = id();
                // Lazily initialize the shared collaboration board on cross-provider
                // collaboration, agent-initiated delegation, or non-git `isolated-dir`.
                let should_init_board = isolation == "isolated-dir"
                    || target_provider != parent_provider
                    || from_token.is_some();
                let board_shared = if should_init_board {
                    let root_ws = host
                        .state
                        .agents
                        .get(&root_id)
                        .and_then(|a| a["cwd"].as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&parent_cwd)
                        .to_owned();
                    Some(
                        ensure_board(&mut host, &root_id, &root_ws)?
                            .display()
                            .to_string(),
                    )
                } else {
                    board_shared_dir_if_exists(&host.home, &host.state, &parent_id)
                };

                let isolated_run_dir = if isolation == "isolated-dir" {
                    let run_path = board_runs_dir(&host.home, &root_id).join(&worker_id);
                    fs::create_dir_all(&run_path)
                        .map_err(|e| format!("Could not create isolated run directory: {e}"))?;
                    let canon = fs::canonicalize(&run_path).unwrap_or(run_path);
                    let dir_str = canon.display().to_string();
                    allocated_run_dir = Some(dir_str.clone());
                    Some(dir_str)
                } else {
                    None
                };

                let child_cwd = worktree
                    .as_ref()
                    .and_then(|w| w["path"].as_str())
                    .or(isolated_run_dir.as_deref())
                    .unwrap_or(&parent_cwd)
                    .to_owned();
                let is_isolated_writer = matches!(isolation, "worktree" | "isolated-dir");
                let child_mode = if isolation == "shared-readonly" {
                    provider::read_only_mode(target_family).to_owned()
                } else if mention {
                    provider::mode_for_rank(target_family, parent_rank)
                } else if is_isolated_writer {
                    if from_token.is_some() {
                        let ceiling = if parent_rank >= 1 {
                            parent_rank.max(2)
                        } else {
                            0
                        };
                        match requested_mode.as_deref() {
                            Some(wanted) => provider::cap_mode(target_family, Some(wanted), ceiling),
                            None => provider::worktree_mode_for_parent(
                                target_family,
                                parent_rank,
                                false,
                            ),
                        }
                    } else {
                        match requested_mode.as_deref() {
                            Some(wanted) => provider::mode(target_family, Some(wanted)),
                            None => provider::worktree_mode_for_parent(
                                target_family,
                                parent_rank,
                                true,
                            ),
                        }
                    }
                } else if from_token.is_some() {
                    match requested_mode.as_deref() {
                        Some(wanted) => provider::cap_mode(target_family, Some(wanted), parent_rank),
                        None => provider::mode_for_rank(target_family, parent_rank),
                    }
                } else {
                    match requested_mode.as_deref() {
                        Some(wanted) => provider::mode(target_family, Some(wanted)),
                        None => provider::worktree_mode_for_parent(
                            target_family,
                            parent_rank,
                            true,
                        ),
                    }
                };

                let created = now();
                let child_depth = parent_depth.saturating_add(1);
                let title = label
                    .clone()
                    .unwrap_or_else(|| truncate_chars(&prompt, 64));
                let inherited_feature_values = if target_provider == parent_provider {
                    host.state
                        .agents
                        .get(&parent_id)
                        .and_then(|p| p.get("featureValues"))
                        .filter(|v| v.is_object())
                        .cloned()
                        .unwrap_or_else(|| json!({}))
                } else {
                    json!({})
                };
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&child_cwd),
                    &inherited_feature_values,
                );
                let managed_mention = mention
                    && notify_parent
                    && is_isolated_writer
                    && can_manage_mention(&host, &parent_id);
                let managed_by = if from_token.is_some() || managed_mention { "agent" } else { "user" };
                let mut lineage = json!({
                    "parentAgentId": parent_id,
                    "rootAgentId": root_id,
                    "role": role,
                    "visibility": "supervised",
                    "isolation": isolation,
                    "managedBy": managed_by,
                    "depth": child_depth,
                    "label": label,
                    "wakeGroupId": wake_group,
                    "notifyParent": notify_parent,
                });
                if let Some(task) = mention_task {
                    lineage["userMention"] = json!(true);
                    lineage["mentionTask"] = json!(task);
                }
                if let Some(ref run_id) = automation_run_id {
                    lineage["automationRunId"] = json!(run_id);
                }
                if let Some(secs) = effective_timeout_secs {
                    lineage["timeoutSecs"] = json!(secs);
                }
                if let Some(ref reason) = route_reason {
                    lineage["routeReason"] = json!(reason);
                }
                if let Some(wt) = &worktree {
                    lineage["worktreeDir"] = wt["path"].clone();
                    lineage["workspaceDir"] = json!(parent_cwd);
                    if !wt["gitDir"].is_null() {
                        lineage["worktreeGitDir"] = wt["gitDir"].clone();
                    }
                    lineage["worktreeBranch"] = wt["branch"].clone();
                    lineage["baseSha"] = wt["baseSha"].clone();
                    lineage["repoRoot"] = wt["repoRoot"].clone();
                    if wt["fromDirty"] == true {
                        lineage["fromDirty"] = json!(true);
                    }
                    if wt.pointer("/setupResult/ok") == Some(&json!(false))
                        && let Some(warn) = wt.pointer("/setupResult/warning").and_then(Value::as_str)
                    {
                        lineage["setupWarning"] = json!(warn);
                    }
                }
                if let Some(ref run_dir) = isolated_run_dir {
                    lineage["runDir"] = json!(run_dir);
                    lineage["workspaceDir"] = json!(parent_cwd);
                }
                let fork_from = if context_spec.is_none()
                    && role == "side"
                    && target_provider == parent_provider
                {
                    parent_session_id.clone()
                } else {
                    None
                };
                let mut review_diff_dir: Option<String> = None;
                let fork_fallback_context = if let Some(ref ctx) = context_spec {
                    let mut sections: Vec<String> = Vec::new();
                    if ctx.mode == "brief"
                        && let Ok(prepared) =
                            build_handoff_brief(&mut host, &parent_id, None, 8_000)
                        && let Some(brief) = prepared["brief"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    {
                        sections.push(format!(
                            "[Aries Parent Conversation Brief]\n{brief}\n[End brief]"
                        ));
                    }
                    if !resolved_attachments.is_empty() {
                        sections.push(format!(
                            "[Aries Attached Context]\n{}\n[End attached context]",
                            resolved_attachments.join("\n\n")
                        ));
                    }
                    if (ctx.mode == "diff" || ctx.include_diff)
                        && let Some(diff) = review_diff.as_ref()
                    {
                        sections.push(format_review_diff_context(
                            &host.home,
                            &worker_id,
                            &child_cwd,
                            diff,
                            &mut review_diff_dir,
                        ));
                    }
                    if sections.is_empty() {
                        None
                    } else {
                        Some(truncate_chars(
                            &sections.join("\n\n"),
                            MAX_CONTEXT_TOTAL_CHARS,
                        ))
                    }
                } else if role == "side" {
                    build_side_context_brief(
                        &mut host,
                        &parent_id,
                        side_git_snapshot.as_deref(),
                        8_000,
                    )
                    .map(|brief| {
                        format!(
                            "[Aries Side Chat · Parent Conversation Context]\n{brief}\n[End parent context]"
                        )
                    })
                } else if role == "reviewer" {
                    review_diff.as_ref().map(|diff| {
                        format_review_diff_context(
                            &host.home,
                            &worker_id,
                            &child_cwd,
                            diff,
                            &mut review_diff_dir,
                        )
                    })
                } else {
                    None
                };
                let worker_instructions = if role == "side" {
                    Some(format!(
                        "You are in a READ-ONLY side chat in `{child_cwd}`. Answer directly and concisely from the parent conversation context and workspace snapshot first. If you need to inspect workspace files, prefer file read/search tools rather than running shell commands. Do NOT modify files, enter plan mode, or call ExitPlanMode."
                    ))
                } else if role == "reviewer" {
                    Some(format!(
                        "You are running a READ-ONLY review in `{child_cwd}`. Inspect the provided context and use file read/search tools as needed without modifying files. Do NOT enter plan mode or call ExitPlanMode; reply directly with concrete findings."
                    ))
                } else if let Some(ref run_dir) = isolated_run_dir {
                    let board_note = board_shared
                        .as_deref()
                        .map(|s| {
                            format!(
                                " Shared collaboration board artifacts are readable at `{s}`, and you can publish durable notes/files via `aries_orch` (`action: \"board\", op: \"publish\"`) or `aries board publish`."
                            )
                        })
                        .unwrap_or_default();
                    Some(format!(
                        "You are running in an ISOLATED output directory (`{run_dir}`, your current working directory). Write all new or modified files, reports, notes, scripts, or data inside `{run_dir}`. The main workspace is readable (READ-ONLY) at `{parent_cwd}` — inspect files there freely, but do NOT modify files inside `{parent_cwd}`.{board_note}"
                    ))
                } else if isolation == "shared-rw" {
                    // No writer lock: several shared workers (and the parent) may run in this
                    // folder at once, like every other agent that works in a plain directory.
                    Some(format!(
                        "You are working directly in the shared workspace `{child_cwd}`. The parent conversation and other workers may be changing files here at the same time: touch only the files your task needs, and do not revert, reformat or delete changes you did not make."
                    ))
                } else {
                    None
                };

                let mut extra_dirs: Vec<String> = Vec::new();
                let mut push_extra = |dir: &str| {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty()
                        && trimmed != child_cwd.trim()
                        && !extra_dirs.iter().any(|existing| existing == trimmed)
                    {
                        extra_dirs.push(trimmed.to_owned());
                    }
                };
                if isolated_run_dir.is_some() {
                    push_extra(&parent_cwd);
                }
                if let Some(ref dir) = review_diff_dir {
                    push_extra(dir);
                }
                if let Some(ref shared_dir) = board_shared {
                    push_extra(shared_dir);
                }

                let effective_thinking = requested_thinking.or_else(|| {
                    let cfg = crate::config::read(&host.home).ok()?;
                    let pcfg = &cfg["providers"][&target_provider];
                    let configured_model = pcfg["defaultModel"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if configured_model.is_some()
                        && configured_model != target_model.as_deref()
                    {
                        return None;
                    }
                    pcfg["defaultThinking"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                });
                let mut child = json!({
                    "id": worker_id,
                    "provider": target_provider,
                    "cwd": child_cwd,
                    "workspaceId": workspace_id,
                    "parentAgentId": parent_id,
                    "status": "idle",
                    "model": target_model,
                    "thinkingOptionId": effective_thinking,
                    "labels": {},
                    "currentModeId": child_mode,
                    "availableModes": provider::modes(target_family),
                    "pendingPermissions": [],
                    "title": title,
                    "titleCustom": label.is_some(),
                    "createdAt": created,
                    "updatedAt": created,
                    "lineage": lineage,
                });
                if inherited_feature_values
                    .as_object()
                    .is_some_and(|map| !map.is_empty())
                {
                    child["featureValues"] = inherited_feature_values;
                }
                if !features.is_empty() {
                    child["features"] = Value::Array(features);
                }
                if !extra_dirs.is_empty() {
                    child["additionalDirectories"] = json!(extra_dirs);
                }
                if let Some(ref parent_sid) = fork_from {
                    child["forkFrom"] = json!(parent_sid);
                }
                if let Some(ref fallback) = fork_fallback_context {
                    child["forkFallbackContext"] = json!(fallback);
                }
                if role == "reviewer" && wants_review_diff {
                    child["reviewScope"] = json!(review_diff.as_ref().map_or(&[][..], |diff| diff.scope.as_slice()));
                }
                if let Some(ref instructions) = worker_instructions {
                    child["workerInstructions"] = json!(instructions);
                }
                crate::orchestration::execution::ensure(&mut child);
                host.state.agents.insert(worker_id.clone(), child);
                spawn_reservation.release_with(&mut host);
                if let Err(err) = host.persist() {
                    host.state.agents.remove(&worker_id);
                    return Err(err.to_string());
                }
                host.update_agent(&worker_id);

                // Wrap delegated prompts with non-human provenance + read-only/isolated reminder when applicable.
                let provider_prompt = if from_token.is_some() {
                    let iso_note = if isolation == "shared-readonly" {
                        " You are running in READ-ONLY mode in the shared workspace: inspect files/diffs only and DO NOT modify files.".to_owned()
                    } else if let Some(ref run_dir) = isolated_run_dir {
                        format!(
                            " You are running in an isolated output directory (`{run_dir}`); read workspace files from `{parent_cwd}` (read-only) and write your outputs inside `{run_dir}`."
                        )
                    } else {
                        String::new()
                    };
                    format!(
                        "[Aries Delegated Task · from parent `{parent_id}` · role `{role}` · isolation `{isolation}`]{iso_note}\n\
                         When finished, summarize your concrete findings/changes clearly in your final reply. \
                         Do NOT call `aries_orch` `send` or `aries worker send` back to your parent.\n\n{prompt}"
                    )
                } else if role == "side" && fork_from.is_some() {
                    // When natively forking (e.g. Claude `--fork-session`), we keep the parent's
                    // system prompt untouched for prompt-cache hits, so carry a concise turn-level
                    // read-only cue in the forked side question.
                    format!(
                        "[Aries Side Question · READ-ONLY]\n\
                         Answer concisely from this conversation's context without modifying files or calling ExitPlanMode.\n\n{prompt}"
                    )
                } else {
                    prompt.clone()
                };

                let input = if mention {
                    json!({"images": request["images"], "attachments": request["attachments"]})
                } else {
                    json!({})
                };
                let turn_result = host::send_turn(
                    shared,
                    &mut host,
                    &worker_id,
                    &prompt,
                    Some(provider_prompt),
                    None,
                    &json!(id()),
                    &input,
                );
                let turn_receipt = match turn_result {
                    Ok(receipt) => receipt,
                    Err(err) => {
                        host.state.agents.remove(&worker_id);
                        host.drop_session(&worker_id);
                        remove_review_diff_artifact(&host.home, &worker_id);
                        let _ = host.persist();
                        host.publish(
                            "agent_update",
                            json!({"kind": "remove", "agentId": worker_id}),
                        );
                        return Err(err);
                    }
                };
                let target_message_id = turn_receipt["messageId"].as_str();
                if role == "reviewer"
                    && let Some(diff) = review_diff
                    && let Some(message) = target_message_id
                {
                    followup::remember(&mut host, &worker_id, message.to_owned(), diff.patch);
                }
                let requested_op_id = request["operationId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let op_id = operation::create_operation(
                    &mut host.state,
                    requested_op_id,
                    if mention {
                        operation::OperationKind::Mention
                    } else {
                        operation::OperationKind::Delegate
                    },
                    &parent_id,
                    &worker_id,
                    target_message_id,
                    operation::DeliveryKind::Dispatched,
                    None,
                    notify_parent,
                    wake_group.as_deref(),
                );
                let _ = host.persist();
                host.update_agent(&parent_id);
                if root_id != parent_id {
                    host.update_agent(&root_id);
                }
                let enriched =
                    host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
                let pending_inbox = if from_token.is_some() {
                    host.state
                        .inbox
                        .get(&parent_id)
                        .map(|q| inbox::pending_inbox_preview(q))
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let mut out = json!({
                    "workerId": worker_id,
                    "operationId": op_id,
                    "delivery": operation::DeliveryKind::Dispatched.as_str(),
                    "notifyParent": notify_parent,
                    "next": operation::delegate_next_hint(notify_parent, wake_group.as_deref()),
                    "agent": enriched,
                    "isolation": isolation,
                    "remainingDepth": effective_max_depth.saturating_sub(child_depth),
                });
                if let Some(ref reason) = route_reason {
                    out["routeReason"] = json!(reason);
                }
                if used_fallback {
                    out["usedFallback"] = json!(true);
                }
                if !pending_inbox.is_empty() {
                    out["pendingInbox"] = json!(pending_inbox);
                }
                Ok(out)
            })();
            drop(spawn_reservation);

            match spawn_result {
                Ok(body) => Ok(reply(body)),
                Err(err) => {
                    if let Some(wt) = &worktree
                        && let (Some(root), Some(dir)) =
                            (wt["repoRoot"].as_str(), wt["path"].as_str())
                    {
                        let _ = git::remove_worker_worktree(root, dir, true).await;
                        if let Some(branch) = wt["branch"].as_str() {
                            let _ = git::delete_worker_branch(root, branch).await;
                        }
                    }
                    if let Some(run_dir) = allocated_run_dir {
                        remove_isolated_run_dir_async(&home, &run_dir).await;
                    }
                    Err(err)
                }
            }
        }
        .await,

        "agent.worker.send.request" => followup::send(shared, request).await.map(reply),

        "agent.worker.wait.request" => async {
            struct WaiterGuard {
                shared: Shared,
                caller_id: String,
                active: bool,
            }
            impl WaiterGuard {
                fn acquire(shared: &Shared, host: &mut Host, caller_id: String) -> Self {
                    *host
                        .orch
                        .active_waiters
                        .entry(caller_id.clone())
                        .or_insert(0) += 1;
                    Self {
                        shared: shared.clone(),
                        caller_id,
                        active: true,
                    }
                }

                fn release(&mut self) {
                    if !self.active {
                        return;
                    }
                    self.active = false;
                    if let Ok(mut host) = self.shared.try_borrow_mut()
                        && let Some(count) = host.orch.active_waiters.get_mut(&self.caller_id)
                    {
                        if *count <= 1 {
                            host.orch.active_waiters.remove(&self.caller_id);
                        } else {
                            *count -= 1;
                        }
                    }
                }
            }
            impl Drop for WaiterGuard {
                fn drop(&mut self) {
                    self.release();
                }
            }

            let wake_group = request["wakeGroupId"]
                .as_str()
                .or_else(|| request["group"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let wait_all = request["all"].as_bool().unwrap_or(true);
            let timeout_secs = request["timeoutSecs"].as_u64().unwrap_or(120).clamp(1, 300);
            let mut explicit_ids: Vec<String> = Vec::new();
            if let Some(single) = request["workerId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                explicit_ids.push(single.to_owned());
            }
            if let Some(arr) = request["workerIds"].as_array() {
                for item in arr {
                    if let Some(wid) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
                        && !explicit_ids.iter().any(|existing| existing == wid)
                    {
                        explicit_ids.push(wid.to_owned());
                    }
                }
            }

            let (caller, target_ids, early_empty, waiter_guard_opt, notify_opt) = {
                let mut host = shared.borrow_mut();
                let from_token = request["token"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let caller = match from_token {
                    Some(tok) => {
                        let cid = agent_by_token(&host.state, &tok)?;
                        if let Some(explicit_parent) = request["parentAgentId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            && explicit_parent != cid
                        {
                            return Err(
                                "parentAgentId does not match authenticated agent token".into(),
                            );
                        }
                        cid
                    }
                    None => {
                        let pid = text(request, "parentAgentId")?.to_owned();
                        if !host.state.agents.contains_key(&pid) {
                            return Err("Unknown parent agent".into());
                        }
                        pid
                    }
                };
                for wid in &explicit_ids {
                    if !host.state.agents.contains_key(wid) {
                        return Err(format!("Unknown worker '{wid}'"));
                    }
                    if wid == &caller || !is_ancestor(&host.state, wid, &caller) {
                        return Err(
                            "Cannot wait on a worker outside your subordinate subtree".into(),
                        );
                    }
                }
                let mut targets = explicit_ids.clone();
                if let Some(ref group) = wake_group {
                    let mut group_rows: Vec<(String, String)> = host
                        .state
                        .agents
                        .iter()
                        .filter(|(_, a)| {
                            a["archivedAt"].is_null()
                                && (a["parentAgentId"].as_str() == Some(caller.as_str())
                                    || a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(caller.as_str()))
                                && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                                    == Some(group.as_str())
                        })
                        .map(|(id, a)| {
                            (
                                a["createdAt"].as_str().unwrap_or_default().to_owned(),
                                id.clone(),
                            )
                        })
                        .collect();
                    group_rows.sort();
                    for (_, id) in group_rows {
                        if !targets.iter().any(|existing| existing == &id) {
                            targets.push(id);
                        }
                    }
                }
                if explicit_ids.is_empty() && wake_group.is_none() {
                    let unread: std::collections::HashSet<String> = host
                        .state
                        .inbox
                        .get(&caller)
                        .into_iter()
                        .flatten()
                        .filter(|item| item["kind"] != "peer")
                        .filter_map(|item| item["workerId"].as_str().map(str::to_owned))
                        .collect();
                    let mut auto_rows: Vec<(String, String)> = host
                        .state
                        .agents
                        .iter()
                        .filter(|(id, a)| {
                            if !a["archivedAt"].is_null()
                                || !is_notifying_worker(a)
                                || (a["parentAgentId"].as_str() != Some(caller.as_str())
                                    && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        != Some(caller.as_str()))
                            {
                                return false;
                            }
                            let active = matches!(
                                a["status"].as_str(),
                                Some("running" | "initializing")
                            ) || a
                                .pointer("/lineage/settling")
                                .and_then(Value::as_bool)
                                == Some(true)
                                || host
                                    .state
                                    .worker_queues
                                    .get(id.as_str())
                                    .is_some_and(|q| !q.is_empty())
                                || a["pendingPermissions"]
                                    .as_array()
                                    .is_some_and(|p| !p.is_empty());
                            active || unread.contains(id.as_str())
                        })
                        .map(|(id, a)| {
                            (
                                a["createdAt"].as_str().unwrap_or_default().to_owned(),
                                id.clone(),
                            )
                        })
                        .collect();
                    auto_rows.sort();
                    targets = auto_rows.into_iter().map(|(_, id)| id).collect();
                }
                if targets.is_empty() {
                    let pending_inbox = host
                        .state
                        .inbox
                        .get(&caller)
                        .map(|q| inbox::pending_inbox_preview(q))
                        .unwrap_or_default();
                    let mut out = json!({
                        "completed": [],
                        "waitingOnHuman": [],
                        "stillRunning": [],
                        "timedOut": false,
                        "next": "No active or unread workers to wait on.",
                    });
                    if !pending_inbox.is_empty() {
                        out["pendingInbox"] = json!(pending_inbox);
                    }
                    (caller, targets, Some(out), None, None)
                } else {
                    let guard = WaiterGuard::acquire(shared, &mut host, caller.clone());
                    let notify = host.orch.worker_notify.clone();
                    (caller, targets, None, Some(guard), Some(notify))
                }
            };
            if let Some(empty_payload) = early_empty {
                return Ok(reply(empty_payload));
            }
            let mut waiter_guard = waiter_guard_opt.unwrap();
            let notify = notify_opt.unwrap();

            let classify_targets = |state: &State, targets: &[String]| {
                let mut completed = Vec::new();
                let mut waiting_human = Vec::new();
                let mut still_running = Vec::new();
                for wid in targets {
                    let Some(worker) = state.agents.get(wid) else {
                        completed.push(wid.clone());
                        continue;
                    };
                    if !worker["archivedAt"].is_null() {
                        completed.push(wid.clone());
                        continue;
                    }
                    if worker["pendingPermissions"]
                        .as_array()
                        .is_some_and(|p| !p.is_empty())
                    {
                        waiting_human.push(wid.clone());
                        continue;
                    }
                    let busy = matches!(worker["status"].as_str(), Some("running" | "initializing"))
                        || worker
                            .pointer("/lineage/settling")
                            .and_then(Value::as_bool)
                            == Some(true)
                        || operation::latest_operation_for_target(state, wid)
                            .and_then(|op| op["phase"].as_str())
                            == Some("settling")
                        || state
                            .worker_queues
                            .get(wid)
                            .is_some_and(|q| !q.is_empty());
                    if busy {
                        still_running.push(wid.clone());
                    } else {
                        completed.push(wid.clone());
                    }
                }
                (completed, waiting_human, still_running)
            };

            let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
            let mut timed_out = false;
            let (completed_ids, waiting_human_ids, still_running_ids) = loop {
                let notified = notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let (done, completed, waiting_human, still_running) = {
                    let host = shared.borrow();
                    let (completed, waiting_human, still_running) =
                        classify_targets(&host.state, &target_ids);
                    let done = !waiting_human.is_empty()
                        || (wait_all && still_running.is_empty())
                        || (!wait_all && !completed.is_empty());
                    (done, completed, waiting_human, still_running)
                };
                if done {
                    break (completed, waiting_human, still_running);
                }
                if tokio::time::Instant::now() >= deadline {
                    timed_out = true;
                    break (completed, waiting_human, still_running);
                }
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep_until(deadline) => {
                        let host = shared.borrow();
                        let (completed, waiting_human, still_running) =
                            classify_targets(&host.state, &target_ids);
                        let done = !waiting_human.is_empty()
                            || (wait_all && still_running.is_empty())
                            || (!wait_all && !completed.is_empty());
                        timed_out = !done;
                        break (completed, waiting_human, still_running);
                    }
                }
            };

            let (out, has_remaining_inbox) = {
                let mut host = shared.borrow_mut();
                let mut completed_entries: Vec<Value> = Vec::with_capacity(completed_ids.len());
                let mut waiting_entries: Vec<Value> = Vec::with_capacity(waiting_human_ids.len());
                let mut running_entries: Vec<Value> = Vec::with_capacity(still_running_ids.len());
                let mut consumed_any = false;
                let mut unapplied_agent_ids: Vec<String> = Vec::new();
                let mut unapplied_user_ids: Vec<String> = Vec::new();
                let mut failed_ids: Vec<String> = Vec::new();

                for wid in &completed_ids {
                    let Some(record) = host.state.agents.get(wid).cloned() else {
                        completed_entries.push(json!({
                            "workerId": wid,
                            "status": "removed",
                            "phase": "canceled",
                        }));
                        continue;
                    };
                    let (raw_reply, tool_summary) = match host.timeline(wid) {
                        Ok(tl) => (
                            tl.last_turn_reply().unwrap_or_default(),
                            tl.turn_tool_summary(None),
                        ),
                        Err(_) => (String::new(), json!({"totalCalls": 0, "failedCalls": 0})),
                    };
                    let (last_reply, reply_total_chars, reply_truncated, next_offset) =
                        operation::slice_chars(&raw_reply, 0, 24_000);
                    let latest_op = operation::latest_operation_for_target(&host.state, wid).cloned();
                    let diff_stat = record
                        .pointer("/lineage/diffStat")
                        .filter(|v| v.is_object())
                        .cloned();
                    let artifacts = record
                        .pointer("/lineage/artifacts")
                        .filter(|v| v.is_array())
                        .cloned();
                    let status = record["status"].as_str().unwrap_or("idle");
                    let phase = record
                        .pointer("/execution/phase")
                        .and_then(Value::as_str)
                        .unwrap_or(status);
                    let label = record
                        .pointer("/lineage/label")
                        .and_then(Value::as_str)
                        .or_else(|| record["title"].as_str())
                        .unwrap_or(wid.as_str());
                    let isolation = record
                        .pointer("/lineage/isolation")
                        .and_then(Value::as_str)
                        .unwrap_or("shared-readonly");
                    let managed_by = record
                        .pointer("/lineage/managedBy")
                        .and_then(Value::as_str)
                        .unwrap_or("user");
                    let applied = record
                        .pointer("/lineage/appliedAt")
                        .is_some_and(|v| !v.is_null())
                        || record
                            .pointer("/lineage/settledAt")
                            .is_some_and(|v| !v.is_null())
                        || record
                            .pointer("/lineage/worktreeRemoved")
                            .and_then(Value::as_bool)
                            == Some(true);
                    let has_diff = diff_stat.as_ref().is_some_and(|d| {
                        d["files"].as_array().is_some_and(|f| !f.is_empty())
                            || d["additions"].as_u64().unwrap_or(0) > 0
                            || d["deletions"].as_u64().unwrap_or(0) > 0
                    });
                    let has_arts = artifacts
                        .as_ref()
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    if !applied && (has_diff || has_arts) {
                        if managed_by == "agent" {
                            unapplied_agent_ids.push(wid.clone());
                        } else {
                            unapplied_user_ids.push(wid.clone());
                        }
                    }
                    if matches!(phase, "failed" | "interrupted") || status == "error" {
                        failed_ids.push(wid.clone());
                    }

                    let mut entry = json!({
                        "workerId": wid,
                        "label": label,
                        "provider": record["provider"],
                        "model": record["model"],
                        "status": status,
                        "phase": phase,
                        "isolation": isolation,
                        "managedBy": managed_by,
                        "lastReply": last_reply,
                        "replyTotalChars": reply_total_chars,
                        "replyTruncated": reply_truncated,
                        "toolSummary": tool_summary,
                    });
                    if let Some(no) = next_offset {
                        entry["nextOffset"] = json!(no);
                    }
                    if let Some(diff) = diff_stat {
                        entry["diffStat"] = diff;
                    }
                    if let Some(arts) = artifacts {
                        entry["artifacts"] = arts;
                    }
                    if let Some(ref op) = latest_op {
                        if let Some(oid) = op["id"].as_str() {
                            entry["operationId"] = json!(oid);
                        }
                        if op["failure"].is_object() {
                            entry["lastFailure"] = op["failure"].clone();
                        }
                    }
                    completed_entries.push(entry);

                    if let Some(queue) = host.state.inbox.get_mut(&caller) {
                        let removed = inbox::consume_read_deliveries(queue, wid, None);
                        if removed > 0 {
                            consumed_any = true;
                        }
                        if queue.is_empty() {
                            host.state.inbox.remove(&caller);
                        }
                    }
                    operation::mark_consumed_by_read(&mut host.state, &caller, wid, None);
                }

                for wid in &waiting_human_ids {
                    if let Some(worker) = host.state.agents.get(wid) {
                        let tools: Vec<String> = worker["pendingPermissions"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|p| {
                                p["name"]
                                    .as_str()
                                    .or_else(|| p["tool"].as_str())
                                    .unwrap_or("approval")
                                    .to_owned()
                            })
                            .collect();
                        let label = worker
                            .pointer("/lineage/label")
                            .and_then(Value::as_str)
                            .or_else(|| worker["title"].as_str())
                            .unwrap_or(wid.as_str());
                        waiting_entries.push(json!({
                            "workerId": wid,
                            "label": label,
                            "provider": worker["provider"],
                            "model": worker["model"],
                            "status": worker["status"],
                            "phase": "waiting_human",
                            "count": tools.len(),
                            "tools": tools,
                        }));
                    }
                }

                for wid in &still_running_ids {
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
                        running_entries.push(operation::worker_status_projection(
                            &host.state,
                            Some(&caller),
                            worker,
                            activity,
                            silent_secs,
                        ));
                    }
                }

                if consumed_any {
                    let _ = host.persist();
                }
                host.update_agent(&caller);
                let caller_idle = host.state.agents.get(&caller).is_some_and(|a| {
                    !matches!(a["status"].as_str(), Some("running" | "initializing"))
                });
                let inbox_empty = host.state.inbox.get(&caller).is_none_or(Vec::is_empty);
                let waiting_none =
                    AgentIndex::build(&host.state).active_notifying_workers(&host.state, &caller)
                        == 0;
                if caller_idle && inbox_empty && waiting_none {
                    refresh_unapplied_direct_workers(&mut host, &caller);
                }

                let pending_inbox = host
                    .state
                    .inbox
                    .get(&caller)
                    .map(|q| inbox::pending_inbox_preview(q))
                    .unwrap_or_default();
                let next_hint = if !waiting_entries.is_empty() {
                    let desc: Vec<String> = waiting_entries
                        .iter()
                        .map(|w| {
                            let lbl = w["label"].as_str().unwrap_or("worker");
                            let tools: Vec<&str> = w["tools"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(Value::as_str)
                                .collect();
                            format!("{lbl} ({})", tools.join(", "))
                        })
                        .collect();
                    format!(
                        "Worker approval needed for {}. Tell the user what needs approval and end your turn; results will arrive automatically once approved.",
                        desc.join("; ")
                    )
                } else if timed_out && !running_entries.is_empty() {
                    let ids: Vec<&str> = running_entries
                        .iter()
                        .filter_map(|w| w["workerId"].as_str())
                        .collect();
                    format!(
                        "Timed out while {} worker(s) are still running ({}). End your turn so remaining results arrive automatically instead of calling wait repeatedly.",
                        running_entries.len(),
                        ids.join(", ")
                    )
                } else if !unapplied_agent_ids.is_empty() {
                    format!(
                        "Unapplied changes exist in isolated worker worktree(s) ({}). Inspect with diff/artifacts and call apply before telling the user changes are done.",
                        unapplied_agent_ids.join(", ")
                    )
                } else if !unapplied_user_ids.is_empty() {
                    format!(
                        "User-owned unapplied changes exist in worker worktree(s) ({}). Do not call apply; summarize so the user can review and apply.",
                        unapplied_user_ids.join(", ")
                    )
                } else if !failed_ids.is_empty() {
                    format!(
                        "One or more workers failed or were interrupted ({}). Inspect details with read, then follow up with send, delegate elsewhere, or report blockers to the user.",
                        failed_ids.join(", ")
                    )
                } else if !running_entries.is_empty() {
                    format!(
                        "Returned completed worker(s) while {} sibling(s) are still running. Inspect these results or end your turn to receive remaining results automatically.",
                        running_entries.len()
                    )
                } else {
                    "All targeted workers completed and their results were consumed. Synthesize the findings and reply to the user (or follow up with send)."
                        .to_owned()
                };

                let mut out = json!({
                    "completed": completed_entries,
                    "waitingOnHuman": waiting_entries,
                    "stillRunning": running_entries,
                    "timedOut": timed_out,
                    "next": next_hint,
                });
                if !pending_inbox.is_empty() {
                    out["pendingInbox"] = json!(pending_inbox);
                }
                (out, !inbox_empty)
            };

            waiter_guard.release();
            if has_remaining_inbox {
                maybe_flush_inbox(shared, &caller);
            }
            Ok(reply(out))
        }
        .await,

        "agent.worker.read.request" => async {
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
                for item in timeline.items() {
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
                let scoped_op_message_id = requested_op_id
                    .as_ref()
                    .and(op_message_id.as_deref());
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
                    && record.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                        == Some(caller.as_str())
                {
                    let mut consumed = 0usize;
                    if let Some(queue) = host.state.inbox.get_mut(caller) {
                        consumed = inbox::consume_read_deliveries(
                            queue,
                            &worker_id,
                            requested_op_id.as_deref(),
                        );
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
                if let Some(arts) = record.pointer("/lineage/artifacts").filter(|v| v.is_array()) {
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
            Ok(reply(out))
        }
        .await,

        "agent.worker.diff.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let (wt_dir, base_sha, from_dirty) = {
                let host = shared.borrow();
                if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                        return Err(
                            "Cannot inspect a worker outside this orchestration tree".into(),
                        );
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
            Ok(reply(diff))
        }
        .await,

        "agent.worker.artifacts.request" => async {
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
                        return Err(
                            "Cannot inspect a worker outside this orchestration tree".into(),
                        );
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
            let run_path = std::path::PathBuf::from(&run_dir);
            let preview_rel = preview_path.clone();
            let (artifacts, file_preview) = tokio::task::spawn_blocking(move || -> Result<(Vec<Value>, Option<Value>), String> {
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

            // Keep cached `lineage.artifacts` fresh on the worker record.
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
            Ok(reply(out))
        }
        .await,

        "agent.worker.apply.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let remove_after = request["removeWorktree"].as_bool().unwrap_or_else(|| {
                crate::worktree_gc::auto_cleanup_settled_enabled(&shared.borrow().home)
            });
            let overwrite = request["overwrite"].as_bool().unwrap_or(false);
            let selected_paths: Option<Vec<String>> = match request.get("paths") {
                Some(Value::Array(arr)) => {
                    let mut out = Vec::with_capacity(arr.len());
                    for entry in arr {
                        let s = entry
                            .as_str()
                            .ok_or("Invalid paths entry: expected string")?;
                        out.push(s.to_owned());
                    }
                    Some(out)
                }
                Some(Value::Null) | None => None,
                Some(_) => return Err("Invalid paths: expected array of relative paths".into()),
            };

            enum ApplyTarget {
                Worktree {
                    parent_cwd: String,
                    parent_ws: Option<String>,
                    worker_cwd: String,
                    base_sha: String,
                    repo_root: String,
                    branch: Option<String>,
                },
                IsolatedDir {
                    parent_cwd: String,
                    parent_ws: Option<String>,
                    run_dir: String,
                    home: std::path::PathBuf,
                },
            }

            struct ApplyGuard {
                shared: Shared,
                worker_id: String,
            }
            impl Drop for ApplyGuard {
                fn drop(&mut self) {
                    if let Ok(mut host) = self.shared.try_borrow_mut()
                        && let Some(worker) = host.state.agents.get_mut(&self.worker_id)
                        && let Some(lineage) = worker["lineage"].as_object_mut()
                    {
                        lineage.remove("cleaning");
                    }
                }
            }
            let target = {
                let mut host = shared.borrow_mut();
                if let Some(tok) = request["token"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let caller = agent_by_token(&host.state, tok)?;
                    if caller == worker_id || !is_ancestor(&host.state, &worker_id, &caller) {
                        return Err("Cannot apply a worker outside your subordinate subtree".into());
                    }
                    if let Some(worker) = host.state.agents.get(&worker_id)
                        && worker["lineage"]["userMention"] == true
                        && (worker["lineage"]["managedBy"] != "agent"
                            || worker["lineage"]["parentAgentId"] != caller
                            || !can_manage_mention(&host, &caller))
                    {
                        return Err("This mention requires the user to apply changes".into());
                    }
                }
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                if matches!(worker["status"].as_str(), Some("running" | "initializing")) {
                    return Err("Worker is still running: stop it before applying changes".into());
                }
                if worker.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true) {
                    return Err("Worker is still settling its diff and artifacts: retry shortly".into());
                }
                if worker.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true) {
                    return Err("Worker is currently being cleaned up".into());
                }
                let parent_id = worker
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    .ok_or("Worker has no parent conversation")?;
                let parent = host
                    .state
                    .agents
                    .get(parent_id)
                    .ok_or("Unknown parent conversation")?;
                let parent_cwd = parent["cwd"]
                    .as_str()
                    .ok_or("Missing parent directory")?
                    .to_owned();
                let parent_ws = parent["workspaceId"].as_str().map(str::to_owned);
                let isolation = worker
                    .pointer("/lineage/isolation")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let target = if isolation == "isolated-dir" {
                    let run_dir = worker
                        .pointer("/lineage/runDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or("Missing worker run directory")?
                        .to_owned();
                    ApplyTarget::IsolatedDir {
                        parent_cwd,
                        parent_ws,
                        run_dir,
                        home: host.home.clone(),
                    }
                } else {
                    let wt_dir = worker
                        .pointer("/lineage/worktreeDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or("This worker does not run in an isolated worktree or run directory")?
                        .to_owned();
                    let base = worker
                        .pointer("/lineage/baseSha")
                        .and_then(Value::as_str)
                        .ok_or("Missing worker base commit")?
                        .to_owned();
                    let root = worker
                        .pointer("/lineage/repoRoot")
                        .and_then(Value::as_str)
                        .unwrap_or(&parent_cwd)
                        .to_owned();
                    let branch = worker
                        .pointer("/lineage/worktreeBranch")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    ApplyTarget::Worktree {
                        parent_cwd,
                        parent_ws,
                        worker_cwd: wt_dir,
                        base_sha: base,
                        repo_root: root,
                        branch,
                    }
                };
                // Reserve worker across async copy/git/removal so concurrent follow-ups or GC cannot race.
                if let Some(w) = host.state.agents.get_mut(&worker_id) {
                    crate::orchestration::execution::mark_cleaning(w);
                }
                target
            };
            let _apply_guard = ApplyGuard {
                shared: shared.clone(),
                worker_id: worker_id.clone(),
            };

            match target {
                ApplyTarget::IsolatedDir {
                    parent_cwd,
                    parent_ws,
                    run_dir,
                    home,
                } => {
                    let src = std::path::PathBuf::from(&run_dir);
                    let dst = std::path::PathBuf::from(&parent_cwd);
                    let selected_for_copy = selected_paths.clone();
                    let (copied, all_files, scan_complete) = tokio::task::spawn_blocking(move || {
                        let copied = copy_isolated_dir_artifacts(
                            &src,
                            &dst,
                            selected_for_copy.as_deref(),
                            overwrite,
                        )?;
                        let (all_files, scan_complete) = list_all_run_dir_relative_paths_checked(&src);
                        Ok::<(Vec<String>, Vec<String>, bool), String>((copied, all_files, scan_complete))
                    })
                    .await
                    .map_err(|e| e.to_string())??;
                    let (merged_applied, fully_applied, overlapped_ref) = {
                        let host = shared.borrow();
                        let existing = host
                            .state
                            .agents
                            .get(&worker_id)
                            .and_then(|w| w.pointer("/lineage/appliedPaths"));
                        let merged = merge_applied_paths(existing, &copied);
                        // Require a complete scan AND every enumerated file present in `merged`
                        // before declaring `fullyApplied` or deleting the source run directory.
                        let full = scan_complete
                            && (all_files.is_empty() || all_files.iter().all(|f| merged.contains(f)));
                        let canon_run =
                            std::fs::canonicalize(&run_dir).unwrap_or_else(|_| std::path::PathBuf::from(&run_dir));
                        let overlapped = crate::worktree_gc::is_dir_referenced_active(
                            &host,
                            &canon_run,
                            None,
                            Some(&worker_id),
                        );
                        (merged, full, overlapped)
                    };
                    let mut removed_dir = false;
                    if remove_after && fully_applied && !overlapped_ref {
                        remove_isolated_run_dir_async(&home, &run_dir).await;
                        removed_dir = !Path::new(&run_dir).exists();
                    }
                    let mut host = shared.borrow_mut();
                    if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                        delivery::clear_cleaning(worker);
                        if fully_applied {
                            delivery::mark_applied(worker, json!(merged_applied), None, removed_dir);
                        } else {
                            delivery::set_applied_paths(worker, json!(merged_applied));
                        }
                    }
                    if fully_applied
                        && let Some(parent_id) = host
                            .state
                            .agents
                            .get(&worker_id)
                            .and_then(|w| w.pointer("/lineage/parentAgentId"))
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    {
                        let mut consumed = 0usize;
                        if let Some(queue) = host.state.inbox.get_mut(&parent_id) {
                            consumed = inbox::consume_read_deliveries(queue, &worker_id, None);
                            if queue.is_empty() {
                                host.state.inbox.remove(&parent_id);
                            }
                        }
                        operation::mark_consumed_by_read(&mut host.state, &parent_id, &worker_id, None);
                        if consumed > 0 {
                            host.update_agent(&parent_id);
                        }
                    }
                    if let Some(ws) = parent_ws {
                        host.mark_workspace_stale(&ws);
                    }
                    host.persist().map_err(|e| e.to_string())?;
                    host.update_agent(&worker_id);
                    Ok(reply(json!({
                        "workerId": worker_id,
                        "applied": true,
                        "fullyApplied": fully_applied,
                        "isolation": "isolated-dir",
                        "copiedFiles": copied,
                        "appliedPaths": merged_applied,
                    })))
                }
                ApplyTarget::Worktree {
                    parent_cwd,
                    parent_ws,
                    worker_cwd,
                    base_sha,
                    repo_root,
                    branch,
                } => {
                    let summary = git::apply_worker_worktree(
                        &parent_cwd,
                        &worker_cwd,
                        &base_sha,
                        selected_paths.as_deref(),
                    )
                    .await?;
                    let all_changed_res = git::worker_changed_files(&worker_cwd, &base_sha).await;
                    let all_changed_ok = all_changed_res.is_ok();
                    let all_changed = all_changed_res.unwrap_or_default();
                    let applied_now: Vec<String> = summary["appliedFiles"]
                        .as_array()
                        .or_else(|| summary["files"].as_array())
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    let (merged_applied, fully_applied, overlapped_ref) = {
                        let host = shared.borrow();
                        let existing = host
                            .state
                            .agents
                            .get(&worker_id)
                            .and_then(|w| w.pointer("/lineage/appliedPaths"));
                        let newly = if selected_paths.is_none() && !all_changed.is_empty() {
                            &all_changed
                        } else {
                            &applied_now
                        };
                        let merged = merge_applied_paths(existing, newly);
                        let full = all_changed_ok
                            && (selected_paths.is_none()
                                || all_changed.is_empty()
                                || all_changed.iter().all(|f| merged.contains(f)));
                        let canon_wt = std::fs::canonicalize(&worker_cwd)
                            .unwrap_or_else(|_| std::path::PathBuf::from(&worker_cwd));
                        let overlapped = crate::worktree_gc::is_dir_referenced_active(
                            &host,
                            &canon_wt,
                            None,
                            Some(&worker_id),
                        );
                        (merged, full, overlapped)
                    };
                    let diff_stat_clean = json!({
                        "additions": summary["additions"],
                        "deletions": summary["deletions"],
                        "files": summary["files"],
                    });
                    let mut removed_wt = false;
                    if remove_after && fully_applied && !overlapped_ref {
                        if git::remove_worker_worktree(&repo_root, &worker_cwd, false)
                            .await
                            .is_ok()
                            && !Path::new(&worker_cwd).exists()
                        {
                            removed_wt = true;
                            if let Some(ref br) = branch {
                                let _ = git::delete_worker_branch(&repo_root, br).await;
                            }
                        }
                    }
                    let mut host = shared.borrow_mut();
                    if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                        delivery::clear_cleaning(worker);
                        if selected_paths.is_none() || worker["lineage"]["diffStat"].is_null() {
                            delivery::set_diff_stat(worker, diff_stat_clean.clone());
                        }
                        if fully_applied {
                            delivery::mark_applied(worker, json!(merged_applied), None, removed_wt);
                        } else {
                            delivery::set_applied_paths(worker, json!(merged_applied));
                        }
                    }
                    if fully_applied
                        && let Some(parent_id) = host
                            .state
                            .agents
                            .get(&worker_id)
                            .and_then(|w| w.pointer("/lineage/parentAgentId"))
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    {
                        let mut consumed = 0usize;
                        if let Some(queue) = host.state.inbox.get_mut(&parent_id) {
                            consumed = inbox::consume_read_deliveries(queue, &worker_id, None);
                            if queue.is_empty() {
                                host.state.inbox.remove(&parent_id);
                            }
                        }
                        operation::mark_consumed_by_read(&mut host.state, &parent_id, &worker_id, None);
                        if consumed > 0 {
                            host.update_agent(&parent_id);
                        }
                    }
                    if let Some(ws) = parent_ws {
                        host.mark_workspace_stale(&ws);
                    }
                    host.persist().map_err(|e| e.to_string())?;
                    host.update_agent(&worker_id);
                    Ok(reply(json!({
                        "workerId": worker_id,
                        "applied": true,
                        "fullyApplied": fully_applied,
                        "isolation": "worktree",
                        "diffStat": diff_stat_clean,
                        "appliedFiles": applied_now,
                        "appliedPaths": merged_applied,
                    })))
                }
            }
        }
        .await,

        "agent.worker.cleanup.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let force = request["force"].as_bool().unwrap_or(false);
            let (home, wt_info, run_dir_info, already_applied) = {
                let mut host = shared.borrow_mut();
                if let Some(tok) = request["token"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let caller = agent_by_token(&host.state, tok)?;
                    if caller == worker_id || !is_ancestor(&host.state, &worker_id, &caller) {
                        return Err("Cannot clean up a worker outside your subordinate subtree".into());
                    }
                }
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                if matches!(worker["status"].as_str(), Some("running" | "initializing")) {
                    return Err("Worker is still running: stop it first".into());
                }
                if worker.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true) {
                    return Err("Worker is already being cleaned up".into());
                }
                let applied = !worker["lineage"]["appliedAt"].is_null();
                let wt = worker
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|dir| {
                        (
                            worker
                                .pointer("/lineage/repoRoot")
                                .and_then(Value::as_str)
                                .unwrap_or(dir)
                                .to_owned(),
                            dir.to_owned(),
                            worker
                                .pointer("/lineage/worktreeBranch")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                            worker
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    });
                let run_dir = worker
                    .pointer("/lineage/runDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                if let Some(w) = host.state.agents.get_mut(&worker_id) {
                    crate::orchestration::execution::mark_cleaning(w);
                }
                (host.home.clone(), wt, run_dir, applied)
            };
            let cleanup_result: Result<(), String> = async {
                if let Some((root, dir, branch, base_sha)) = wt_info {
                    let saved_backup = git::remove_worker_worktree(&root, &dir, force).await?;
                    // Only delete the temporary `aries/worker-*` branch when forced,
                    // fully applied, or when the branch has zero commits/changes
                    // relative to `baseSha` (never drop committed-but-unapplied work).
                    if let Some(br) = branch {
                        let should_delete = if force || already_applied {
                            true
                        } else if saved_backup {
                            false
                        } else {
                            !git::branch_has_changes_since(&root, &br, base_sha.as_deref()).await
                        };
                        if should_delete {
                            let _ = git::delete_worker_branch(&root, &br).await;
                        }
                    }
                }
                if let Some(run_dir) = run_dir_info
                    && (force || already_applied)
                {
                    remove_isolated_run_dir_async(&home, &run_dir).await;
                }
                Ok(())
            }
            .await;
            if let Err(err) = cleanup_result {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id)
                    && let Some(lineage) = worker["lineage"].as_object_mut()
                {
                    lineage.remove("cleaning");
                }
                return Err(err);
            }
            let parent_id = {
                let mut host = shared.borrow_mut();
                host.state.inbox.remove(&worker_id);
                let mut parent_id = None;
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    parent_id = worker
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned);
                    worker["archivedAt"] = now();
                    worker["status"] = json!("idle");
                    worker["pendingPermissions"] = json!([]);
                    execution::mark_archived(worker);
                    if let Some(obj) = worker.as_object_mut() {
                        obj.remove("turnStartedAt");
                        obj.remove("timeoutBaseAt");
                    }
                    delivery::mark_removed(
                        worker,
                        if already_applied { "applied" } else { "cleaned" },
                    );
                }
                host.drop_session(&worker_id);
                remove_review_diff_artifact(&host.home, &worker_id);
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);
                host.notify_worker_waiters();
                parent_id
            };
            if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
                shared.borrow_mut().update_agent(&parent_id);
            }
            Ok(reply(json!({"workerId": worker_id, "cleaned": true})))
        }
        .await,

        "agent.worker.reconcile.request" => async {
            let parent_id_filter = request["parentAgentId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let single_worker_id = request["workerId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let candidates: Vec<(String, String, String, String, String)> = {
                let host = shared.borrow();
                let token_caller = if let Some(tok) = request["token"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let caller = agent_by_token(&host.state, tok)?;
                    if let Some(ref wid) = single_worker_id
                        && (caller == *wid || !is_ancestor(&host.state, wid, &caller))
                    {
                        return Err("Cannot reconcile a worker outside your subordinate subtree".into());
                    }
                    if let Some(ref pid) = parent_id_filter
                        && caller != *pid
                        && !is_ancestor(&host.state, pid, &caller)
                    {
                        return Err("Cannot reconcile workers outside your subordinate subtree".into());
                    }
                    Some(caller)
                } else {
                    None
                };
                host.state
                    .agents
                    .values()
                    .filter(|w| {
                        let Some(wid) = w["id"].as_str() else {
                            return false;
                        };
                        if let Some(ref caller) = token_caller
                            && (*caller == wid || !is_ancestor(&host.state, wid, caller))
                        {
                            return false;
                        }
                        w["archivedAt"].is_null()
                            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                            && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
                            && w.pointer("/lineage/isolation").and_then(Value::as_str)
                                == Some("worktree")
                            && w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                            && w.pointer("/lineage/settledAt").is_none_or(Value::is_null)
                            && w.pointer("/lineage/worktreeRemoved").and_then(Value::as_bool)
                                != Some(true)
                            && match (&single_worker_id, &parent_id_filter) {
                                (Some(target), _) => wid == target.as_str(),
                                (None, Some(pid)) => {
                                    w.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(pid.as_str())
                                }
                                (None, None) => true,
                            }
                    })
                    .filter_map(|w| {
                        let wid = w["id"].as_str()?.to_owned();
                        let pid = w.pointer("/lineage/parentAgentId").and_then(Value::as_str)?;
                        let parent_cwd = host
                            .state
                            .agents
                            .get(pid)
                            .and_then(|p| p["cwd"].as_str())
                            .or_else(|| w.pointer("/lineage/repoRoot").and_then(Value::as_str))
                            .or_else(|| w.pointer("/lineage/workspaceDir").and_then(Value::as_str))?
                            .to_owned();
                        let wt_dir = w
                            .pointer("/lineage/worktreeDir")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let base_sha = w
                            .pointer("/lineage/baseSha")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let stamp = format!(
                            "{}|{}",
                            w["updatedAt"].as_str().unwrap_or_default(),
                            w["lastUserMessageAt"].as_str().unwrap_or_default()
                        );
                        Some((wid, parent_cwd, wt_dir, base_sha, stamp))
                    })
                    .collect()
            };
            let mut reconciled: Vec<Value> = Vec::new();
            let mut merged_to_clean: Vec<String> = Vec::new();
            for (wid, parent_cwd, wt_dir, base_sha, expected_stamp) in candidates {
                let reason = if wt_dir.is_empty() || !std::path::Path::new(&wt_dir).is_dir() {
                    Some("removed")
                } else if git::worktree_changes_already_in_target(&parent_cwd, &wt_dir, &base_sha)
                    .await
                    .unwrap_or(false)
                {
                    Some("merged")
                } else {
                    None
                };
                if let Some(reason) = reason {
                    let mut host = shared.borrow_mut();
                    let still_eligible = host.state.agents.get(&wid).is_some_and(|w| {
                        let cur_stamp = format!(
                            "{}|{}",
                            w["updatedAt"].as_str().unwrap_or_default(),
                            w["lastUserMessageAt"].as_str().unwrap_or_default()
                        );
                        cur_stamp == expected_stamp
                            && w["archivedAt"].is_null()
                            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                            && w.pointer("/lineage/settling").and_then(Value::as_bool) != Some(true)
                            && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
                            && w.pointer("/lineage/worktreeDir").and_then(Value::as_str)
                                == Some(wt_dir.as_str())
                            && w.pointer("/lineage/baseSha").and_then(Value::as_str)
                                == Some(base_sha.as_str())
                    });
                    if !still_eligible {
                        continue;
                    }
                    if let Some(worker) = host.state.agents.get_mut(&wid) {
                        delivery::mark_settled(worker, reason, reason == "removed");
                        let _ = host.persist();
                        host.update_agent(&wid);
                        if reason == "merged" {
                            merged_to_clean.push(wid.clone());
                        }
                        reconciled.push(json!({"workerId": wid, "reason": reason}));
                    }
                }
            }
            if !merged_to_clean.is_empty() {
                crate::worktree_gc::spawn_cleanup_workers(shared, merged_to_clean, false);
            }
            Ok(reply(json!({"reconciled": reconciled})))
        }
        .await,

        "agent.worker.cleanup_settled.request" => async {
            let parent_id = text(request, "parentAgentId")?.to_owned();
            let candidate_ids: Vec<String> = {
                let host = shared.borrow();
                if let Some(tok) = request["token"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let caller = agent_by_token(&host.state, tok)?;
                    if caller != parent_id && !is_ancestor(&host.state, &parent_id, &caller) {
                        return Err("Cannot clean up settled workers outside your subordinate subtree".into());
                    }
                }
                host.state
                    .agents
                    .values()
                    .filter(|w| {
                        w["archivedAt"].is_null()
                            && !matches!(w["status"].as_str(), Some("running" | "initializing"))
                            && w.pointer("/lineage/cleaning").and_then(Value::as_bool) != Some(true)
                            && w.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                == Some(parent_id.as_str())
                            && w.pointer("/lineage/worktreeRemoved").and_then(Value::as_bool)
                                != Some(true)
                            && (!w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                                || !w.pointer("/lineage/settledAt").is_none_or(Value::is_null))
                            && (w
                                .pointer("/lineage/worktreeDir")
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.is_empty())
                                || w
                                    .pointer("/lineage/runDir")
                                    .and_then(Value::as_str)
                                    .is_some_and(|s| !s.is_empty()))
                    })
                    .filter_map(|w| w["id"].as_str().map(str::to_owned))
                    .collect()
            };
            let home = shared.borrow().home.clone();
            let mut cleaned_ids: Vec<String> = Vec::new();
            let mut failed_items: Vec<Value> = Vec::new();
            for wid in candidate_ids {
                // Re-verify live eligibility and reserve `cleaning = true` before every await
                // so a resumed worker or concurrent cleanup cannot race.
                let reserved = {
                    let mut host = shared.borrow_mut();
                    let parent_cwd = host
                        .state
                        .agents
                        .get(&parent_id)
                        .and_then(|p| p["cwd"].as_str())
                        .map(str::to_owned);
                    let Some(w) = host.state.agents.get(&wid) else {
                        continue;
                    };
                    if !w["archivedAt"].is_null()
                        || matches!(w["status"].as_str(), Some("running" | "initializing"))
                        || w.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                        || w.pointer("/lineage/cleaning").and_then(Value::as_bool) == Some(true)
                        || w.pointer("/lineage/worktreeRemoved").and_then(Value::as_bool) == Some(true)
                        || (w.pointer("/lineage/appliedAt").is_none_or(Value::is_null)
                            && w.pointer("/lineage/settledAt").is_none_or(Value::is_null))
                    {
                        continue;
                    }
                    let wt = w
                        .pointer("/lineage/worktreeDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|dir| {
                            (
                                w.pointer("/lineage/repoRoot")
                                    .and_then(Value::as_str)
                                    .unwrap_or(dir)
                                    .to_owned(),
                                dir.to_owned(),
                                w.pointer("/lineage/worktreeBranch")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned),
                                w.pointer("/lineage/baseSha")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned(),
                                parent_cwd
                                    .clone()
                                    .or_else(|| {
                                        w.pointer("/lineage/repoRoot")
                                            .and_then(Value::as_str)
                                            .map(str::to_owned)
                                    })
                                    .unwrap_or_else(|| dir.to_owned()),
                            )
                        });
                    let run_dir = w
                        .pointer("/lineage/runDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    if wt.is_none() && run_dir.is_none() {
                        continue;
                    }
                    if let Some(worker) = host.state.agents.get_mut(&wid) {
                        crate::orchestration::execution::mark_cleaning(worker);
                    }
                    (wt, run_dir)
                };

                let (wt_info, run_dir_info) = reserved;
                let mut err_msg: Option<String> = None;
                let mut had_new_changes = false;

                if let Some((root, dir, branch, base_sha, target_cwd)) = wt_info {
                    if std::path::Path::new(&dir).is_dir() {
                        // Re-verify live on disk before removing so any edit made after
                        // settlement (e.g. after `--keep-worktree`) is NEVER silently lost.
                        let still_settled =
                            git::worktree_changes_already_in_target(&target_cwd, &dir, &base_sha)
                                .await
                                .unwrap_or(false);
                        if !still_settled {
                            had_new_changes = true;
                            err_msg = Some(
                                "Worktree has new unapplied changes since settlement; skipped".into(),
                            );
                        }
                    }
                    if err_msg.is_none() {
                        match git::remove_worker_worktree(&root, &dir, true).await {
                            Ok(_) => {
                                if let Some(br) = branch {
                                    let _ = git::delete_worker_branch(&root, &br).await;
                                }
                            }
                            Err(e) => {
                                err_msg = Some(e);
                            }
                        }
                    }
                }
                if err_msg.is_none()
                    && let Some(run_dir) = run_dir_info
                {
                    remove_isolated_run_dir_async(&home, &run_dir).await;
                    if std::path::Path::new(&run_dir).exists() {
                        err_msg = Some("Could not remove worker run directory".into());
                    }
                }

                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&wid) {
                    delivery::clear_cleaning(worker);
                    if err_msg.is_none() {
                        delivery::mark_settled(worker, "cleaned", true);
                    } else if had_new_changes {
                        delivery::undo_settlement(worker);
                    }
                }
                if let Some(e) = err_msg {
                    host.update_agent(&wid);
                    failed_items.push(json!({"workerId": wid, "error": e}));
                } else {
                    remove_review_diff_artifact(&host.home, &wid);
                    host.update_agent(&wid);
                    cleaned_ids.push(wid);
                }
            }
            if !cleaned_ids.is_empty() || !failed_items.is_empty() {
                let mut host = shared.borrow_mut();
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&parent_id);
            }
            Ok(reply(json!({
                "parentAgentId": parent_id,
                "cleanedWorkerIds": cleaned_ids,
                "failed": failed_items,
            })))
        }
        .await,

        _ => return None,
    })
}
