use super::super::{Emit, Event};
use super::swarm::{is_mcp_tool_call, tool_named};
use super::tools::{call_output_text, call_status, first_line_trimmed, is_terminal_call_status};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug)]
pub(super) enum CachedChildLaunch {
    Found(String, String),
    Missing(Option<std::time::SystemTime>),
}

#[derive(Clone, Debug)]
pub(super) struct TrackedSubagent {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) subtitle: String,
    pub(super) status: String,
    pub(super) conversation_id: Option<String>,
    pub(super) model: Option<String>,
    pub(super) swarm_name: Option<String>,
    pub(super) swarm_title: Option<String>,
    pub(super) last_log_len: u64,
    pub(super) last_seen_file_len: u64,
    pub(super) log_lines: usize,
    pub(super) woke_at_lines: usize,
    pub(super) cursor: crate::history::AntigravityTranscriptCursor,
}

pub(super) struct SubagentTracker {
    pub(super) subagents: HashMap<String, TrackedSubagent>,
    pub(super) subagent_order: Vec<String>,
    pub(super) swarm_roster: HashMap<String, String>,
    pub(super) swarm_title: Option<String>,
    pub(super) conv_to_subagent: HashMap<String, String>,
    pub(super) child_launch_cache: HashMap<String, CachedChildLaunch>,
}

impl SubagentTracker {
    pub(super) fn new() -> Self {
        Self {
            subagents: HashMap::new(),
            subagent_order: Vec::new(),
            swarm_roster: HashMap::new(),
            swarm_title: None,
            conv_to_subagent: HashMap::new(),
            child_launch_cache: HashMap::new(),
        }
    }

    pub(super) fn clear_on_close(&mut self) {
        self.subagents.clear();
        self.subagent_order.clear();
        self.swarm_roster.clear();
        self.swarm_title = None;
        self.conv_to_subagent.clear();
        self.child_launch_cache.clear();
    }

