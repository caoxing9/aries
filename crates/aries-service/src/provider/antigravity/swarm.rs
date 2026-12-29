use super::super::Emit;
use super::subagents::{SubagentTracker, extract_uuids, extract_worker_conversation_ids};
use super::tools::{call_output_text, call_status, first_line_trimmed};
use serde_json::{Value, json};

pub(super) fn is_mcp_tool_call(call: &Value) -> bool {
    call["_meta"]["is_mcp_tool_call"] == true
}

pub(super) fn swarm_meta_tool(call: &Value) -> Option<&str> {
    call["_meta"]["antigravity"]["swarm"]["tool"].as_str()
}

pub(super) fn tool_named(call: &Value, expected: &str) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let title = call["title"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('?');
    if title == expected {
        return true;
    }
    for prefix in ["default_api:", "Run ", "Running "] {
        if let Some(rest) = title.strip_prefix(prefix)
            && (rest == expected || rest.strip_prefix("default_api:") == Some(expected))
        {
            return true;
        }
    }
    title.ends_with(&format!(":{expected}"))
}

pub(super) fn is_swarm_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    if swarm_meta_tool(call) == Some("swarm") {
        return true;
    }
    let input = &call["rawInput"];
    let title_lc = call["title"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    tool_named(call, "swarm")
        || (input["action"].as_str().is_some_and(|a| {
            matches!(
                a,
                "status" | "models" | "add" | "model" | "kill" | "title" | "channel" | "join"
            )
        }) && (title_lc.contains("swarm")
            || input.get("brief").is_some()
            || input.get("tasks").is_some()
            || input.get("workspace").is_some()
            || input.get("fork").is_some()))
}

pub(super) fn is_post_message_call(call: &Value) -> bool {
    !is_mcp_tool_call(call)
        && (swarm_meta_tool(call) == Some("post_message") || tool_named(call, "post_message"))
}

pub(super) fn is_read_board_call(call: &Value) -> bool {
    !is_mcp_tool_call(call)
        && (swarm_meta_tool(call) == Some("read_board") || tool_named(call, "read_board"))
}

pub(super) fn is_swarm_wait_call(call: &Value) -> bool {
    !is_mcp_tool_call(call)
        && (swarm_meta_tool(call) == Some("swarm_wait") || tool_named(call, "swarm_wait"))
}

pub(super) fn is_run_workflow_call(call: &Value) -> bool {
    let input = &call["rawInput"];
    tool_named(call, "run_workflow")
        || ((input["Script"].is_string() || input["ScriptPath"].is_string())
            && input["Description"].is_string())
}

pub(super) fn swarm_added_workers(input: &Value) -> Vec<(String, Option<String>)> {
    let Some(base) = input["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    if let Some(tasks) = input["tasks"].as_array().filter(|list| !list.is_empty()) {
        return tasks
            .iter()
            .enumerate()
            .map(|(i, task)| {
                let label = task
                    .as_str()
                    .map(|s| s.lines().next().unwrap_or_default().trim().to_owned())
                    .filter(|s| !s.is_empty());
                (format!("{base}-{}", i + 1), label)
            })
            .collect();
    }
    if let Some(n) = input["n"].as_u64().filter(|&n| n > 1) {
        return (1..=n).map(|i| (format!("{base}-{i}"), None)).collect();
    }
    vec![(base.to_owned(), None)]
}

impl SubagentTracker {
    pub(super) fn sync_swarm_status(&mut self, output: &str, emit: &mut Emit) {
        let roster: Vec<(String, String)> = self
            .swarm_roster
            .iter()
            .map(|(name, id)| (name.clone(), id.clone()))
            .collect();
        for line in output.lines() {
            let lower = line.to_ascii_lowercase();
            let next_status = if lower.contains("working") {
                Some("running")
            } else if lower.contains("killed") {
                Some("canceled")
            } else if lower.contains("waiting") || lower.contains("stopped") {
                Some("completed")
            } else {
                None
            };
            let Some(next_status) = next_status else {
                continue;
            };
            let line_uuid = extract_uuids(line).into_iter().next();
            for (name, sub_id) in &roster {
                let matched = line.contains(&format!("@{name}"))
                    || line.contains(&format!("\"{name}\""))
                    || line.split_whitespace().any(|w| {
                        w.trim_matches(|c: char| {
                            matches!(
                                c,
                                '@' | ':' | ',' | '(' | ')' | '[' | ']' | '`' | '"' | '|' | '*'
                            )
                        }) == name
                    });
                if matched {
                    self.upsert(
                        sub_id,
                        None,
                        None,
                        Some(next_status),
                        line_uuid.clone(),
                        None,
                        emit,
                    );
                }
            }
        }
    }

