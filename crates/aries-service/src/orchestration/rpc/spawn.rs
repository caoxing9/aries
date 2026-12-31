use super::super::{
    Limits,
    board::remove_review_diff_artifact,
    context::{normalize_isolation, parse_spawn_context},
    execution, followup,
    hosted::{self, Hosted},
    inbox, operation,
    router::{agent_route_or_default, resolve_target_or_route_with_quota},
    settlement::can_manage_mention,
    teardown::SpawnReservation,
    text,
    tree::{
        agent_by_token, count_automation_run_workers, depth_of, is_collaboration_stopped, root_of,
    },
    truncate_chars,
    wiring::{can_orchestrate_in, orchestration_enabled},
};
use super::spawn_prep::{
    SpawnPlan, cleanup_prepared_workspace, prepare_child_agent, prepare_workspace,
    resolve_context_attachments,
};
use crate::{
    host::{self, Host, Shared},
    provider,
    state::{State, id},
};
use serde_json::{Value, json};

fn trimmed_opt(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn str_at<'a>(value: &'a Value, ptr: &str) -> Option<&'a str> {
    value
        .pointer(ptr)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn ensure_schedule_active(
    state: &State,
    root_id: &str,
    run_status: Option<&str>,
) -> Result<(), String> {
    if let Some(sid) = state
        .agents
        .get(root_id)
        .and_then(|r| str_at(r, "/labels/aries.schedule-id"))
        && (!state.schedules.contains_key(sid) || matches!(run_status, Some("canceled" | "failed")))
    {
        return Err("Automation run is no longer running".into());
    }
    Ok(())
}

fn check_max_workers(max_workers: usize, count: usize) -> Result<(), String> {
    if max_workers == 0 || count >= max_workers {
        return Err(format!(
            "Automation reached maximum worker limit ({max_workers})"
        ));
    }
    Ok(())
}

fn check_failure_and_wake_group(
    state: &State,
    parent: &Value,
    parent_id: &str,
    wake_group: Option<&str>,
    limits: Limits,
) -> Result<(), String> {
    let Limits {
        failures, group, ..
    } = limits;
    if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= failures {
        return Err(format!(
            "Circuit breaker active after {failures} consecutive worker failures; user must resume"
        ));
    }
    if let Some(g) = wake_group
        && state
            .agents
            .values()
            .filter(|a| {
                a["archivedAt"].is_null()
                    && str_at(a, "/lineage/parentAgentId") == Some(parent_id)
                    && str_at(a, "/lineage/wakeGroupId") == Some(g)
            })
            .count()
            >= group
    {
        return Err(format!(
            "Wake group '{g}' already reached limit of {group} workers"
        ));
    }
    Ok(())
}

