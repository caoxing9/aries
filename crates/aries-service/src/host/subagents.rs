use super::{Host, text};
use crate::{history, provider, state::State};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn resolve_subagent_parent(state: &State, request: &Value) -> Result<String, String> {
    if let Some(tok) = request["token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let caller = crate::orchestration::agent_by_token(state, tok)?;
        if let Some(explicit) = request["parentAgentId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && explicit != caller
        {
            return Err("parentAgentId does not match authenticated agent token".into());
        }
        return Ok(caller);
    }
    text(request, "parentAgentId").map(str::to_owned)
}

fn fill_empty(entry: &mut Value, key: &str, value: &str, changed: &mut bool) {
    if entry[key].as_str().is_none_or(|s| s.is_empty()) {
        entry[key] = json!(value);
        *changed = true;
    }
}

impl Host {
    pub(super) fn sync_antigravity_subagents_from_disk(&mut self, agent: &str) {
        let Some((provider, session, is_running)) =
            self.state.agents.get(agent).and_then(|record| {
                Some((
                    record["provider"].as_str()?.to_owned(),
                    record
                        .pointer("/persistence/sessionId")?
                        .as_str()?
                        .to_owned(),
                    record["status"].as_str() == Some("running"),
                ))
            })
        else {
            return;
        };
        let Ok(config) = crate::config::read(&self.home) else {
            return;
        };
        let settings = &config["providers"][&provider];
        if provider::family(&provider, settings) != Some("antigravity") {
            return;
        }
        let Some(roster) = history::antigravity_swarm_roster(settings, &session) else {
            return;
        };
        let mut changed = false;
        let dismissed: HashSet<String> = self
            .state
            .dismissed_subagents
            .get(agent)
            .into_iter()
            .flatten()
            .cloned()
            .collect();
        let list = self.state.subagents.entry(agent.to_owned()).or_default();
        for member in roster.members {
            let disk_id = format!("swarm:{}", member.conversation_id);
            if dismissed.contains(&member.conversation_id) || dismissed.contains(&disk_id) {
                continue;
            }
            let expected_title = format!("@{}", member.name);
            let suffix = format!(":{}", member.name);
            let existing = list.iter_mut().find(|s| {
                s["conversationId"].as_str() == Some(member.conversation_id.as_str())
                    || s["title"]
                        .as_str()
                        .is_some_and(|t| t.eq_ignore_ascii_case(&expected_title))
                    || s["id"].as_str().is_some_and(|id| id.ends_with(&suffix))
            });
            let resolve_disk_state = || {
                let (transcript_state, transcript_model) =
                    history::antigravity_transcript_tail_state(settings, &member.conversation_id);
                let model = member.model.clone().or(transcript_model);
                let status = if member.killed_or_stopped {
                    "canceled"
                } else if let Some(state) = transcript_state {
                    state
                } else if member.parked {
                    "completed"
                } else if member.working {
                    "running"
                } else {
                    "completed"
                };
                (status, model)
            };
            if let Some(entry) = existing {
                fill_empty(
                    entry,
                    "conversationId",
                    &member.conversation_id,
                    &mut changed,
                );
                if entry["swarm"] != true {
                    entry["swarm"] = json!(true);
                    changed = true;
                }
                if let Some(title) = roster.title.as_deref() {
                    fill_empty(entry, "swarmTitle", title, &mut changed);
                }
                let (next_status, next_model) = if !is_running {
                    let (status, model) = resolve_disk_state();
                    (Some(status), model)
                } else {
                    (
                        member.killed_or_stopped.then_some("canceled"),
                        member.model.clone(),
                    )
                };
                if let Some(status) = next_status
                    && entry["status"].as_str() != Some(status)
                {
                    entry["status"] = json!(status);
                    changed = true;
                }
                if let Some(model) = next_model.as_deref() {
                    fill_empty(entry, "model", model, &mut changed);
                }
            } else if !is_running {
                let (status, model) = resolve_disk_state();
                let mut parts = vec!["swarm".to_owned()];
                if let Some(m) = model.as_deref() {
                    parts.push(m.to_owned());
                }
                if member.role != "worker" && !member.role.is_empty() {
                    parts.push(member.role.clone());
                }
                let mut entry = json!({
                    "id": format!("swarm:{}", member.conversation_id),
                    "parentAgentId": agent,
                    "title": expected_title,
                    "subtitle": parts.join(" · "),
                    "status": status,
                    "conversationId": member.conversation_id,
                    "swarm": true,
                });
                if let Some(model) = model.as_deref() {
                    entry["model"] = json!(model);
                }
                if let Some(title) = roster.title.as_deref() {
                    entry["swarmTitle"] = json!(title);
                }
                list.push(entry);
                changed = true;
            }
        }
        if changed {
            if let Err(error) = self.persist() {
                eprintln!("Saving synced Antigravity swarm subagents: {error}");
            }
            self.maybe_publish_turn_subagents(agent);
        }
    }

    pub(super) fn provider_subagent(&mut self, agent: &str, call: &str) -> Option<Vec<Value>> {
        let (provider, session) = {
            let record = self.state.agents.get(agent)?;
            (
                record["provider"].as_str()?.to_owned(),
                record
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
        };
        let config = crate::config::read(&self.home).ok()?;
        let settings = &config["providers"][&provider];
        match provider::family(&provider, settings)? {
            "claude" => history::claude_subagent(settings, session.as_deref()?, call)
                .filter(|items| !items.is_empty()),
            "antigravity" => {
                let existing = self
                    .state
                    .subagents
                    .get(agent)
                    .and_then(|list| list.iter().find(|s| s["id"] == call))
                    .map(|s| {
                        (
                            s["conversationId"]
                                .as_str()
                                .filter(|v| !v.is_empty())
                                .map(str::to_owned),
                            s["title"].as_str().map(str::to_owned),
                            s["swarm"] == true
                                || s["subtitle"].as_str().is_some_and(|sub| {
                                    sub.to_ascii_lowercase().starts_with("swarm")
                                }),
                        )
                    });
                let (known_cid, title_hint, swarm_hint) = existing.unwrap_or((None, None, false));
                let conv_id = if let Some(cid) = known_cid {
                    cid
                } else if let Some(root_session) = session.as_deref()
                    && let Some(resolved) = history::resolve_antigravity_subagent_conversation_id(
                        settings,
                        root_session,
                        call,
                        title_hint.as_deref(),
                        swarm_hint,
                    )
                {
                    if let Some(entry) = self
                        .state
                        .subagents
                        .get_mut(agent)
                        .and_then(|list| list.iter_mut().find(|s| s["id"] == call))
                    {
                        entry["conversationId"] = json!(resolved);
                        let _ = self.persist();
                    }
                    resolved
                } else {
                    call.to_owned()
                };
                history::antigravity_subagent(settings, &conv_id).filter(|items| !items.is_empty())
            }
            _ => None,
        }
    }

    pub(super) fn provider_pictures(&self, agent: &str, message: &str, text: &str) -> Vec<Value> {
        let Some(record) = self.state.agents.get(agent) else {
            return Vec::new();
        };
        let (Some(session), Some(provider)) = (
            record
                .pointer("/persistence/sessionId")
                .and_then(Value::as_str),
            record["provider"].as_str(),
        ) else {
            return Vec::new();
        };
        let Ok(config) = crate::config::read(&self.home) else {
            return Vec::new();
        };
        let settings = &config["providers"][provider];
        match provider::family(provider, settings) {
            Some("claude") if !message.is_empty() => {
                history::claude_pictures(settings, session, message)
            }
            Some("codex") => history::codex_pictures(settings, session, message, text),
            _ => Vec::new(),
        }
    }

    pub(super) fn is_subagent_dismissed(
        &self,
        agent: &str,
        id: &str,
        conversation_id: Option<&str>,
    ) -> bool {
        let Some(dismissed) = self.state.dismissed_subagents.get(agent) else {
            return false;
        };
        dismissed.iter().any(|entry| {
            entry == id || conversation_id.is_some_and(|cid| !cid.is_empty() && entry == cid)
        })
    }

    pub(super) fn undismiss_subagent(
        &mut self,
        agent: &str,
        id: &str,
        conversation_id: Option<&str>,
    ) {
        if let Some(dismissed) = self.state.dismissed_subagents.get_mut(agent) {
            dismissed.retain(|entry| {
                entry != id && !conversation_id.is_some_and(|cid| !cid.is_empty() && entry == cid)
            });
            if dismissed.is_empty() {
                self.state.dismissed_subagents.remove(agent);
            }
        }
    }

    pub(super) fn delete_provider_subagents(
        &mut self,
        parent: &str,
        requested_ids: &[String],
        all: bool,
        force: bool,
    ) -> Result<Value, String> {
        self.sync_antigravity_subagents_from_disk(parent);
        if !all && requested_ids.is_empty() {
            return Err("Specify subagentId, subagentIds, or all: true".into());
        }
        let current = self
            .state
            .subagents
            .get(parent)
            .cloned()
            .unwrap_or_default();
        if !all {
            for req_id in requested_ids {
                let Some(entry) = current
                    .iter()
                    .find(|s| s["id"].as_str() == Some(req_id.as_str()))
                else {
                    return Err(format!("Sub-agent '{req_id}' not found"));
                };
                if entry["status"].as_str() == Some("running") && !force {
                    return Err(format!(
                        "Sub-agent '{req_id}' is still running; stop it first or pass force: true"
                    ));
                }
            }
        }

        let target_set: HashSet<&str> = requested_ids.iter().map(String::as_str).collect();
        let mut deleted_ids: Vec<String> = Vec::new();
        let mut skipped_running_ids: Vec<String> = Vec::new();
        let mut dismissed_keys: Vec<String> = Vec::new();
        let mut kept: Vec<Value> = Vec::with_capacity(current.len());

        for entry in current {
            let id = entry["id"].as_str().unwrap_or_default().to_owned();
            let running = entry["status"].as_str() == Some("running");
            let selected = all || target_set.contains(id.as_str());
            if selected {
                if running && !force {
                    skipped_running_ids.push(id);
                    kept.push(entry);
                    continue;
                }
                if !id.is_empty() {
                    deleted_ids.push(id.clone());
                    dismissed_keys.push(id);
                }
                if let Some(cid) = entry["conversationId"].as_str().filter(|s| !s.is_empty()) {
                    dismissed_keys.push(cid.to_owned());
                }
            } else {
                kept.push(entry);
            }
        }

        let remaining = kept.len();
        if !deleted_ids.is_empty() {
            if kept.is_empty() {
                self.state.subagents.remove(parent);
            } else {
                self.state.subagents.insert(parent.to_owned(), kept);
            }
            let dismissed = self
                .state
                .dismissed_subagents
                .entry(parent.to_owned())
                .or_default();
            for key in dismissed_keys {
                if !dismissed.contains(&key) {
                    dismissed.push(key);
                }
            }
            for id in &deleted_ids {
                let key = format!("{parent}/{id}");
                self.storage.timelines.remove(&key);
                self.storage.timeline_lru.remove(&key);
                self.storage.dirty_timelines.remove(&key);
            }
            self.persist().map_err(|error| error.to_string())?;
            self.publish(
                "agent.provider_subagents.update",
                json!({
                    "kind": "remove",
                    "parentAgentId": parent,
                    "subagentIds": deleted_ids,
                }),
            );
            self.maybe_publish_turn_subagents(parent);
        }

        Ok(json!({
            "parentAgentId": parent,
            "deletedIds": deleted_ids,
            "skippedRunningIds": skipped_running_ids,
            "remaining": remaining,
        }))
    }

    pub(super) fn subagent(&mut self, agent: &str, known: &Value) {
        let Some(id) = known["id"].as_str() else {
            return;
        };
        let cid = known["conversationId"].as_str().filter(|s| !s.is_empty());
        if self.is_subagent_dismissed(agent, id, cid) {
            if known["status"].as_str() == Some("running") {
                self.undismiss_subagent(agent, id, cid);
            } else {
                return;
            }
        }
        let existing_pos = self
            .state
            .subagents
            .get(agent)
            .and_then(|started| started.iter().position(|record| record["id"] == id));
        let needs_origin_turn_key = existing_pos.is_none()
            && known["originTurnKey"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty());
        let origin_turn_key = if needs_origin_turn_key {
            self.current_turn_key(agent)
        } else {
            None
        };
        let started = self.state.subagents.entry(agent.to_owned()).or_default();
        let at = existing_pos.unwrap_or_else(|| {
            started.push(json!({"id":id,"parentAgentId":agent}));
            started.len() - 1
        });
        for (key, value) in known
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, value)| !value.is_null())
        {
            if key == "originTurnKey"
                && started[at]["originTurnKey"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
            {
                continue;
            }
            started[at][key] = value.clone();
        }
        if let Some(turn_key) = origin_turn_key
            && started[at]["originTurnKey"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
        {
            started[at]["originTurnKey"] = json!(turn_key);
        }
        let record = started[at].clone();
        self.publish(
            "agent.provider_subagents.update",
            json!({"kind":"upsert","subagent":record}),
        );
        self.maybe_publish_turn_subagents(agent);
    }
}
