use super::super::{Piece, Start, diff, image, join_instructions, pieces, policy_context, tool};
use serde_json::{Value, json};
use std::{collections::HashSet, io};

pub(crate) fn initialize_params(extra_client_caps: Option<Value>) -> Value {
    let mut client_caps = json!({
        "fs": {"readTextFile": false, "writeTextFile": false},
        "terminal": false,
        "session": {"compaction": {}},
    });
    if let (Some(dst), Some(extra)) = (
        client_caps.as_object_mut(),
        extra_client_caps.and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        }),
    ) {
        for (key, value) in extra {
            dst.insert(key, value);
        }
    }
    json!({
        "protocolVersion": 1,
        "clientCapabilities": client_caps,
        "clientInfo": {
            "name": "aries",
            "title": "Aries",
            "version": env!("CARGO_PKG_VERSION"),
        },
    })
}

pub(crate) fn config_option<'a>(session: &'a Value, kind: &str) -> Option<&'a Value> {
    session["configOptions"].as_array()?.iter().find(|option| {
        option["category"] == kind
            || option["id"] == kind
            || (kind == "thought_level" && option["id"] == "reasoning_effort")
    })
}

pub(crate) fn config_option_values(option: &Value) -> impl Iterator<Item = &Value> {
    option["options"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|option| {
            option["options"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(option))
        })
}

pub(crate) fn build_prompt_blocks(text: &str, images: &[Value]) -> io::Result<Value> {
    let mut prompt = Vec::new();
    for piece in pieces(text, images) {
        prompt.push(match piece {
            Piece::Text(words) => json!({"type": "text", "text": words}),
            Piece::Image(img) => {
                let (mime, _, data) = image(img)?;
                json!({"type": "image", "data": data, "mimeType": mime})
            }
        });
    }
    if prompt.is_empty() {
        prompt.push(json!({"type": "text", "text": text}));
    }
    Ok(json!(prompt))
}

pub(crate) fn normalize_commands(
    update: &Value,
    extra_ui_commands: &[(&str, &str)],
) -> Option<Value> {
    let entries = update["availableCommands"].as_array()?;
    let mut list = Vec::new();
    let mut seen = HashSet::new();
    for entry in entries {
        let Some(name) = entry["name"]
            .as_str()
            .map(|s| s.trim().trim_start_matches('/'))
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let description = entry["description"].as_str().unwrap_or_default().trim();
        let mut item = json!({"name": name, "description": description});
        if let Some(hint) = entry
            .pointer("/input/hint")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            item["argumentHint"] = json!(hint);
        }
        list.push(item);
    }
    for (name, description) in extra_ui_commands {
        if seen.insert(name.to_ascii_lowercase()) {
            list.push(json!({"name": name, "description": description}));
        }
    }
    Some(Value::Array(list))
}

pub(crate) fn pick_permission_option(
    options: &Value,
    allowed: bool,
    selected_action_id: Option<&str>,
) -> Value {
    let wanted = match (allowed, selected_action_id) {
        (false, _) => ["reject_once", "reject_always"],
        (true, Some("allow_always")) => ["allow_always", "allow_once"],
        (true, _) => ["allow_once", "allow_always"],
    };
    let options: Vec<&Value> = options.as_array().into_iter().flatten().collect();
    let chosen = wanted
        .iter()
        .find_map(|kind| options.iter().find(|option| option["kind"] == *kind))
        .and_then(|option| option["optionId"].as_str());
    match chosen {
        Some(option) => json!({"outcome": "selected", "optionId": option}),
        None => json!({"outcome": "cancelled"}),
    }
}

pub(crate) fn permission_actions(options: &Value) -> Vec<Value> {
    let always = options
        .as_array()
        .into_iter()
        .flatten()
        .any(|option| option["kind"] == "allow_always");
    let mut actions = vec![json!({"id": "allow", "label": "Allow", "behavior": "allow"})];
    if always {
        actions.push(json!({"id": "allow_always", "label": "Always allow", "behavior": "allow"}));
    }
    actions.push(json!({"id": "deny", "label": "Deny", "behavior": "deny"}));
    actions
}

pub(crate) fn status(update: &Value) -> &'static str {
    match update["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled") => "canceled",
        _ => "running",
    }
}