fn validate_and_reserve_step1(
    shared: &Shared,
    kind: &str,
    request: &Value,
    hosted: Option<&Hosted>,
) -> Result<(SpawnPlan, SpawnReservation), String> {
    let mention = kind == "agent.worker.mention.request";
    if mention && hosted.is_some() {
        return Err("An @mention works only with the agents of this computer".into());
    }
    let from_token = trimmed_opt(&request["token"]);
    let agent_initiated = from_token.is_some();
    let prompt = text(request, "prompt")?.to_owned();
    let wire_role = trimmed_opt(&request["role"]);
    let raw_isolation = request["isolation"].as_str();
    let wake_group = trimmed_opt(&request["wakeGroupId"]);
    let label = trimmed_opt(&request["label"]);
    let timeout_secs = request["timeoutSecs"].as_u64();
    let requested_notify = request["notifyParent"].as_bool();
    let mention_task = if mention {
        if !request["token"].is_null()
            || wire_role.is_some()
            || requested_notify == Some(false)
            || !request["route"].is_null()
            || !matches!(raw_isolation, Some("shared-readonly" | "isolated"))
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

    let mut host = shared.borrow_mut();
    let parent_id = match &from_token {
        Some(tok) => {
            let caller = agent_by_token(&host.state, tok)?;
            if let Some(explicit) = trimmed_opt(&request["parentAgentId"])
                && explicit != caller
            {
                return Err("parentAgentId does not match authenticated agent token".into());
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
    let config = crate::config::read(&host.home).map_err(|e| e.to_string())?;
    let limits = Limits::from_config(&config);
    let root_id = root_of(&host.state, &parent_id);
    let automation_run_id = host
        .state
        .agents
        .get(&root_id)
        .and_then(|r| str_at(r, "/labels/aries.run-id"))
        .map(str::to_owned);
    let run_id = automation_run_id.as_deref();
    let automation_run_status = crate::schedule::run_status(&host.state, &root_id, run_id);
    let automation_run_was_running = automation_run_status.as_deref() == Some("running");
    let stopped_at_step1 = is_collaboration_stopped(&host.state, &parent_id);
    let parent_depth = depth_of(&host.state, &parent_id);
    let auto_policy =
        crate::schedule::orchestration_policy_in(Some(&host.home), &host.state, &parent_id);
    let effective_max_depth = auto_policy.map_or(limits.depth, |p| p.max_depth.min(limits.depth));
    let requested_timeout = (!agent_initiated).then_some(timeout_secs).flatten();
    let effective_timeout_secs = match auto_policy {
        Some(p) if p.worker_timeout_secs != Some(0) => {
            let cap = p
                .worker_timeout_secs
                .unwrap_or(crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS);
            Some(
                requested_timeout
                    .filter(|&r| r != 0)
                    .map_or(cap, |r| r.min(cap)),
            )
        }
        _ => requested_timeout,
    };
    let reservation_key = (root_id.clone(), automation_run_id.clone());
    if agent_initiated {
        if let Some(policy) = auto_policy
            && !policy.allow_orchestration
        {
            return Err("Orchestration is disabled for this automation".into());
        }
        ensure_schedule_active(&host.state, &root_id, automation_run_status.as_deref())?;
        if stopped_at_step1 {
            return Err(
                "Collaboration was stopped by the user; wait for the next human message".into(),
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
            let existing = count_automation_run_workers(&host.state, &root_id, run_id);
            let pending = host
                .orch
                .pending_worker_spawns
                .get(&reservation_key)
                .copied()
                .unwrap_or(0);
            check_max_workers(policy.max_workers, existing.saturating_add(pending))?;
        }
        if !can_orchestrate_in(Some(&host.home), &host.state, &parent_id) {
            return Err("Orchestration is disabled or not allowed for this agent".into());
        }
        check_failure_and_wake_group(
            &host.state,
            &parent,
            &parent_id,
            wake_group.as_deref(),
            limits,
        )?;
    }

    if agent_initiated && !orchestration_enabled(&config) {
        return Err("Cross-provider orchestration is disabled in settings".into());
    }
    let parent_prov = parent["provider"].as_str().unwrap_or("claude");
    let raw_to = request["to"]
        .as_str()
        .or_else(|| request["provider"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let agent_role = crate::roles::resolve(&config, request["agentRoleId"].as_str(), raw_to)?;
    if let Some(shortcut) = request["roleShortcut"].as_str()
        && agent_role.as_ref().and_then(|r| r.shortcut.as_deref()) != Some(shortcut)
    {
        return Err("This shortcut has changed. Select the role again".into());
    }
    let legacy = if agent_role.is_none()
        && let Some(name) = wire_role.as_deref()
    {
        Some(
            crate::roles::configured(&config)
                .into_iter()
                .find(|r| r.name.to_lowercase() == name.to_lowercase())
                .ok_or("This role no longer exists")?,
        )
    } else {
        None
    };
    let profile = agent_role.as_ref().or(legacy.as_ref());
    let role = match request["origin"]
        .as_str()
        .or_else(|| profile.and_then(|r| r.shortcut.as_deref()))
    {
        Some("review") => "reviewer",
        Some("btw" | "side") => "side",
        Some("compare") => "compare",
        _ => "worker",
    }
    .to_owned();
    let mut context = request["context"].clone();
    if let Some(mode) = profile.and_then(|r| r.context.as_deref())
        && (agent_role.is_some() || context.is_null())
    {
        if !context.is_null() && !context.is_object() {
            return Err("Invalid context: expected object".into());
        }
        context["mode"] = json!(mode);
        context["includeDiff"] = json!(false);
    }
    let context_spec = parse_spawn_context(&context)?;
    let notify_parent = agent_role
        .as_ref()
        .and_then(|r| r.notify_parent)
        .or(requested_notify)
        .unwrap_or_else(|| {
            agent_initiated
                || legacy
                    .as_ref()
                    .and_then(|r| r.notify_parent)
                    .unwrap_or(true)
        });
    let raw_to = agent_role.as_ref().map(|r| r.provider.as_str()).or(raw_to);
    let raw_route = request
        .get("route")
        .filter(|v| !v.is_null() && agent_role.is_none());
    let (prov, family, _label, resolved_model, route_reason, used_fallback, _candidates) =
        match hosted {
            Some(hosted) => {
                hosted.resolve(Some(parent_prov), raw_to, raw_route, agent_initiated)?
            }
            None => resolve_target_or_route_with_quota(
                &config,
                Some(parent_prov),
                raw_to,
                agent_route_or_default(raw_route, raw_to, agent_initiated).as_ref(),
                agent_initiated,
                crate::account::cached_quota,
            )?,
        };
    if (mention || agent_role.is_some()) && (used_fallback || raw_to != Some(prov.as_str())) {
        return Err("The mentioned provider is not available".into());
    }
    let selection = |key: &str| {
        (!used_fallback && agent_role.is_none())
            .then(|| trimmed_opt(&request[key]))
            .flatten()
    };
    let explicit_model = agent_role
        .as_ref()
        .and_then(|r| r.model.clone())
        .or_else(|| selection("model"))
        .or(resolved_model);
    if let Some(hosted) = &hosted {
        hosted.has_model(&prov, explicit_model.as_deref())?;
    }
    let target_thinking = match &agent_role {
        Some(role) => role.thinking_option_id.clone(),
        None => selection("thinkingOptionId").or_else(|| {
            let model = explicit_model.as_deref()?;
            match hosted {
                Some(hosted) => hosted.thinking(&prov, model),
                None => provider::configured_thinking(family, &config["providers"][&prov], model),
            }
        }),
    };
    let parent_family = provider::family(parent_prov, &config["providers"][parent_prov])
        .ok_or("Unknown parent provider")?;
    let parent_mode = parent["currentModeId"]
        .as_str()
        .unwrap_or_else(|| provider::offered_mode(parent_family));
    let parent_rank = provider::mode_rank(parent_family, parent_mode);
    let wanted = match profile {
        Some(role) => role.mode_for(&config, family)?,
        None => None,
    }
    .or_else(|| selection("modeId"));
    let trusted = hosted.is_none_or(|hosted| hosted.peer.trusted);
    let same_provider = match hosted {
        Some(_) => parent_family == family,
        None => parent_prov == prov,
    };
    let default_mode = if same_provider && trusted && agent_role.is_none() {
        parent_mode
    } else {
        provider::offered_mode(family)
    };
    let mode = wanted.as_deref().unwrap_or(default_mode);
    let child_mode = if agent_initiated || (mention && parent_rank == 0) {
        provider::cap_mode(family, Some(mode), parent_rank)
    } else if mention
        && agent_role.is_none()
        && provider::mode_rank(family, mode) == 4
        && parent_rank < 4
    {
        default_mode.to_owned()
    } else {
        provider::mode(family, Some(mode))
    };
    let child_mode = if trusted {
        child_mode
    } else {
        provider::cap_mode(family, Some(&child_mode), 3)
    };
    let workspace = agent_role
        .as_ref()
        .and_then(|r| r.workspace.as_deref())
        .or(raw_isolation)
        .or_else(|| legacy.as_ref().and_then(|r| r.workspace.as_deref()));
    let use_current_dir = matches!(workspace, Some("shared" | "shared-rw"))
        || (workspace.is_none() && profile.is_some());
    let read_only = normalize_isolation(raw_isolation, false) == "shared-readonly"
        || (use_current_dir && provider::mode_rank(family, &child_mode) == 0);
    if parent["lineage"]["isolation"] == "shared-readonly" && !read_only {
        return Err("The current conversation is read-only".into());
    }
    let isolation = if read_only {
        "shared-readonly"
    } else {
        workspace.unwrap_or("isolated")
    }
    .to_owned();
    if read_only && provider::capabilities(family)["enforcesReadOnly"] != true {
        return Err("This model cannot enforce read-only access".into());
    }
    let child_mode = if read_only {
        provider::cap_mode(family, Some(&child_mode), 0)
    } else {
        child_mode
    };
    let parent_session_id = parent
        .pointer("/persistence/sessionId")
        .and_then(trimmed_opt);
    let cwd = parent["cwd"]
        .as_str()
        .ok_or("Missing parent cwd")?
        .to_owned();
    let workspace_id = parent["workspaceId"]
        .as_str()
        .ok_or("Missing parent workspaceId")?
        .to_owned();
    let resolved_attachments = resolve_context_attachments(
        &host.home,
        &host.state,
        &root_id,
        &cwd,
        context_spec.as_ref(),
    )?;
    let spawn_reservation = SpawnReservation::acquire(shared, &mut host, reservation_key);
    let child_depth = parent_depth.saturating_add(1);
    let remaining_depth = effective_max_depth.saturating_sub(child_depth);

    Ok((
        SpawnPlan {
            mention,
            agent_initiated,
            prompt,
            role,
            isolation,
            wake_group,
            label,
            context_spec,
            notify_parent,
            mention_task,
            home: host.home.clone(),
            parent_id,
            root_id,
            automation_run_id,
            automation_run_was_running,
            stopped_at_step1,
            parent_cwd: cwd,
            workspace_id,
            child_depth,
            remaining_depth,
            effective_timeout_secs,
            parent_rank,
            parent_provider: parent_prov.to_owned(),
            parent_session_id,
            agent_host: hosted.map(|hosted| {
                let mut host = hosted.said();
                host["provider"] = json!(prov);
                host
            }),
            target_provider: if hosted.is_some() {
                crate::peers::FAMILY.to_owned()
            } else {
                prov
            },
            target_family: family,
            target_model: explicit_model,
            route_reason,
            used_fallback,
            target_thinking,
            child_mode,
            agent_role,
            resolved_attachments,
        },
        spawn_reservation,
    ))
}

fn verify_step3_invariants(host: &Host, plan: &SpawnPlan) -> Result<(), String> {
    let (parent_id, root_id) = (&plan.parent_id, &plan.root_id);
    let parent_now = host
        .state
        .agents
        .get(parent_id)
        .ok_or("Parent conversation no longer exists")?;
    if !parent_now["archivedAt"].is_null() {
        return Err("Parent conversation is archived".into());
    }
    let config = crate::config::read(&host.home).map_err(|err| err.to_string())?;
    let chosen_provider = plan
        .agent_host
        .as_ref()
        .and_then(|host| host["provider"].as_str())
        .unwrap_or(&plan.target_provider);
    if let Some(role) = &plan.agent_role
        && crate::roles::resolve(&config, Some(&role.id), Some(chosen_provider))?.as_ref()
            != Some(role)
    {
        return Err("The role changed. Select the role again".into());
    }
    if plan.mention || plan.agent_initiated {
        let pp = plan.parent_provider.as_str();
        let family =
            provider::family(pp, &config["providers"][pp]).ok_or("Unknown parent provider")?;
        let mode = parent_now["currentModeId"]
            .as_str()
            .unwrap_or_else(|| provider::offered_mode(family));
        if parent_now["provider"] != pp || provider::mode_rank(family, mode) < plan.parent_rank {
            return Err("Parent provider or permissions changed, please retry".into());
        }
    }
    if (plan.agent_initiated || !plan.stopped_at_step1)
        && is_collaboration_stopped(&host.state, parent_id)
    {
        return Err(
            "Collaboration was stopped by the user; wait for the next human message".into(),
        );
    }
    let run_id = plan.automation_run_id.as_deref();
    if plan.automation_run_was_running
        && !crate::schedule::is_run_running(&host.state, root_id, run_id)
    {
        return Err("Automation run is no longer running".into());
    }
    if plan.agent_initiated {
        let limits = Limits::from_config(&config);
        if !orchestration_enabled(&config) || plan.child_depth > limits.depth {
            return Err("Delegation settings changed. Please retry".into());
        }
        if let Some(policy) =
            crate::schedule::orchestration_policy_in(Some(&host.home), &host.state, parent_id)
        {
            if !policy.allow_orchestration {
                return Err("Orchestration is disabled for this automation".into());
            }
            let status = crate::schedule::run_status(&host.state, root_id, run_id);
            ensure_schedule_active(&host.state, root_id, status.as_deref())?;
            let existing = count_automation_run_workers(&host.state, root_id, run_id);
            check_max_workers(policy.max_workers, existing)?;
        }
        check_failure_and_wake_group(
            &host.state,
            parent_now,
            parent_id,
            plan.wake_group.as_deref(),
            limits,
        )?;
    }
    Ok(())
}

pub(super) async fn handle_spawn(
    shared: &Shared,
    kind: &str,
    request: &Value,
) -> Result<Value, String> {
    let hosted = hosted::asked(request).await?;
    let (plan, mut spawn_reservation) =
        validate_and_reserve_step1(shared, kind, request, hosted.as_ref())?;
    let from_dirty = request["fromDirty"].as_bool().unwrap_or(true);
    let mut prepared = prepare_workspace(&plan, from_dirty).await?;
    let mut allocated_run_dir: Option<String> = None;
    let spawn_result: Result<Value, String> = (|| {
        let mut host = shared.borrow_mut();
        verify_step3_invariants(&host, &plan)?;
        let worker_id = id();
        let managed_by = if plan.agent_initiated
            || (plan.mention
                && plan.notify_parent
                && matches!(prepared.isolation, "worktree" | "isolated-dir")
                && can_manage_mention(&host, &plan.parent_id))
        {
            "agent"
        } else {
            "user"
        };
        let (mut child, provider_prompt) = prepare_child_agent(
            &mut host,
            &worker_id,
            &plan,
            &prepared,
            managed_by,
            &mut allocated_run_dir,
        )?;
        execution::ensure(&mut child);
        host.state.agents.insert(worker_id.clone(), child);
        spawn_reservation.release_with(&mut host);
        if let Err(err) = host.persist() {
            host.state.agents.remove(&worker_id);
            return Err(err.to_string());
        }
        host.update_agent(&worker_id);

        let input = if plan.mention {
            json!({"images": request["images"], "attachments": request["attachments"]})
        } else {
            json!({})
        };
        let turn_receipt = match host::send_turn(
            shared,
            &mut host,
            &worker_id,
            &plan.prompt,
            Some(provider_prompt),
            None,
            &json!(id()),
            &input,
        ) {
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
                host.maybe_publish_turn_subagents(&plan.parent_id);
                return Err(err);
            }
        };
        let target_message_id = turn_receipt["messageId"].as_str();
        if prepared.isolation == "shared-readonly"
            && let Some(diff) = prepared.review_diff.take()
            && let Some(message) = target_message_id
        {
            followup::remember(&mut host, &worker_id, message.to_owned(), diff.patch);
        }
        let op_id = operation::create_operation(
            &mut host.state,
            trimmed_opt(&request["operationId"]),
            if plan.mention {
                operation::OperationKind::Mention
            } else {
                operation::OperationKind::Delegate
            },
            &plan.parent_id,
            &worker_id,
            target_message_id,
            operation::DeliveryKind::Dispatched,
            None,
            plan.notify_parent,
            plan.wake_group.as_deref(),
        );
        let _ = host.persist();
        host.update_agent(&plan.parent_id);
        if plan.root_id != plan.parent_id {
            host.update_agent(&plan.root_id);
        }
        let enriched = host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
        let pending_inbox = plan
            .agent_initiated
            .then(|| host.state.inbox.get(&plan.parent_id))
            .flatten()
            .map(|q| inbox::pending_inbox_preview(q))
            .unwrap_or_default();
        let mut out = json!({
            "workerId": worker_id,
            "operationId": op_id,
            "delivery": operation::DeliveryKind::Dispatched.as_str(),
            "notifyParent": plan.notify_parent,
            "next": operation::delegate_next_hint(plan.notify_parent, plan.wake_group.as_deref()),
            "agent": enriched,
            "isolation": prepared.isolation,
            "remainingDepth": plan.remaining_depth,
        });
        if let Some(ref reason) = plan.route_reason {
            out["routeReason"] = json!(reason);
        }
        if plan.used_fallback {
            out["usedFallback"] = json!(true);
        }
        if let Some(agent_host) = &plan.agent_host {
            out["agentHost"] = agent_host.clone();
            if prepared.isolation == "isolated-dir" {
                out["note"] = json!(
                    "This folder is not a git repository, so the worker got an empty folder and cannot see the project. Use --isolation readonly or shared to let it read the project itself."
                );
            }
        }
        if !pending_inbox.is_empty() {
            out["pendingInbox"] = json!(pending_inbox);
        }
        Ok(out)
    })();
    drop(spawn_reservation);

    match spawn_result {
        Ok(body) => Ok(body),
        Err(err) => {
            cleanup_prepared_workspace(
                &plan.home,
                prepared.worktree.as_ref(),
                allocated_run_dir.as_deref(),
            )
            .await;
            Err(err)
        }
    }
}