    pub(super) fn emit_subagent(emit: &mut Emit, sub: &TrackedSubagent) {
        let mut payload = json!({
            "id": sub.id,
            "title": sub.title,
            "subtitle": sub.subtitle,
            "status": sub.status,
            "conversationId": sub.conversation_id,
        });
        if let Some(model) = sub.model.as_deref().filter(|s| !s.is_empty()) {
            payload["model"] = json!(model);
        }
        if sub.swarm_name.is_some() {
            payload["swarm"] = json!(true);
            if let Some(title) = sub.swarm_title.as_deref().filter(|s| !s.is_empty()) {
                payload["swarmTitle"] = json!(title);
            }
        }
        emit(Event::Subagent(payload));
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn upsert_with_model(
        &mut self,
        id: &str,
        title: Option<String>,
        subtitle: Option<String>,
        status: Option<&str>,
        conversation_id: Option<String>,
        swarm_name: Option<String>,
        model: Option<String>,
        emit: &mut Emit,
    ) {
        let is_new = !self.subagents.contains_key(id);
        let mut changed = is_new;
        let current_swarm_title = self.swarm_title.clone();
        let entry = self
            .subagents
            .entry(id.to_owned())
            .or_insert_with(|| TrackedSubagent {
                id: id.to_owned(),
                title: title.clone().unwrap_or_else(|| "Subagent".to_owned()),
                subtitle: subtitle.clone().unwrap_or_default(),
                status: status.unwrap_or("running").to_owned(),
                conversation_id: None,
                model: None,
                swarm_name: None,
                swarm_title: None,
                last_log_len: 0,
                last_seen_file_len: 0,
                log_lines: 0,
                woke_at_lines: 0,
                cursor: Default::default(),
            });
        if is_new {
            self.subagent_order.push(id.to_owned());
        }
        if let Some(title) = title.filter(|s| !s.is_empty())
            && entry.title != title
        {
            entry.title = title;
            changed = true;
        }
        if let Some(subtitle) = subtitle
            && !subtitle.is_empty()
            && entry.subtitle != subtitle
        {
            entry.subtitle = subtitle;
            changed = true;
        }
        if let Some(status) = status
            && entry.status != status
        {
            entry.status = status.to_owned();
            changed = true;
        }
        if let Some(cid) = conversation_id.filter(|s| !s.is_empty()) {
            if entry.conversation_id.as_deref() != Some(cid.as_str()) {
                entry.conversation_id = Some(cid.clone());
                changed = true;
            }
            self.conv_to_subagent.insert(cid, id.to_owned());
        }
        if let Some(model) = model.filter(|s| !s.is_empty())
            && entry.model.as_deref() != Some(model.as_str())
        {
            entry.model = Some(model);
            changed = true;
        }
        if let Some(name) = swarm_name.filter(|s| !s.is_empty()) {
            if entry.swarm_name.as_deref() != Some(name.as_str()) {
                entry.swarm_name = Some(name.clone());
                changed = true;
            }
            if entry.swarm_title != current_swarm_title {
                entry.swarm_title = current_swarm_title;
                changed = true;
            }
            self.swarm_roster.insert(name, id.to_owned());
        }
        if changed {
            Self::emit_subagent(emit, entry);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn upsert(
        &mut self,
        id: &str,
        title: Option<String>,
        subtitle: Option<String>,
        status: Option<&str>,
        conversation_id: Option<String>,
        swarm_name: Option<String>,
        emit: &mut Emit,
    ) {
        self.upsert_with_model(
            id,
            title,
            subtitle,
            status,
            conversation_id,
            swarm_name,
            None,
            emit,
        );
    }

    pub(super) fn has_running(&self) -> bool {
        self.subagents.values().any(|sub| sub.status == "running")
    }

    pub(super) fn has_pollable(&self) -> bool {
        self.subagents.values().any(|sub| {
            sub.status == "running"
                || (sub.conversation_id.is_none()
                    && !matches!(sub.status.as_str(), "failed" | "canceled"))
                || (sub.swarm_name.is_some() && sub.status != "canceled")
        })
    }

    pub(super) fn sync_from_disk(
        &mut self,
        adopt_unseen: bool,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) {
        let Some(root_session) = root_session else {
            return;
        };

        if let Some(roster) = crate::history::antigravity_swarm_roster(settings, root_session) {
            if let Some(title) = roster.title.filter(|t| !t.is_empty())
                && self.swarm_title.as_deref() != Some(title.as_str())
            {
                self.swarm_title = Some(title.clone());
                for sub_id in &self.subagent_order {
                    if let Some(entry) = self.subagents.get_mut(sub_id)
                        && entry.swarm_name.is_some()
                        && entry.swarm_title.as_deref() != Some(title.as_str())
                    {
                        entry.swarm_title = Some(title.clone());
                        Self::emit_subagent(emit, entry);
                    }
                }
            }
            for member in roster.members {
                let existing_id = self
                    .swarm_roster
                    .get(&member.name)
                    .or_else(|| self.conv_to_subagent.get(&member.conversation_id))
                    .cloned();
                let sub_id = match existing_id {
                    Some(id) => id,
                    None if adopt_unseen => format!("swarm:{}", member.conversation_id),
                    None => continue,
                };
                let has_transcript =
                    crate::history::antigravity_has_transcript(settings, &member.conversation_id);
                let next_status = if member.killed_or_stopped {
                    Some("canceled")
                } else if !has_transcript {
                    if member.parked {
                        Some("completed")
                    } else if member.working {
                        Some("running")
                    } else {
                        None
                    }
                } else {
                    None
                };
                let existing = self.subagents.get(&sub_id);
                let title = if existing.is_some() {
                    None
                } else {
                    Some(format!("@{}", member.name))
                };
                let subtitle = if existing.is_none_or(|s| s.subtitle.is_empty()) {
                    let mut parts = vec!["swarm".to_owned()];
                    if let Some(m) = member.model.as_deref() {
                        parts.push(m.to_owned());
                    }
                    if member.role != "worker" && !member.role.is_empty() {
                        parts.push(member.role.clone());
                    }
                    Some(parts.join(" · "))
                } else {
                    None
                };
                self.upsert_with_model(
                    &sub_id,
                    title,
                    subtitle,
                    next_status,
                    Some(member.conversation_id),
                    Some(member.name),
                    member.model,
                    emit,
                );
            }
        }

        let active_known: Vec<(String, String)> = self
            .subagents
            .values()
            .filter_map(|s| {
                (s.status != "canceled")
                    .then(|| {
                        s.conversation_id
                            .as_ref()
                            .map(|cid| (s.id.clone(), cid.clone()))
                    })
                    .flatten()
            })
            .collect();
        for (sub_id, cid) in active_known {
            if crate::history::antigravity_subagent_is_killed(settings, root_session, &cid) {
                self.upsert(&sub_id, None, None, Some("canceled"), None, None, emit);
            }
        }

        let need_resolution = self.subagents.values().any(|s| {
            s.conversation_id.is_none() && !matches!(s.status.as_str(), "failed" | "canceled")
        });
        if !need_resolution {
            return;
        }
        let detached = crate::history::antigravity_detached_subagents(settings, root_session);
        for child in detached {
            if self.conv_to_subagent.contains_key(&child.conversation_id) {
                continue;
            }
            let cached = match self.child_launch_cache.get(&child.conversation_id) {
                Some(CachedChildLaunch::Found(call_id, tool_name)) => {
                    Some((call_id.clone(), tool_name.clone()))
                }
                Some(CachedChildLaunch::Missing(prev_mtime)) => {
                    let cur_mtime = crate::history::antigravity_child_inbox_mtime(
                        settings,
                        &child.conversation_id,
                    );
                    if cur_mtime == *prev_mtime {
                        None
                    } else {
                        let fresh = crate::history::antigravity_child_launch_call(
                            settings,
                            root_session,
                            &child.conversation_id,
                        );
                        let next_cache = match &fresh {
                            Some((cid, name)) => {
                                CachedChildLaunch::Found(cid.clone(), name.clone())
                            }
                            None => CachedChildLaunch::Missing(cur_mtime),
                        };
                        self.child_launch_cache
                            .insert(child.conversation_id.clone(), next_cache);
                        fresh
                    }
                }
                None => {
                    let cur_mtime = crate::history::antigravity_child_inbox_mtime(
                        settings,
                        &child.conversation_id,
                    );
                    let fresh = crate::history::antigravity_child_launch_call(
                        settings,
                        root_session,
                        &child.conversation_id,
                    );
                    let next_cache = match &fresh {
                        Some((cid, name)) => CachedChildLaunch::Found(cid.clone(), name.clone()),
                        None => CachedChildLaunch::Missing(cur_mtime),
                    };
                    self.child_launch_cache
                        .insert(child.conversation_id.clone(), next_cache);
                    fresh
                }
            };
            let Some((launch_call_id, launch_tool_name)) = cached else {
                continue;
            };
            let target_id = if launch_tool_name == "swarm" {
                child
                    .swarm_name
                    .as_deref()
                    .and_then(|name| {
                        self.swarm_roster.get(name).cloned().or_else(|| {
                            let multi = format!("{launch_call_id}:{name}");
                            self.subagents.contains_key(&multi).then_some(multi)
                        })
                    })
                    .or_else(|| {
                        self.subagents
                            .contains_key(&launch_call_id)
                            .then_some(launch_call_id)
                    })
            } else {
                self.subagents
                    .contains_key(&launch_call_id)
                    .then_some(launch_call_id)
            };
            if let Some(sub_id) = target_id {
                let status = child.killed.then_some("canceled");
                self.upsert(
                    &sub_id,
                    None,
                    None,
                    status,
                    Some(child.conversation_id),
                    child.swarm_name,
                    emit,
                );
            }
        }
    }

    pub(super) fn note_forwarded_child_activity(
        &mut self,
        child_cid: &str,
        adopt_unseen: bool,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) {
        if !self.conv_to_subagent.contains_key(child_cid) {
            self.sync_from_disk(adopt_unseen, settings, root_session, emit);
        }
        if let Some(sub_id) = self.conv_to_subagent.get(child_cid).cloned()
            && self
                .subagents
                .get(&sub_id)
                .is_some_and(|s| s.status == "completed")
        {
            self.upsert(&sub_id, None, None, Some("running"), None, None, emit);
        }
    }

    pub(super) fn poll(
        &mut self,
        adopt_unseen: bool,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) {
        self.sync_from_disk(adopt_unseen, settings, root_session, emit);
        for id in &self.subagent_order {
            let Some(entry) = self.subagents.get_mut(id) else {
                continue;
            };
            let poll = entry.status == "running"
                || (entry.swarm_name.is_some() && entry.status != "canceled");
            let Some(cid) = entry.conversation_id.as_deref().filter(|_| poll) else {
                continue;
            };
            let Some(read_chunk) = crate::history::read_antigravity_transcript_chunk(
                settings,
                cid,
                entry.last_log_len,
                entry.last_seen_file_len,
            ) else {
                continue;
            };
            let (base_lines, woke_at) = if read_chunk.rewound {
                entry.woke_at_lines = 0;
                entry.cursor = crate::history::AntigravityTranscriptCursor::default();
                (0usize, 0usize)
            } else {
                (entry.log_lines, entry.woke_at_lines)
            };
            let actual_end = read_chunk.start_offset + read_chunk.bytes.len() as u64;
            let (consumed, total_lines, next_state) =
                crate::history::antigravity_transcript_step_with_cursor(
                    &read_chunk.bytes,
                    base_lines,
                    woke_at,
                    &mut entry.cursor,
                );
            let mut changed = false;
            entry.last_log_len = read_chunk.start_offset + consumed as u64;
            entry.last_seen_file_len = actual_end;
            entry.log_lines = total_lines;
            if let Some(model) = entry.cursor.last_model.as_deref()
                && entry.model.as_deref() != Some(model)
            {
                entry.model = Some(model.to_owned());
                changed = true;
            }
            if let Some(next) = next_state
                && entry.status != next
            {
                entry.status = next.to_owned();
                changed = true;
            }
            if changed {
                Self::emit_subagent(emit, entry);
            }
        }
    }

    pub(super) fn settle(
        &mut self,
        ended: &str,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) {
        if ended == "completed" {
            self.poll(true, settings, root_session, emit);
            let ids = self.subagent_order.clone();
            for id in ids {
                let should_complete = self.subagents.get(&id).is_some_and(|sub| {
                    if sub.status != "running" || sub.swarm_name.is_some() {
                        return false;
                    }
                    match &sub.conversation_id {
                        Some(cid) => !crate::history::antigravity_has_transcript(settings, cid),
                        None => true,
                    }
                });
                if should_complete {
                    self.upsert(&id, None, None, Some("completed"), None, None, emit);
                }
            }
            return;
        }
        let ids = self.subagent_order.clone();
        for id in ids {
            if self
                .subagents
                .get(&id)
                .is_some_and(|sub| sub.status == "running")
            {
                self.upsert(&id, None, None, Some(ended), None, None, emit);
            }
        }
    }

    pub(super) fn handle_invoke_subagent(
        &mut self,
        id: &str,
        call: &Value,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) -> Value {
        let input = &call["rawInput"];
        let role = input["Role"]
            .as_str()
            .or_else(|| input["role"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let type_name = input["TypeName"]
            .as_str()
            .or_else(|| input["type_name"].as_str())
            .or_else(|| input["typeName"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prompt = input["Prompt"]
            .as_str()
            .or_else(|| input["prompt"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let model = input["Model"]
            .as_str()
            .or_else(|| input["model"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "inherit");
        let title = role
            .or(type_name)
            .map(str::to_owned)
            .unwrap_or_else(|| "Subagent".to_owned());
        let subtitle = match (type_name, model) {
            (Some(t), Some(m)) => format!("{t} · {m}"),
            (Some(t), None) => t.to_owned(),
            (None, Some(m)) => m.to_owned(),
            (None, None) => String::new(),
        };
        let status = call_status(call);
        let conv_id = extract_conversation_id(call);
        let should_track = input.is_object()
            || conv_id.is_some()
            || is_terminal_call_status(call["status"].as_str());
        if should_track {
            let sub_status = match status {
                "failed" => Some("failed"),
                "canceled" => Some("canceled"),
                _ => {
                    if self.subagents.contains_key(id) {
                        None
                    } else {
                        Some("running")
                    }
                }
            };
            self.upsert_with_model(
                id,
                Some(title.clone()),
                Some(subtitle),
                sub_status,
                conv_id.clone(),
                None,
                model.map(str::to_owned),
                emit,
            );
            if conv_id.is_none() && status == "completed" {
                self.sync_from_disk(false, settings, root_session, emit);
            }
        }
        let desc = match (role, prompt) {
            (Some(r), _) => r.to_owned(),
            (None, Some(p)) => first_line_trimmed(p, 160),
            (None, None) => title,
        };
        let output = call_output_text(call);
        let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
        let mut detail = json!({
            "type": "sub_agent",
            "subAgentType": type_name.unwrap_or_default(),
            "description": desc,
            "log": "",
        });
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            detail["subagentIds"] = json!([trimmed]);
        }
        super::super::tool(id, "Subagent", status, detail, err)
    }

    pub(super) fn handle_manage_subagents(
        &mut self,
        call: &Value,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) {
        if call_status(call) == "failed" {
            return;
        }
        let input = &call["rawInput"];
        match input["Action"]
            .as_str()
            .or_else(|| input["action"].as_str())
        {
            Some("kill") => {
                let cids: Vec<&str> = input["ConversationIds"]
                    .as_array()
                    .or_else(|| input["conversation_ids"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                if cids
                    .iter()
                    .any(|cid| !self.conv_to_subagent.contains_key(*cid))
                {
                    self.sync_from_disk(false, settings, root_session, emit);
                }
                for cid in cids {
                    if let Some(sub_id) = self.conv_to_subagent.get(cid).cloned() {
                        self.upsert(&sub_id, None, None, Some("canceled"), None, None, emit);
                    }
                }
            }
            Some("kill_all") => {
                let ids = self.subagent_order.clone();
                for id in ids {
                    if self
                        .subagents
                        .get(&id)
                        .is_some_and(|s| s.status == "running" && s.swarm_name.is_none())
                    {
                        self.upsert(&id, None, None, Some("canceled"), None, None, emit);
                    }
                }
            }
            _ => {}
        }
    }

    pub(super) fn handle_send_message(
        &mut self,
        call: &Value,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) {
        if call_status(call) == "failed" {
            return;
        }
        let input = &call["rawInput"];
        let Some(recipient) = input["Recipient"]
            .as_str()
            .or_else(|| input["recipient"].as_str())
        else {
            return;
        };
        if !self.conv_to_subagent.contains_key(recipient) {
            self.sync_from_disk(false, settings, root_session, emit);
        }
        let Some(sub_id) = self.conv_to_subagent.get(recipient).cloned() else {
            return;
        };
        if self
            .subagents
            .get(&sub_id)
            .is_some_and(|entry| entry.status != "running")
        {
            let (prev_offset, prev_seen, prev_lines, prev_cursor) = self
                .subagents
                .get(&sub_id)
                .map(|entry| {
                    (
                        entry.last_log_len,
                        entry.last_seen_file_len,
                        entry.log_lines,
                        entry.cursor.clone(),
                    )
                })
                .unwrap_or_default();
            let (new_offset, new_seen_len, line_count, new_cursor) =
                match crate::history::read_antigravity_transcript_chunk(
                    settings,
                    recipient,
                    prev_offset,
                    u64::MAX,
                ) {
                    Some(read_chunk) => {
                        let (base_lines, mut cursor) = if read_chunk.rewound {
                            (
                                0usize,
                                crate::history::AntigravityTranscriptCursor::default(),
                            )
                        } else {
                            (prev_lines, prev_cursor)
                        };
                        let actual_end = read_chunk.start_offset + read_chunk.bytes.len() as u64;
                        let (consumed, total_lines, _) =
                            crate::history::antigravity_transcript_step_with_cursor(
                                &read_chunk.bytes,
                                base_lines,
                                0,
                                &mut cursor,
                            );
                        (
                            read_chunk.start_offset + consumed as u64,
                            actual_end,
                            total_lines,
                            cursor,
                        )
                    }
                    None => (prev_offset, prev_seen, prev_lines, prev_cursor),
                };
            if let Some(entry) = self.subagents.get_mut(&sub_id) {
                entry.woke_at_lines = line_count;
                entry.log_lines = line_count;
                entry.last_log_len = new_offset;
                entry.last_seen_file_len = new_seen_len;
                entry.cursor = new_cursor;
            }
            self.upsert(&sub_id, None, None, Some("running"), None, None, emit);
        }
    }

    pub(super) fn child_label(&self, child_cid: &str) -> Option<String> {
        self.conv_to_subagent
            .get(child_cid)
            .and_then(|sub_id| self.subagents.get(sub_id))
            .map(|sub| sub.title.clone())
            .filter(|s| !s.is_empty())
    }
}

pub(super) fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &c) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return false;
            }
        } else if !c.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

pub(super) fn extract_uuids(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    if bytes.len() < 36 {
        return out;
    }
    let mut i = 0;
    while i + 36 <= bytes.len() {
        let prev_ok = i == 0 || !bytes[i - 1].is_ascii_hexdigit();
        let next_ok = i + 36 == bytes.len() || !bytes[i + 36].is_ascii_hexdigit();
        if prev_ok
            && next_ok
            && let Ok(cand) = std::str::from_utf8(&bytes[i..i + 36])
            && is_uuid(cand)
        {
            let owned = cand.to_owned();
            if !out.contains(&owned) {
                out.push(owned);
            }
            i += 36;
            continue;
        }
        i += 1;
    }
    out
}

pub(super) fn extract_conversation_id(call: &Value) -> Option<String> {
    for key in [
        "conversationId",
        "conversation_id",
        "sessionId",
        "session_id",
    ] {
        if let Some(id) = call["rawOutput"][key].as_str().filter(|s| is_uuid(s)) {
            return Some(id.to_owned());
        }
    }
    let text = call_output_text(call);
    if let Some(after) = text.split_once("\"conversationId\"").map(|(_, r)| r)
        && let Some(id) = extract_uuids(after).into_iter().next()
    {
        return Some(id);
    }
    extract_uuids(&text).into_iter().next()
}

pub(super) fn extract_worker_conversation_ids(
    call: &Value,
    names: &[String],
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if names.is_empty() {
        return map;
    }
    if names.len() == 1 {
        if let Some(cid) = extract_conversation_id(call) {
            map.insert(names[0].clone(), cid);
        }
        return map;
    }
    let text = call_output_text(call);
    for line in text.lines() {
        let uuids = extract_uuids(line);
        if uuids.is_empty() {
            continue;
        }
        for name in names {
            if !map.contains_key(name)
                && (line.contains(&format!("@{name}"))
                    || line.contains(&format!("\"{name}\""))
                    || line.split_whitespace().any(|w| {
                        w.trim_matches(|c: char| {
                            matches!(c, '@' | ':' | ',' | '(' | ')' | '[' | ']' | '`' | '"')
                        }) == name
                    }))
            {
                map.insert(name.clone(), uuids[0].clone());
                break;
            }
        }
    }
    if map.is_empty() {
        let uuids = extract_uuids(&text);
        if uuids.len() == names.len() {
            for (name, cid) in names.iter().zip(uuids) {
                map.insert(name.clone(), cid);
            }
        }
    }
    map
}

pub(super) fn forwarded_child_tool_session_id<'a>(
    tool_call_id: &'a str,
    root_session_id: Option<&str>,
) -> Option<&'a str> {
    let (prefix, rest) = tool_call_id.split_once(':')?;
    if rest.is_empty() || !is_uuid(prefix) || root_session_id == Some(prefix) {
        return None;
    }
    Some(prefix)
}

pub(super) fn is_invoke_subagent_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let input = &call["rawInput"];
    tool_named(call, "invoke_subagent")
        || tool_named(call, "start_subagent")
        || (input["TypeName"].is_string()
            && input["Role"].is_string()
            && input["Prompt"].is_string())
        || (input["type_name"].is_string()
            && input["role"].is_string()
            && input["prompt"].is_string())
}

pub(super) fn is_manage_subagents_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let input = &call["rawInput"];
    let title_lc = call["title"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    tool_named(call, "manage_subagents")
        || (input["Action"]
            .as_str()
            .is_some_and(|a| matches!(a, "list" | "kill" | "kill_all"))
            && (input.get("ConversationIds").is_some() || title_lc.contains("subagent")))
}

pub(super) fn is_send_message_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let input = &call["rawInput"];
    tool_named(call, "send_message")
        || (input["Recipient"].is_string() && input["Message"].is_string())
}