    pub(super) fn handle_swarm(
        &mut self,
        id: &str,
        call: &Value,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) -> Value {
        let input = &call["rawInput"];
        let action = call["_meta"]["antigravity"]["swarm"]["action"]
            .as_str()
            .or_else(|| input["action"].as_str())
            .unwrap_or_default()
            .trim();
        let status = call_status(call);
        let output = call_output_text(call);
        let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
        let shown = match action {
            "add" => {
                let workers = swarm_added_workers(input);
                let names: Vec<String> = workers.iter().map(|(n, _)| n.clone()).collect();
                let cids = extract_worker_conversation_ids(call, &names);
                let model = call["rawOutput"]["model"]
                    .as_str()
                    .or_else(|| input["model"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let brief = input["brief"]
                    .as_str()
                    .map(|s| first_line_trimmed(s, 140))
                    .filter(|s| !s.is_empty());
                let mut sub_ids: Vec<String> = Vec::with_capacity(workers.len());
                for (wname, wtask) in &workers {
                    let sub_id = self.swarm_roster.get(wname).cloned().unwrap_or_else(|| {
                        if workers.len() == 1 {
                            id.to_owned()
                        } else {
                            format!("{id}:{wname}")
                        }
                    });
                    if !sub_ids.contains(&sub_id) {
                        sub_ids.push(sub_id.clone());
                    }
                    let sub_title = format!("@{wname}");
                    let mut parts = vec!["swarm".to_owned()];
                    if let Some(m) = model {
                        parts.push(m.to_owned());
                    }
                    if let Some(task) = wtask {
                        parts.push(first_line_trimmed(task, 80));
                    }
                    let sub_subtitle = parts.join(" · ");
                    let sub_status = match status {
                        "failed" => Some("failed"),
                        "canceled" => Some("canceled"),
                        _ if self.subagents.contains_key(&sub_id) => None,
                        _ => Some("running"),
                    };
                    self.upsert_with_model(
                        &sub_id,
                        Some(sub_title),
                        Some(sub_subtitle),
                        sub_status,
                        cids.get(wname).cloned(),
                        Some(wname.clone()),
                        model.map(str::to_owned),
                        emit,
                    );
                }
                let who = names
                    .iter()
                    .map(|n| format!("@{n}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let desc = match (who.is_empty(), brief) {
                    (false, Some(b)) => format!("{who} — {b}"),
                    (false, None) => who,
                    (true, Some(b)) => b,
                    (true, None) => "Add swarm worker".to_owned(),
                };
                let mut detail = json!({
                    "type": "sub_agent",
                    "subAgentType": "swarm",
                    "description": desc,
                    "log": "",
                });
                if !sub_ids.is_empty() {
                    detail["subagentIds"] = json!(sub_ids);
                }
                super::super::tool(id, "Swarm", status, detail, err)
            }
            "kill" => {
                let name = input["name"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .trim_start_matches('@');
                if status != "failed"
                    && let Some(sub_id) = self.swarm_roster.get(name).cloned()
                {
                    self.upsert(&sub_id, None, None, Some("canceled"), None, None, emit);
                }
                let text = if name.is_empty() {
                    "Remove swarm worker".to_owned()
                } else {
                    format!("Remove @{name}")
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "model" => {
                let name = input["name"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .trim_start_matches('@');
                let model = input["model"].as_str().unwrap_or_default().trim();
                if status != "failed"
                    && !model.is_empty()
                    && let Some(sub_id) = self.swarm_roster.get(name).cloned()
                {
                    self.upsert_with_model(
                        &sub_id,
                        None,
                        Some(format!("swarm · {model}")),
                        None,
                        None,
                        None,
                        Some(model.to_owned()),
                        emit,
                    );
                }
                let text = match (name.is_empty(), model.is_empty()) {
                    (false, false) => format!("Switch @{name} to {model}"),
                    (_, false) => format!("Switch swarm model to {model}"),
                    _ => "Switch swarm model".to_owned(),
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "status" => {
                if status == "completed" && !output.is_empty() {
                    self.sync_swarm_status(&output, emit);
                }
                let text = if status == "completed" && !output.is_empty() {
                    output.clone()
                } else {
                    "Check swarm status".to_owned()
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "title" => {
                let title = input["title"].as_str().unwrap_or_default().trim();
                if status != "failed" && !title.is_empty() {
                    self.swarm_title = Some(title.to_owned());
                    for sub_id in &self.subagent_order {
                        if let Some(entry) = self.subagents.get_mut(sub_id)
                            && entry.swarm_name.is_some()
                            && entry.swarm_title.as_deref() != Some(title)
                        {
                            entry.swarm_title = Some(title.to_owned());
                            Self::emit_subagent(emit, entry);
                        }
                    }
                }
                let text = if title.is_empty() {
                    "Set swarm title".to_owned()
                } else {
                    title.to_owned()
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "channel" => {
                let op = input["op"].as_str().unwrap_or_default().trim();
                let ch = input["channel"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .trim_start_matches('#');
                let text = match (op.is_empty(), ch.is_empty()) {
                    (false, false) => format!("Swarm channel {op} #{ch}"),
                    (false, true) => format!("Swarm channel {op}"),
                    _ => "Manage swarm channels".to_owned(),
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "join" => {
                let swarm = input["swarm"].as_str().unwrap_or_default().trim();
                let text = if swarm.is_empty() {
                    "Join swarm".to_owned()
                } else {
                    format!("Join swarm {swarm}")
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            _ => {
                let text = if !output.is_empty() {
                    output.clone()
                } else if !action.is_empty() {
                    format!("swarm {action}")
                } else {
                    "Swarm".to_owned()
                };
                super::super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
        };
        if status == "completed" {
            self.sync_from_disk(false, settings, root_session, emit);
        }
        shown
    }

    pub(super) fn handle_swarm_board_tool(
        &mut self,
        id: &str,
        call: &Value,
        kind: &str,
        settings: &Value,
        root_session: Option<&str>,
        emit: &mut Emit,
    ) -> Value {
        let input = &call["rawInput"];
        let status = call_status(call);
        let output = call_output_text(call);
        let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
        fn clean_channel(v: &Value) -> Option<&str> {
            v.as_str()
                .map(|s| s.trim().trim_start_matches('#'))
                .filter(|s| !s.is_empty())
        }
        let (name, text) = match kind {
            "post_message" => {
                let ch = clean_channel(&input["channel"]).filter(|c| *c != "main");
                let label = match ch {
                    Some(c) => format!("Post to #{c}"),
                    None => "Post to swarm board".to_owned(),
                };
                let body = input["text"]
                    .as_str()
                    .or_else(|| input["message"].as_str())
                    .or_else(|| input["Message"].as_str())
                    .or_else(|| input["content"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or_else(|| (!output.is_empty()).then_some(output.clone()))
                    .unwrap_or_else(|| label.clone());
                (label, body)
            }
            "read_board" => {
                let label = if input["status"] == true {
                    "Read swarm status".to_owned()
                } else if let Some(c) =
                    clean_channel(&input["channel"]).filter(|c| *c != "main" && *c != "*")
                {
                    format!("Read #{c}")
                } else {
                    "Read swarm board".to_owned()
                };
                let body = if status == "completed" && !output.is_empty() {
                    output.clone()
                } else {
                    label.clone()
                };
                (label, body)
            }
            _ => {
                let label = "Wait for swarm board".to_owned();
                let body = input["for"]
                    .as_str()
                    .or_else(|| input["mode"].as_str())
                    .or_else(|| input["reason"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or_else(|| (!output.is_empty()).then_some(output.clone()))
                    .unwrap_or_else(|| label.clone());
                (label, body)
            }
        };
        if status == "completed" {
            self.sync_from_disk(false, settings, root_session, emit);
        }
        super::super::tool(
            id,
            &name,
            status,
            json!({"type":"plain_text","text":text}),
            err,
        )
    }
}
