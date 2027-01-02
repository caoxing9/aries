use super::super::{
    HANDOFF_BUDGET_CHARS,
    context::build_handoff_brief,
    execution,
    hosted::{self, Hosted},
    now,
    router::resolve_target,
    text,
    tree::{depth_of, root_of},
    truncate_chars,
};
use crate::{
    git,
    host::{self, Shared},
    peers, provider,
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

fn handoff_source_label(provider: &str, host: Option<&peers::Peer>) -> String {
    match host {
        Some(peer) if !peer.name.is_empty() => format!("{provider} on {}", peer.name),
        _ => provider.to_owned(),
    }
}

fn is_supervised_readonly(agent: &Value) -> bool {
    agent.pointer("/lineage/visibility").and_then(Value::as_str) == Some("supervised")
        && agent.pointer("/lineage/isolation").and_then(Value::as_str) == Some("shared-readonly")
}

struct Target {
    provider: String,
    family: &'static str,
    model: Option<String>,
    thinking: Option<String>,
    host: Option<Value>,
    trusted: bool,
}

fn resolve_handoff_target(
    config: &Value,
    hosted: Option<&Hosted>,
    raw_provider: Option<&str>,
    requested_model: Option<String>,
    requested_thinking: Option<String>,
    read_only: bool,
) -> Result<Target, String> {
    if let Some(hosted) = hosted {
        let (remote_prov, family, _label, resolved_model, ..) =
            hosted.resolve(None, raw_provider, None, false)?;
        let model = requested_model.or(resolved_model);
        hosted.has_model(&remote_prov, model.as_deref())?;
        let thinking = requested_thinking.or_else(|| {
            model
                .as_deref()
                .and_then(|m| hosted.thinking(&remote_prov, m))
        });
        let mut host_doc = hosted.said();
        host_doc["provider"] = json!(remote_prov);
        host_doc["readOnly"] = json!(read_only);
        return Ok(Target {
            provider: peers::FAMILY.to_owned(),
            family,
            model,
            thinking,
            host: Some(host_doc),
            trusted: hosted.peer.trusted,
        });
    }
    let target_provider = raw_provider
        .filter(|s| !s.is_empty())
        .ok_or("Missing provider")?
        .to_owned();
    let settings = &config["providers"][&target_provider];
    if settings["enabled"] == false {
        return Err("Target provider is disabled".into());
    }
    let target_family =
        provider::family(&target_provider, settings).ok_or("Unknown target provider")?;
    let target_model = requested_model.or_else(|| {
        resolve_target(config, &target_provider)
            .ok()
            .and_then(|(_, _, m)| m)
    });
    Ok(Target {
        provider: target_provider,
        family: target_family,
        model: target_model,
        thinking: requested_thinking,
        host: None,
        trusted: true,
    })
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
    if trimmed_str(request, "token").is_some() {
        return Err("Handoff can only be started manually by the user".into());
    }
    let agent_id = text(request, "agentId")?.to_owned();
    let raw_provider = trimmed_str(request, "provider");
    let handoff_mode = request["mode"].as_str().unwrap_or("in_place");
    let requested_model = trimmed_str(request, "model");
    let requested_thinking = trimmed_str(request, "thinkingOptionId");
    let requested_mode = trimmed_str(request, "modeId");
    let initial_prompt = trimmed_str(request, "initialPrompt");

    let (cwd, need_brief, readonly_in_place) = {
        let host = shared.borrow();
        let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
        if handoff_mode == "in_place"
            && (matches!(record["status"].as_str(), Some("running" | "initializing"))
                || record.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true))
        {
            return Err("The agent is working: stop it first".into());
        }
        let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
        let need = request["brief"]
            .as_str()
            .map(str::trim)
            .is_none_or(str::is_empty);
        let readonly_in_place = handoff_mode == "in_place" && is_supervised_readonly(record);
        (cwd, need, readonly_in_place)
    };

    let hosted = hosted::asked(request).await?;
    if hosted.is_none() && raw_provider.is_none() {
        return Err("Missing provider".into());
    }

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
    let target = resolve_handoff_target(
        &config,
        hosted.as_ref(),
        raw_provider.as_deref(),
        requested_model,
        requested_thinking,
        readonly_in_place,
    )?;
    let source_rank = host
        .state
        .agents
        .get(&agent_id)
        .map(|src| {
            let src_fam = if peers::of(src).is_some() {
                peers::FAMILY
            } else {
                let src_prov = src["provider"].as_str().unwrap_or("claude");
                provider::family(src_prov, &config["providers"][src_prov]).unwrap_or("claude")
            };
            let src_mode = src["currentModeId"].as_str().unwrap_or("default");
            provider::mode_rank(src_fam, src_mode)
        })
        .unwrap_or(1);
    let mut target_mode = match requested_mode.as_deref() {
        Some(wanted) => provider::mode(target.family, Some(wanted)),
        None => provider::inherit_handoff_mode(
            target.family,
            source_rank,
            handoff_mode == "new_conversation",
        ),
    };
    if !target.trusted {
        target_mode = provider::cap_mode(target.family, Some(&target_mode), 3);
    }
    if readonly_in_place {
        target_mode = provider::cap_mode(target.family, Some(&target_mode), 0);
    }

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
        let from_host = peers::of(&source);
        let new_id = id();
        let created = now();
        let given_title = trimmed_str(request, "title");
        let title_custom = given_title.is_some() || source["titleCustom"] == true;
        let title = given_title.unwrap_or_else(|| {
            let base = source["title"].as_str().unwrap_or("Handoff");
            truncate_chars(base, 72)
        });
        let features = if target.host.is_some() {
            Vec::new()
        } else {
            host::provider_features(&host.home, &target.provider, Some(&cwd), &json!({}))
        };
        let mut agent = json!({
            "id": new_id,
            "provider": target.provider,
            "cwd": cwd,
            "workspaceId": workspace_id,
            "status": "idle",
            "model": target.model,
            "thinkingOptionId": target.thinking,
            "labels": {},
            "currentModeId": target_mode,
            "availableModes": provider::modes(target.family),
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
        if let Some(ref host_doc) = target.host {
            agent["agentHost"] = host_doc.clone();
        }
        if title_custom {
            agent["titleCustom"] = json!(true);
        }
        if !features.is_empty() {
            agent["features"] = Value::Array(features);
        }
        let mut handoff_item = json!({
            "type": "handoff",
            "fromProvider": source["provider"],
            "fromModel": source["model"],
            "toProvider": target.provider,
            "toModel": target.model,
            "summary": auto_brief,
            "sourceAgentId": agent_id,
            "at": now(),
        });
        if let Some(ref peer) = from_host {
            handoff_item["fromAgentHost"] = json!({"id": peer.id, "name": peer.name});
        }
        if let Some(ref hosted) = hosted {
            handoff_item["toAgentHost"] = hosted.said();
        }
        let from_who = handoff_source_label(
            source["provider"].as_str().unwrap_or("previous agent"),
            from_host.as_ref(),
        );
        let handoff_context = format!(
            "[Handoff context from {} ({})]\n{}\n[End handoff context]",
            from_who,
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
        let (from_provider, from_model, from_host, old_host_doc, old_session) = {
            let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
            if matches!(record["status"].as_str(), Some("running" | "initializing"))
                || record.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
            {
                return Err("The agent is working: stop it first".into());
            }
            (
                record["provider"].as_str().unwrap_or_default().to_owned(),
                record["model"].clone(),
                peers::of(record),
                record.get("agentHost").filter(|v| v.is_object()).cloned(),
                record
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
        };
        host.drop_session(&agent_id);
        let features = if target.host.is_some() {
            Vec::new()
        } else {
            host::provider_features(&host.home, &target.provider, Some(&cwd), &json!({}))
        };
        let from_who = handoff_source_label(&from_provider, from_host.as_ref());
        let handoff_context = format!(
            "[In-place handoff from {} ({})]\n{}\n[End handoff context]",
            from_who,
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
            let mut segment = json!({
                "provider": from_provider,
                "model": from_model,
                "sessionId": old_session,
                "endedAt": now(),
                "summary": truncate_chars(&auto_brief, 600),
            });
            if let Some(ref peer) = from_host {
                segment["agentHost"] = json!({"id": peer.id, "name": peer.name});
            }
            match record["segments"].as_array_mut() {
                Some(list) => list.push(segment),
                None => record["segments"] = json!([segment]),
            }
            record["provider"] = json!(target.provider);
            if let Some(fields) = record.as_object_mut() {
                fields.remove("reviewScope");
                match &target.host {
                    Some(host_doc) => {
                        fields.insert("agentHost".to_owned(), host_doc.clone());
                    }
                    None => {
                        fields.remove("agentHost");
                    }
                }
            }
            record["model"] = json!(target.model);
            record["thinkingOptionId"] = json!(target.thinking);
            record["currentModeId"] = json!(target_mode);
            record["availableModes"] = provider::modes(target.family);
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
        let mut handoff_item = json!({
            "type": "handoff",
            "fromProvider": from_provider,
            "fromModel": from_model,
            "toProvider": target.provider,
            "toModel": target.model,
            "summary": auto_brief,
            "at": now(),
        });
        if let Some(ref peer) = from_host {
            handoff_item["fromAgentHost"] = json!({"id": peer.id, "name": peer.name});
        }
        if let Some(ref hosted) = hosted {
            handoff_item["toAgentHost"] = hosted.said();
        }
        host.append(&agent_id, handoff_item)?;
        host.persist().map_err(|e| e.to_string())?;
        if let Some(old_host) = old_host_doc {
            peers::orphaned(&old_host);
        }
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
