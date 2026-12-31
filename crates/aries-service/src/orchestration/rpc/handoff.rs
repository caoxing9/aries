use super::super::{
    HANDOFF_BUDGET_CHARS,
    context::build_handoff_brief,
    execution, now,
    router::resolve_target,
    text,
    tree::{depth_of, root_of},
    truncate_chars,
};
use crate::{
    git,
    host::{self, Shared},
    provider,
    state::id,
};
use serde_json::{Value, json};

fn trimmed_str(value: &Value, key: &str) -> Option<String> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

pub(super) async fn handle_prepare(shared: &Shared, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?.to_owned();
    let cwd = {
        let host = shared.borrow();
        host.state.agents.get(&agent_id).ok_or("Unknown agent")?["cwd"]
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
    build_handoff_brief(
        &mut host,
        &agent_id,
        excerpt.as_deref(),
        HANDOFF_BUDGET_CHARS,
    )
}

pub(super) async fn handle_handoff(shared: &Shared, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?.to_owned();
    let target_provider = text(request, "provider")?.to_owned();
    let handoff_mode = request["mode"].as_str().unwrap_or("in_place");
    let requested_model = trimmed_str(request, "model");
    let requested_thinking = trimmed_str(request, "thinkingOptionId");
    let requested_mode = trimmed_str(request, "modeId");
    let initial_prompt = trimmed_str(request, "initialPrompt");

    let (cwd, need_brief) = {
        let host = shared.borrow();
        let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
        if handoff_mode == "in_place"
            && (matches!(record["status"].as_str(), Some("running" | "initializing"))
                || record.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true))
        {
            return Err("The agent is working: stop it first".into());
        }
        if handoff_mode == "in_place"
            && let Some(peer) = crate::peers::of(record)
        {
            return Err(format!(
                "The agent runs on '{}': hand off to a new conversation instead",
                peer.name
            ));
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
        build_handoff_brief(
            &mut host,
            &agent_id,
            excerpt.as_deref(),
            HANDOFF_BUDGET_CHARS,
        )?["brief"]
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
    let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
    let settings = &config["providers"][&target_provider];
    if settings["enabled"] == false {
        return Err("Target provider is disabled".into());
    }
    let target_family =
        provider::family(&target_provider, settings).ok_or("Unknown target provider")?;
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
        let given_title = trimmed_str(request, "title");
        let title_custom = given_title.is_some() || source["titleCustom"] == true;
        let title = given_title.unwrap_or_else(|| {
            let base = source["title"].as_str().unwrap_or("Handoff");
            truncate_chars(base, 72)
        });
        let features =
            host::provider_features(&host.home, &target_provider, Some(&cwd), &json!({}));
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
        execution::ensure(&mut agent);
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
        Ok(json!({"agent": out, "mode": "new_conversation"}))
    } else {
        let (from_provider, from_model, old_session) = {
            let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
            if matches!(record["status"].as_str(), Some("running" | "initializing"))
                || record.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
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
        host.drop_session(&agent_id);
        let features =
            host::provider_features(&host.home, &target_provider, Some(&cwd), &json!({}));
        let handoff_context = format!(
            "[In-place handoff from {} ({})]\n{}\n[End handoff context]",
            from_provider,
            from_model.as_str().unwrap_or_default(),
            auto_brief
        );
        {
            let home = host.home.clone();
            let record = host
                .state
                .agents
                .get_mut(&agent_id)
                .ok_or("Unknown agent")?;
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
        Ok(json!({"agent": out, "mode": "in_place"}))
    }
}