pub(crate) fn content_text(call: &Value) -> String {
    call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["content"]["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn artifact_metadata(input: &Value) -> Option<Value> {
    let meta = input
        .get("ArtifactMetadata")
        .or_else(|| input.get("artifactMetadata"))
        .and_then(Value::as_object)?;
    let summary = meta
        .get("Summary")
        .or_else(|| meta.get("summary"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let user_facing = meta
        .get("UserFacing")
        .or_else(|| meta.get("userFacing"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let request_feedback = meta
        .get("RequestFeedback")
        .or_else(|| meta.get("requestFeedback"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if summary.is_empty() && !user_facing && !request_feedback {
        return None;
    }
    Some(json!({
        "summary": summary,
        "userFacing": user_facing,
        "requestFeedback": request_feedback,
    }))
}

pub(crate) fn merge_call_update(target: &mut Value, update: &Value) {
    let (Some(dst), Some(src)) = (target.as_object_mut(), update.as_object()) else {
        return;
    };
    for (key, value) in src {
        if value.is_null() || key == "sessionUpdate" {
            continue;
        }
        if key == "rawInput"
            && value.as_object().is_some_and(serde_json::Map::is_empty)
            && dst.get("rawInput").is_some_and(|existing| {
                !existing.is_null() && existing.as_object().is_none_or(|m| !m.is_empty())
            })
        {
            continue;
        }
        if key == "_meta"
            && let (Some(dst_meta), Some(src_meta)) = (
                dst.get_mut("_meta").and_then(Value::as_object_mut),
                value.as_object(),
            )
        {
            for (meta_key, meta_value) in src_meta {
                if !meta_value.is_null() {
                    dst_meta.insert(meta_key.clone(), meta_value.clone());
                }
            }
            continue;
        }
        dst.insert(key.clone(), value.clone());
    }
}

fn has_shell_command(input: &Value) -> bool {
    input["command"].as_str().is_some_and(|s| !s.is_empty())
        || input["CommandLine"].as_str().is_some_and(|s| !s.is_empty())
        || input["command_line"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
        || input["commandLine"].as_str().is_some_and(|s| !s.is_empty())
}

fn is_mcp_wrapper_object(obj: &serde_json::Map<String, Value>) -> bool {
    let has_server = obj.get("ServerName").is_some_and(Value::is_string)
        || obj.get("server_name").is_some_and(Value::is_string);
    let has_tool = obj.get("ToolName").is_some_and(Value::is_string)
        || obj.get("tool_name").is_some_and(Value::is_string);
    has_server && has_tool
}

pub(crate) fn is_mcp_call(call: &Value) -> bool {
    if call["_meta"]["is_mcp_tool_call"] == true {
        return true;
    }
    let input = &call["rawInput"];
    if has_shell_command(input) {
        return false;
    }
    let title = call["title"].as_str().unwrap_or_default().trim();
    title.starts_with("MCP Tool ") || input.as_object().is_some_and(is_mcp_wrapper_object)
}

fn mcp_input(input: &Value) -> Value {
    let parsed_string = input
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    let candidate = parsed_string.as_ref().unwrap_or(input);
    if let Some(obj) = candidate.as_object()
        && is_mcp_wrapper_object(obj)
        && let Some(raw_args) = obj.get("Arguments").or_else(|| obj.get("arguments"))
    {
        if raw_args.is_object() {
            return raw_args.clone();
        }
        if let Some(text) = raw_args.as_str()
            && let Ok(parsed) = serde_json::from_str::<Value>(text)
            && parsed.is_object()
        {
            return parsed;
        }
    }
    candidate.clone()
}

fn is_generic_mcp_wrapper_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed == "call_mcp_tool"
        || trimmed == "default_api:call_mcp_tool"
        || trimmed == "Run call_mcp_tool"
        || trimmed == "MCP Tool call_mcp_tool"
}

fn mcp_display_name(title: &str, input: &Value, meta: &Value) -> Option<String> {
    let parsed_string = input
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    let candidate = parsed_string.as_ref().unwrap_or(input);
    if candidate.as_object().is_some_and(is_mcp_wrapper_object) {
        let server = candidate["ServerName"]
            .as_str()
            .or_else(|| candidate["server_name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let tool = candidate["ToolName"]
            .as_str()
            .or_else(|| candidate["tool_name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        return Some(match server {
            Some(server) => format!("{server}/{tool}"),
            None => tool.to_owned(),
        });
    }
    if let Some(server) = meta["mcp_server_name"]
        .as_str()
        .or_else(|| meta["server_name"].as_str())
        .or_else(|| meta["serverName"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let tool = meta["tool_name"]
            .as_str()
            .or_else(|| meta["toolName"].as_str())
            .or_else(|| title.trim().strip_prefix("MCP Tool "))
            .map(str::trim)
            .filter(|s| !s.is_empty() && !is_generic_mcp_wrapper_title(s))?;
        return Some(format!("{server}/{tool}"));
    }
    if !is_generic_mcp_wrapper_title(title) {
        return None;
    }
    let tool = candidate["ToolName"]
        .as_str()
        .or_else(|| candidate["tool_name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(tool.to_owned())
}

pub(crate) fn row(id: &str, call: &Value) -> Value {
    let input = &call["rawInput"];
    let title = call["title"].as_str().unwrap_or_default();
    let path = call["locations"][0]["path"]
        .as_str()
        .or_else(|| input["file_path"].as_str())
        .or_else(|| input["absolute_path"].as_str())
        .or_else(|| input["path"].as_str())
        .or_else(|| input["Path"].as_str());
    let output = content_text(call);
    let diffs: Vec<&Value> = call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "diff")
        .collect();
    let mcp = is_mcp_call(call);
    let (name, mut detail) = if mcp {
        let mut d = json!({
            "type": "unknown",
            "input": mcp_input(input),
            "output": if output.is_empty() { call["rawOutput"].clone() } else { json!(output) },
        });
        if call["rawOutput"]["isError"] == true {
            d["outputIsError"] = json!(true);
        }
        ("tool", d)
    } else {
        match call["kind"].as_str() {
            Some("execute") => {
                let command = input["command"]
                    .as_str()
                    .or_else(|| input["CommandLine"].as_str())
                    .or_else(|| input["command_line"].as_str())
                    .or_else(|| input["commandLine"].as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(title);
                let cwd = input["dir_path"]
                    .as_str()
                    .or_else(|| input["directory"].as_str())
                    .or_else(|| input["Cwd"].as_str())
                    .or_else(|| input["cwd"].as_str())
                    .filter(|s| !s.is_empty());
                (
                    "shell",
                    json!({
                        "type": "shell",
                        "command": command,
                        "cwd": cwd,
                        "output": if output.is_empty() { call["rawOutput"].clone() } else { json!(output) },
                    }),
                )
            }
            Some("read") => (
                "read",
                json!({"type": "read", "filePath": path.unwrap_or(title)}),
            ),
            Some("edit" | "write" | "delete" | "move") => match diffs.as_slice() {
                [block] if block["oldText"].is_null() => (
                    "write",
                    diff::write_detail(
                        block["path"].clone(),
                        block["newText"].as_str().unwrap_or_default(),
                    ),
                ),
                [block] => (
                    "edit",
                    diff::edit_from_texts(
                        block["path"].clone(),
                        block["oldText"].as_str().unwrap_or_default(),
                        block["newText"].as_str().unwrap_or_default(),
                    ),
                ),
                many if !many.is_empty() => {
                    let first_path = many[0]["path"].clone();
                    let multi_path = many.iter().skip(1).any(|block| block["path"] != first_path);
                    let detail = diff::edit_from_file_blocks(
                        first_path,
                        many.iter().map(|block| {
                            (
                                multi_path.then(|| block["path"].as_str()).flatten(),
                                block["oldText"].as_str().unwrap_or_default(),
                                block["newText"].as_str().unwrap_or_default(),
                            )
                        }),
                    );
                    ("edit", detail)
                }
                _ => {
                    let target = input["Target"]
                        .as_str()
                        .or_else(|| input["old_string"].as_str());
                    let replacement = input["Replacement"]
                        .as_str()
                        .or_else(|| input["new_string"].as_str());
                    let content = input["Content"]
                        .as_str()
                        .or_else(|| input["content"].as_str());
                    let file_path = json!(path.unwrap_or(title));
                    if let (Some(old), Some(new)) = (target, replacement) {
                        ("edit", diff::edit_from_texts(file_path, old, new))
                    } else if call["kind"] != "delete"
                        && let Some(text) = content
                    {
                        ("write", diff::write_detail(file_path, text))
                    } else {
                        ("edit", json!({"type": "edit", "filePath": file_path}))
                    }
                }
            },
            Some("search") => (
                "search",
                json!({
                    "type": "search",
                    "query": input["pattern"]
                        .as_str()
                        .or_else(|| input["query"].as_str())
                        .or_else(|| input["Pattern"].as_str())
                        .or_else(|| input["Query"].as_str())
                        .unwrap_or(title),
                }),
            ),
            Some("fetch") => (
                "fetch",
                json!({
                    "type": "fetch",
                    "url": input["url"]
                        .as_str()
                        .or(input["prompt"].as_str())
                        .unwrap_or(title),
                }),
            ),
            _ => (
                "tool",
                json!({
                    "type": "unknown",
                    "input": input,
                    "output": if output.is_empty() { call["rawOutput"].clone() } else { json!(output) },
                }),
            ),
        }
    };
    if matches!(detail["type"].as_str(), Some("write" | "edit"))
        && let Some(artifact) = artifact_metadata(input)
    {
        detail["artifact"] = artifact;
    }
    let resolved_mcp_name = mcp
        .then(|| mcp_display_name(title, input, &call["_meta"]))
        .flatten();
    let name = resolved_mcp_name
        .as_deref()
        .unwrap_or(if title.is_empty() { name } else { title });
    let failed = call["status"] == "failed";
    tool(
        id,
        name,
        status(call),
        detail,
        failed
            .then_some(output.as_str())
            .filter(|said| !said.is_empty()),
    )
}

pub(crate) fn initial_prompt_prefix(start: &Start) -> Option<String> {
    join_instructions(
        start.append_system_prompt.as_deref(),
        start.fork_fallback_context.as_deref(),
    )
}

pub(crate) fn resume_fallback_prompt_prefix(
    start: &Start,
    earlier: Option<&str>,
) -> Option<String> {
    join_instructions(start.append_system_prompt.as_deref(), earlier)
}

pub(crate) fn tool_request<'a>(
    known: &'a Value,
    shown: &'a Value,
    is_question: bool,
) -> crate::policy::ToolRequest<'a> {
    let kind = if is_question { "question" } else { "tool" };
    let name = shown["name"]
        .as_str()
        .or_else(|| known["title"].as_str())
        .unwrap_or_default();
    let detail = &shown["detail"];
    let acp_kind = known["kind"].as_str().unwrap_or_default();
    let is_mcp = is_mcp_call(known);
    let detail_type = match detail["type"].as_str() {
        Some(dt) if !dt.is_empty() && dt != "unknown" => dt,
        _ if is_mcp => "mcp",
        _ => match acp_kind {
            "read" => "read",
            "search" => "search",
            "think" => "think",
            "execute" => "shell",
            "edit" | "delete" | "move" => "edit",
            "write" => "write",
            "fetch" => "fetch",
            _ => detail["type"].as_str().unwrap_or_default(),
        },
    };
    if is_mcp {
        return crate::policy::ToolRequest {
            kind,
            name,
            detail_type,
            command: None,
            command_cwd: None,
            file_paths: Vec::new(),
        };
    }
    let input = &known["rawInput"];
    let command = crate::shell::extract_command(detail.get("command"))
        .or_else(|| crate::shell::extract_command(input.get("command")))
        .or_else(|| crate::shell::extract_command(input.get("CommandLine")))
        .or_else(|| crate::shell::extract_command(input.get("command_line")))
        .or_else(|| crate::shell::extract_command(input.get("commandLine")));
    let command_cwd = detail["cwd"]
        .as_str()
        .or_else(|| input["cwd"].as_str())
        .or_else(|| input["Cwd"].as_str())
        .or_else(|| input["dir_path"].as_str())
        .or_else(|| input["directory"].as_str())
        .filter(|s| !s.trim().is_empty());

    let mut file_paths = Vec::new();
    for loc in known["locations"].as_array().into_iter().flatten() {
        if let Some(p) = loc["path"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && !file_paths.contains(&p)
        {
            file_paths.push(p);
        }
    }
    for candidate in [
        detail["filePath"].as_str(),
        input["file_path"].as_str(),
        input["absolute_path"].as_str(),
        input["path"].as_str(),
        input["Path"].as_str(),
        input["TargetFile"].as_str(),
    ]
    .into_iter()
    .flatten()
    {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() && !file_paths.contains(&trimmed) {
            file_paths.push(trimmed);
        }
    }

    crate::policy::ToolRequest {
        kind,
        name,
        detail_type,
        command,
        command_cwd,
        file_paths,
    }
}

pub(crate) fn evaluate_acp(
    start: &Start,
    known: &Value,
    shown: &Value,
    is_question: bool,
) -> crate::policy::Decision {
    let ctx = policy_context(start, true);
    let req = tool_request(known, shown, is_question);
    crate::policy::evaluate(&ctx, &req)
}
