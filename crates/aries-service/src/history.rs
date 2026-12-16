//! A conversation's earlier messages, read from where they are kept.
//!
//! Neither this service's predecessor nor an agent's CLI hands a
//! conversation over whole: the CLI keeps each as a record of its own
//! (Claude Code's `<config>/projects/<folder>/<session>.jsonl`, Codex's
//! `<home>/sessions/<date>/rollout-…-<thread>.jsonl`), and a
//! conversation brought over from the old service arrives as its id
//! and nothing said in it. So the first time such a conversation is
//! opened, its record is read into its timeline. And a conversation may
//! go on outside Aries, in a terminal that resumed its session: what the
//! record says since is read after it (`Host::catch_up`).
//!
//! Only by the session id a conversation here has: nothing is looked
//! for, or listed, that this service was not already given.

use crate::provider::{
    claude::{answered, detail, said},
    tool,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

/// Items put one after another, as a timeline takes them: text after
/// text starts a new paragraph, since a timeline joins them.
#[derive(Default)]
struct Items {
    list: Vec<Value>,
    /// Type of the last emitted item (even when skipped before `from`), so
    /// consecutive text blocks across the `from` boundary still insert `\n\n`.
    last_kind: Option<&'static str>,
}

/// The lines of `record`, each with the byte it begins at.
fn lines(record: &str) -> impl Iterator<Item = (usize, &str)> {
    let mut next = 0;
    record.split_inclusive('\n').map(move |line| {
        let start = next;
        next += line.len();
        (start, line)
    })
}

impl Items {
    fn asked(self) -> Vec<Value> {
        self.list
    }

    fn note_kind(&mut self, kind: &'static str) {
        self.last_kind = Some(kind);
    }

    fn push(&mut self, item: Value) {
        self.last_kind = match item["type"].as_str() {
            Some("user_message") => Some("user_message"),
            Some("assistant_message") => Some("assistant_message"),
            Some("reasoning") => Some("reasoning"),
            Some("tool_call") => Some("tool_call"),
            Some("compaction") => Some("compaction"),
            Some("todo") => Some("todo"),
            _ => None,
        };
        self.list.push(item);
    }

    fn text(&mut self, kind: &'static str, text: &str) {
        self.text_at(kind, text, &Value::Null);
    }

    fn text_at(&mut self, kind: &'static str, text: &str, at: &Value) {
        if text.trim().is_empty() {
            return;
        }
        let follows = self.last_kind == Some(kind);
        let text = if follows {
            format!("\n\n{text}")
        } else {
            text.to_owned()
        };
        let mut row = json!({"type":kind,"text":text});
        if !at.is_null() {
            row["at"] = at.clone();
        }
        self.last_kind = Some(kind);
        self.list.push(row);
    }
}

/// What a person typed, of a message Claude Code recorded as theirs:
/// not what it wrote there for the model (a command's output, a
/// reminder, a notice of a task).
fn typed(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty() && !text.starts_with('<') && !text.starts_with("[Request interrupted"))
        .then_some(text)
}

/// Claude Code's record of a session, as timeline items.
#[cfg(test)]
fn claude(record: &str) -> Vec<Value> {
    claude_items(record, false, 0)
}

/// Claude Code's record as timeline items: a session's (`sidechain`
/// false: what an agent it started said is left out), or the record of an
/// agent a session started (`sidechain` true: every line of it is one).
/// Only what its lines from byte `from` on say; a call made before that
/// and answered after it is known by then.
pub(crate) fn claude_items(record: &str, sidechain: bool, from: usize) -> Vec<Value> {
    if from >= record.len() {
        return Vec::new();
    }
    let mut items = Items::default();
    let mut calls: HashMap<String, (String, Value)> = HashMap::new();
    for (start, line) in lines(record) {
        let emit = start >= from;
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // An agent it started, and what Claude Code noted for itself: the
        // summary it goes on from once it has compacted is written as the
        // person's, who never said it.
        if (entry["isSidechain"] == true && !sidechain)
            || entry["isMeta"] == true
            || entry["isCompactSummary"] == true
        {
            continue;
        }
        let content = &entry["message"]["content"];
        match entry["type"].as_str() {
            Some("user") => {
                if let Some(text) = content.as_str().and_then(typed) {
                    if emit {
                        items.push(
                            json!({"type":"user_message","text":text,"messageId":entry["uuid"],"at":entry["timestamp"]}),
                        );
                    } else {
                        items.note_kind("user_message");
                    }
                }
                let mut words = Vec::new();
                let mut pictures = Vec::new();
                for block in content.as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("text") => words.extend(block["text"].as_str().and_then(typed)),
                        Some("image") => {
                            let extension = match block["source"]["media_type"].as_str().unwrap_or_default() {
                                "image/jpeg" => "jpg",
                                "image/gif" => "gif",
                                "image/webp" => "webp",
                                _ => "png",
                            };
                            pictures.push(format!("image-{}.{extension}", pictures.len() + 1));
                        }
                        Some("tool_result") => {
                            let id = block["tool_use_id"].as_str().unwrap_or_default();
                            let Some((name, input)) = calls.remove(id) else {
                                continue;
                            };
                            if !emit {
                                items.note_kind("tool_call");
                                continue;
                            }
                            let text = said(&block["content"]);
                            let failed = block["is_error"] == true;
                            let detail = answered(
                                detail(&name, &input),
                                &text,
                                &entry["toolUseResult"],
                                failed,
                            );
                            let status = if failed { "failed" } else { "completed" };
                            items.push(tool(
                                id,
                                &name,
                                status,
                                detail,
                                failed.then_some(text.as_str()),
                            ));
                        }
                        _ => {}
                    }
                }
                if !words.is_empty() || !pictures.is_empty() {
                    if emit {
                        // Pictures alone: their names stand for the words (`textToSend`).
                        let text = if words.is_empty() {
                            pictures.iter().map(|name| format!("[{name}]")).collect::<Vec<_>>().join(" ")
                        } else {
                            words.join("\n\n")
                        };
                        let mut said = json!({"type":"user_message","text":text,"messageId":entry["uuid"],"at":entry["timestamp"]});
                        if !pictures.is_empty() {
                            said["images"] = json!(pictures);
                        }
                        items.push(said);
                    } else {
                        items.note_kind("user_message");
                    }
                }
            }
            Some("assistant") if entry["message"]["model"] != "<synthetic>" => {
                for block in content.as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("text") => {
                            let txt = block["text"].as_str().unwrap_or_default();
                            if emit {
                                items.text_at("assistant_message", txt, &entry["timestamp"]);
                            } else if !txt.trim().is_empty() {
                                items.note_kind("assistant_message");
                            }
                        }
                        Some("thinking") => {
                            let txt = block["thinking"].as_str().unwrap_or_default();
                            if emit {
                                items.text("reasoning", txt);
                            } else if !txt.trim().is_empty() {
                                items.note_kind("reasoning");
                            }
                        }
                        Some("tool_use") => {
                            let (Some(id), Some(name)) =
                                (block["id"].as_str(), block["name"].as_str())
                            else {
                                continue;
                            };
                            calls.insert(id.to_owned(), (name.to_owned(), block["input"].clone()));
                            if emit {
                                items.push(tool(
                                    id,
                                    name,
                                    "running",
                                    detail(name, &block["input"]),
                                    None,
                                ));
                            } else {
                                items.note_kind("tool_call");
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some("system") if entry["subtype"] == "compact_boundary" => {
                if emit {
                    items.push(crate::provider::compaction::claude_boundary(&entry));
                } else {
                    items.note_kind("compaction");
                }
            }
            _ => {}
        }
    }
    items.asked()
}

#[cfg(test)]
pub(crate) fn bench_codex_items(record: &str, from: usize) -> Vec<Value> {
    codex_items(record, from)
}

#[cfg(test)]
fn codex(record: &str) -> Vec<Value> {
    codex_items(record, 0)
}

fn codex_words(list: &Value) -> String {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str().or(part.as_str()))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Returns the timeline item kind emitted by a single Codex JSONL line, if any.
fn codex_line_kind(line: &str) -> Option<&'static str> {
    if !line.contains("\"item_completed\"") {
        return None;
    }
    let entry: Value = serde_json::from_str(line).ok()?;
    if entry["type"] != "event_msg" || entry["payload"]["type"] != "item_completed" {
        return None;
    }
    let item = &entry["payload"]["item"];
    match item["type"].as_str()? {
        "UserMessage" => (!codex_words(&item["content"]).trim().is_empty()).then_some("user_message"),
        "AgentMessage" => (!codex_words(&item["content"]).trim().is_empty()).then_some("assistant_message"),
        "Reasoning" => (!codex_words(&item["summary_text"]).trim().is_empty()).then_some("reasoning"),
        "ContextCompaction" => Some("compaction"),
        "CommandExecution" | "McpToolCall" => Some("tool_call"),
        _ => None,
    }
}

/// Codex's record of a thread, as timeline items: what it noted as each
/// item of a turn was done. Only what its lines from byte `from` on say.
fn codex_items(record: &str, from: usize) -> Vec<Value> {
    if from >= record.len() {
        return Vec::new();
    }
    let mut items = Items::default();
    // Fast-path incremental catch-up: find the start of the first line at or
    // after `from`, and scan backwards for only the single preceding emitted
    // item kind needed to preserve `\n\n` text joining.
    let slice_start = if from == 0 {
        0
    } else {
        let pos = if record.is_char_boundary(from) && (from == 0 || record.as_bytes()[from - 1] == b'\n') {
            from
        } else {
            let mut at = record.len();
            for (s, _) in lines(record) {
                if s >= from {
                    at = s;
                    break;
                }
            }
            at
        };
        if pos > 0 {
            for prev_line in record[..pos].rsplit('\n') {
                if let Some(kind) = codex_line_kind(prev_line) {
                    items.note_kind(kind);
                    break;
                }
            }
        }
        pos
    };
    if slice_start >= record.len() {
        return Vec::new();
    }
    for line in record[slice_start..].split_inclusive('\n') {
        if !line.contains("\"item_completed\"") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["type"] != "event_msg" || entry["payload"]["type"] != "item_completed" {
            continue;
        }
        let item = &entry["payload"]["item"];
        let id = item["id"].as_str().unwrap_or_default();
        let status = if item["status"]
            .as_str()
            .is_some_and(|status| status.to_lowercase().contains("fail"))
        {
            "failed"
        } else {
            "completed"
        };
        match item["type"].as_str() {
            Some("UserMessage") => {
                let text = codex_words(&item["content"]);
                if !text.trim().is_empty() {
                    let mut said = json!({"type":"user_message","text":text,"messageId":id});
                    if !entry["timestamp"].is_null() {
                        said["at"] = entry["timestamp"].clone();
                    }
                    items.push(said);
                }
            }
            Some("AgentMessage") => items.text_at(
                "assistant_message",
                &codex_words(&item["content"]),
                &entry["timestamp"],
            ),
            Some("Reasoning") => items.text("reasoning", &codex_words(&item["summary_text"])),
            Some("ContextCompaction") => {
                items.push(json!({"type":"compaction","status":status,"compactionId":item["id"]}));
            }
            Some("CommandExecution") => {
                let command = match &item["command"] {
                    Value::Array(parts) => parts
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" "),
                    other => other.as_str().unwrap_or_default().to_owned(),
                };
                items.push(tool(
                    id,
                    "shell",
                    status,
                    json!({"type":"shell","command":command,"cwd":item["cwd"],
                        "output":item["aggregated_output"],"exitCode":item["exit_code"]}),
                    None,
                ));
            }
            Some("McpToolCall") => items.push(tool(
                id,
                &format!(
                    "{}.{}",
                    item["server"].as_str().unwrap_or_default(),
                    item["tool"].as_str().unwrap_or_default()
                ),
                status,
                json!({"type":"unknown","input":item["arguments"],"output":item["result"]}),
                None,
            )),
            _ => {}
        }
    }
    items.asked()
}

/// The file named `name` (or whose name ends with it) at most `depth`
/// folders under `dir`.
fn find(dir: &Path, depth: usize, named: &dyn Fn(&str) -> bool) -> Option<PathBuf> {
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_file() && entry.file_name().to_str().is_some_and(named) {
            return Some(path);
        }
        if kind.is_dir()
            && depth > 0
            && let Some(found) = find(&path, depth - 1, named)
        {
            return Some(found);
        }
    }
    None
}

/// Claude Code's record of `session`, where it is.
fn claude_record(settings: &Value, session: &str) -> Option<PathBuf> {
    if session.is_empty()
        || !session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    let name = format!("{session}.jsonl");
    find(
        &crate::models::kept(settings, "CLAUDE_CONFIG_DIR", ".claude").join("projects"),
        1,
        &|found| found == name,
    )
}

/// What an agent that `session` started said, by the call that started
/// it (`call`, the call's id), as timeline items: Claude Code keeps it
/// beside the session's record (`<session>/subagents/agent-<id>.jsonl`,
/// the call in its `.meta.json`), and writes it as the agent goes, also
/// for an agent in the background, whose words do not come back with the
/// session's. `None` when there is no such record.
pub fn claude_subagent(settings: &Value, session: &str, call: &str) -> Option<Vec<Value>> {
    let dir = claude_record(settings, session)?
        .with_extension("")
        .join("subagents");
    for entry in fs::read_dir(&dir).ok()?.flatten() {
        let name = entry.file_name();
        let Some(stem) = name.to_str().and_then(|n| n.strip_suffix(".meta.json")) else {
            continue;
        };
        let Ok(meta) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let meta = serde_json::from_str::<Value>(&meta).unwrap_or(Value::Null);
        if meta["toolUseId"] != call {
            continue;
        }
        let record = fs::read_to_string(dir.join(format!("{stem}.jsonl"))).ok()?;
        return Some(claude_items(&record, true, 0));
    }
    None
}

/// Where Antigravity ACP keeps a conversation's compact transcript:
/// `<profile>/antigravity-acp/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
pub fn antigravity_transcript_path(settings: &Value, conversation_id: &str) -> Option<PathBuf> {
    if conversation_id.is_empty()
        || !conversation_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    let home = crate::provider::antigravity::home(settings)?;
    Some(
        home.join(crate::provider::antigravity::APP_DATA)
            .join("brain")
            .join(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    )
}

/// Decodes a value inside Antigravity `transcript.jsonl`'s `tool_calls[].args`,
/// where scalar and structured values are serialized as JSON strings
/// (e.g. `"\"/path/to/file\""`, `"5000"`).
fn decode_agy_arg(value: &Value) -> Value {
    match value {
        Value::String(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| Value::String(s.clone())),
        other => other.clone(),
    }
}

fn decode_agy_args(raw: &Value) -> Value {
    match raw.as_object() {
        Some(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), decode_agy_arg(v)))
                .collect(),
        ),
        None => raw.clone(),
    }
}

fn strip_agy_timestamps(text: &str) -> &str {
    let mut rest = text;
    loop {
        let trimmed = rest.trim_start_matches(['\r', '\n']);
        if let Some(after) = trimmed
            .strip_prefix("Created At: ")
            .or_else(|| trimmed.strip_prefix("Completed At: "))
        {
            rest = match after.split_once('\n') {
                Some((_, next)) => next,
                None => "",
            };
        } else {
            return trimmed;
        }
    }
}

fn extract_agy_user_input(raw: &str) -> Option<&str> {
    let text = if let Some((_, after)) = raw.split_once("<USER_REQUEST>") {
        after
            .split_once("</USER_REQUEST>")
            .map_or(after, |(inner, _)| inner)
    } else {
        raw
    };
    let text = text.trim();
    (!text.is_empty()).then_some(text)
}

fn extract_agy_system_message(raw: &str) -> Option<&str> {
    let body = raw
        .split_once("<SYSTEM_MESSAGE>")
        .map_or(raw, |(_, after)| after);
    let body = body
        .split_once("</SYSTEM_MESSAGE>")
        .map_or(body, |(inner, _)| inner)
        .trim();
    if body.contains("All your subagents and background tasks have been stopped") {
        return None;
    }
    let text = body
        .split_once(" content=")
        .map_or(body, |(_, after)| after)
        .trim();
    (!text.is_empty()).then_some(text)
}

fn clip_output(text: &str) -> String {
    const LIMIT: usize = 20_000;
    if text.chars().count() <= LIMIT {
        text.to_owned()
    } else {
        let cut: String = text.chars().take(LIMIT).collect();
        format!("{cut}\n…")
    }
}

fn agy_tool_detail(name: &str, args: &Value) -> (&'static str, Value) {
    let field = |keys: &[&str]| -> Option<&str> {
        keys.iter()
            .find_map(|k| args[*k].as_str().filter(|s| !s.trim().is_empty()))
    };
    let bare = name.rsplit(':').next().unwrap_or(name);
    match bare {
        "run_command" => (
            "shell",
            json!({
                "type": "shell",
                "command": field(&["CommandLine", "command_line", "command"]).unwrap_or_default(),
                "cwd": field(&["Cwd", "cwd", "dir_path", "directory"]),
            }),
        ),
        "read_file" | "view_file" | "view_file_outline" | "view_code_item" => (
            "read",
            json!({
                "type": "read",
                "filePath": field(&["Path", "AbsolutePath", "File", "file_path", "path"]).unwrap_or_default(),
            }),
        ),
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => (
            "edit",
            json!({
                "type": "edit",
                "filePath": field(&["Path", "TargetFile", "file_path", "path"]).unwrap_or_default(),
                "oldString": field(&["Target", "TargetContent", "old_string"]),
                "newString": field(&["Replacement", "ReplacementContent", "new_string"]),
            }),
        ),
        "write_file" | "write_to_file" => (
            "write",
            json!({
                "type": "write",
                "filePath": field(&["Path", "TargetFile", "file_path", "path"]).unwrap_or_default(),
                "content": field(&["Content", "CodeContent", "content"]).map(clip_output),
            }),
        ),
        "search_web" | "grep_search" | "find_by_name" | "list_dir" => (
            "search",
            json!({
                "type": "search",
                "query": field(&["query", "Query", "Pattern", "pattern", "SearchPath", "DirectoryPath"]).unwrap_or_default(),
            }),
        ),
        "read_url_content" | "fetch" => (
            "fetch",
            json!({
                "type": "fetch",
                "url": field(&["Url", "url"]).unwrap_or_default(),
            }),
        ),
        "invoke_subagent" => (
            "Subagent",
            json!({
                "type": "sub_agent",
                "subAgentType": field(&["TypeName", "type_name", "typeName"]).unwrap_or_default(),
                "description": field(&["Role", "role", "Prompt", "prompt"]).unwrap_or_default(),
                "log": "",
            }),
        ),
        "send_message" => (
            "send_message",
            json!({
                "type": "plain_text",
                "text": field(&["Message", "message"]).unwrap_or_default(),
            }),
        ),
        "swarm" => (
            "Swarm",
            json!({
                "type": "plain_text",
                "text": field(&["brief", "title", "name", "action"]).unwrap_or_default(),
            }),
        ),
        _ => ("tool", json!({"type": "unknown", "input": args})),
    }
}

fn antigravity_transcript_entry_state(entry: &Value) -> &'static str {
    let status = entry["status"].as_str().unwrap_or_default();
    let kind = entry["type"].as_str().unwrap_or_default();
    let has_tools = entry["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty());
    match (kind, status) {
        ("PLANNER_RESPONSE", "DONE") if !has_tools => "completed",
        ("PLANNER_RESPONSE", "ERROR") => "failed",
        ("PLANNER_RESPONSE", "CANCELED" | "CANCELLED") => "canceled",
        _ => "running",
    }
}

/// Incrementally parses newly appended bytes from an Antigravity `transcript.jsonl`,
/// returning `(consumed_bytes, total_lines, next_state)`.
///
/// Any incomplete non-newline-terminated trailing JSON fragment is left unconsumed
/// so the next poll retries from the start of that line once the writer flushes it.
pub fn antigravity_transcript_step(
    chunk: &[u8],
    base_lines: usize,
    woke_at_lines: usize,
) -> (usize, usize, Option<&'static str>) {
    let mut consumed = 0usize;
    let mut lines = base_lines;
    let mut last: Option<Value> = None;
    let mut offset = 0usize;
    while offset < chunk.len() {
        if let Some(rel_nl) = chunk[offset..].iter().position(|&b| b == b'\n') {
            let next_offset = offset + rel_nl + 1;
            let segment = &chunk[offset..offset + rel_nl];
            let text = String::from_utf8_lossy(segment);
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                lines += 1;
                if let Ok(entry) = serde_json::from_str::<Value>(trimmed) {
                    last = Some(entry);
                }
            }
            consumed = next_offset;
            offset = next_offset;
        } else {
            let segment = &chunk[offset..];
            let text = String::from_utf8_lossy(segment);
            let trimmed = text.trim();
            if !trimmed.is_empty()
                && let Ok(entry) = serde_json::from_str::<Value>(trimmed)
            {
                lines += 1;
                last = Some(entry);
                consumed = chunk.len();
            }
            break;
        }
    }
    if lines <= woke_at_lines {
        return (consumed, lines, None);
    }
    let state = last.as_ref().map(antigravity_transcript_entry_state);
    (consumed, lines, state)
}

/// Inspects an Antigravity `transcript.jsonl` to determine line count and
/// live execution state (`running`, `completed`, `failed`, `canceled`) relative
/// to `woke_at_lines` (the line count when the subagent was last woken).
#[cfg(test)]
pub fn antigravity_transcript_state(
    record: &str,
    woke_at_lines: usize,
) -> (usize, Option<&'static str>) {
    let mut lines = 0usize;
    let mut last: Option<Value> = None;
    for line in record.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        lines += 1;
        if let Ok(entry) = serde_json::from_str::<Value>(trimmed) {
            last = Some(entry);
        }
    }
    if lines <= woke_at_lines {
        return (lines, None);
    }
    let state = last.as_ref().map(antigravity_transcript_entry_state);
    (lines, state)
}

/// Antigravity's compact `transcript.jsonl` record of a conversation (used for
/// subagents and swarm workers), as Aries timeline items.
pub fn antigravity(record: &str) -> Vec<Value> {
    let mut items = Items::default();
    let mut pending_tools: std::collections::VecDeque<usize> = std::collections::VecDeque::new();
    let finish_pending = |list: &mut Vec<Value>, pending: &mut std::collections::VecDeque<usize>| {
        while let Some(idx) = pending.pop_front() {
            if let Some(row) = list.get_mut(idx)
                && row["status"] == "running"
            {
                row["status"] = json!("completed");
            }
        }
    };

    for line in record.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let at = &entry["created_at"];
        let step_index = entry["step_index"].as_u64().unwrap_or(0);
        match entry["type"].as_str() {
            Some("USER_INPUT") => {
                finish_pending(&mut items.list, &mut pending_tools);
                if let Some(text) = entry["content"].as_str().and_then(extract_agy_user_input) {
                    let mut row = json!({"type":"user_message","text":text});
                    if !at.is_null() {
                        row["at"] = at.clone();
                    }
                    items.push(row);
                }
            }
            Some("SYSTEM_MESSAGE") => {
                finish_pending(&mut items.list, &mut pending_tools);
                if let Some(text) = entry["content"]
                    .as_str()
                    .and_then(extract_agy_system_message)
                {
                    let mut row = json!({"type":"user_message","text":text});
                    if !at.is_null() {
                        row["at"] = at.clone();
                    }
                    items.push(row);
                }
            }
            Some("PLANNER_RESPONSE") => {
                finish_pending(&mut items.list, &mut pending_tools);
                if let Some(thinking) = entry["thinking"].as_str() {
                    items.text("reasoning", thinking);
                }
                if let Some(calls) = entry["tool_calls"].as_array() {
                    for (idx, call) in calls.iter().enumerate() {
                        let raw_name = call["name"].as_str().unwrap_or("tool");
                        let args = decode_agy_args(&call["args"]);
                        let bare = raw_name.rsplit(':').next().unwrap_or(raw_name);
                        if bare == "update_steps" {
                            if let Some(steps) = args["steps"].as_array() {
                                let todo_items: Vec<Value> = steps
                                    .iter()
                                    .map(|step| {
                                        let st = step["status"].as_str();
                                        let done = matches!(st, Some("done" | "completed"));
                                        let norm = match st {
                                            Some("done" | "completed") => "completed",
                                            Some("in_progress" | "inProgress") => "in_progress",
                                            Some(other) => other,
                                            None => "pending",
                                        };
                                        json!({"text": step["title"], "completed": done, "status": norm})
                                    })
                                    .collect();
                                items.push(json!({"type":"todo","items":todo_items,"tasks":true}));
                            }
                            // Reserve a slot so the corresponding `GENERIC` step does not
                            // accidentally attach to a neighbouring tool call.
                            pending_tools.push_back(usize::MAX);
                            continue;
                        }
                        let (kind_name, detail) = agy_tool_detail(raw_name, &args);
                        let display = if kind_name == "tool" { bare } else { kind_name };
                        let mut row = tool(
                            &format!("step-{step_index}-{idx}"),
                            display,
                            "running",
                            detail,
                            None,
                        );
                        if !at.is_null() {
                            row["at"] = at.clone();
                        }
                        let pos = items.list.len();
                        items.push(row);
                        pending_tools.push_back(pos);
                    }
                }
                if let Some(content) = entry["content"].as_str() {
                    items.text_at("assistant_message", content, at);
                }
            }
            Some("GENERIC") => {
                let Some(idx) = pending_tools.pop_front() else {
                    continue;
                };
                if idx == usize::MAX {
                    continue;
                }
                let Some(row) = items.list.get_mut(idx) else {
                    continue;
                };
                let status_str = entry["status"].as_str().unwrap_or_default();
                let err_field = entry["error"].as_str().filter(|s| !s.trim().is_empty());
                let failed = status_str == "ERROR" || err_field.is_some();
                let canceled = matches!(status_str, "CANCELED" | "CANCELLED");
                row["status"] = json!(if failed {
                    "failed"
                } else if canceled {
                    "canceled"
                } else {
                    "completed"
                });
                let cleaned = entry["content"]
                    .as_str()
                    .map(strip_agy_timestamps)
                    .unwrap_or_default();
                if failed {
                    let message = err_field.unwrap_or(cleaned);
                    if !message.is_empty() {
                        row["error"] = json!(clip_output(message));
                    }
                }
                if !cleaned.is_empty() {
                    let out = clip_output(cleaned);
                    match row["detail"]["type"].as_str() {
                        Some("shell" | "unknown") => row["detail"]["output"] = json!(out),
                        Some("read") if row["detail"]["content"].is_null() => {
                            row["detail"]["content"] = json!(out);
                        }
                        Some("fetch") => row["detail"]["result"] = json!(out),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    items.list
}

/// What an Antigravity subagent or swarm worker said and did, read from its
/// live `transcript.jsonl` under `<profile>/antigravity-acp/brain/<id>/`.
pub fn antigravity_subagent(settings: &Value, conversation_id: &str) -> Option<Vec<Value>> {
    let path = antigravity_transcript_path(settings, conversation_id)?;
    let record = fs::read_to_string(path).ok()?;
    Some(antigravity(&record))
}

/// The pictures of the message Claude Code recorded under `message`
/// (its uuid, the id the message was sent with), as `{mimeType, data}`:
/// for messages whose pictures this service did not keep itself.
pub fn claude_pictures(settings: &Value, session: &str, message: &str) -> Vec<Value> {
    let Some(record) = claude_record(settings, session).and_then(|path| fs::read_to_string(path).ok()) else {
        return Vec::new();
    };
    let needle = format!("\"uuid\":\"{message}\"");
    let Some(entry) = record
        .lines()
        .filter(|line| line.contains(&needle))
        .find_map(|line| serde_json::from_str::<Value>(line).ok())
    else {
        return Vec::new();
    };
    entry["message"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "image" && block["source"]["type"] == "base64")
        .filter_map(|block| {
            let mime = block["source"]["media_type"].as_str()?;
            let data = block["source"]["data"].as_str()?;
            mime.starts_with("image/").then(|| json!({"mimeType":mime,"data":data}))
        })
        .collect()
}

/// Makes a session that is `session` up to, and not with, the message
/// `message` (by the id Claude Code recorded it under), and answers its
/// id: a record beside the old one, the same lines under the new id.
/// The old record is not changed.
/// `None` when nothing would be left of the conversation (the message is
/// its first): Claude Code resumes no session with no messages in it, so
/// the conversation begins a session anew.
pub fn cut(settings: &Value, session: &str, message: &str) -> Result<Option<String>, String> {
    let path =
        claude_record(settings, session).ok_or("Claude Code has no record of this conversation")?;
    let record = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let fresh = uuid::Uuid::new_v4().to_string();
    let mut kept = String::new();
    let mut found = false;
    let mut said = false;
    for line in record.lines() {
        let entry = serde_json::from_str::<Value>(line).unwrap_or(Value::Null);
        if entry["uuid"] == message {
            found = true;
            break;
        }
        said |= matches!(entry["type"].as_str(), Some("user" | "assistant"));
        kept.push_str(&line.replace(session, &fresh));
        kept.push('\n');
    }
    if !found {
        return Err("Claude Code's record does not have that message".into());
    }
    if !said {
        return Ok(None);
    }
    fs::write(path.with_file_name(format!("{fresh}.jsonl")), kept)
        .map_err(|error| error.to_string())?;
    Ok(Some(fresh))
}

/// Where the CLI of a provider of `family` (Claude Code or Codex) keeps
/// its record of `session`, if it is on this host.
pub fn record(family: &str, settings: &Value, session: &str) -> Option<PathBuf> {
    match family {
        "claude" => claude_record(settings, session),
        // An id, as the CLIs make them: not a path to anywhere.
        "codex"
            if !session.is_empty()
                && session
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-') =>
        {
            let tail = format!("-{session}.jsonl");
            find(
                &crate::models::kept(settings, "CODEX_HOME", ".codex").join("sessions"),
                3,
                &|name| name.starts_with("rollout-") && name.ends_with(&tail),
            )
        }
        _ => None,
    }
}

/// What the record at `path` says from byte `from` on, and the byte it
/// was read to: where to go on from as the CLI writes more. A line it is
/// in the middle of writing is left for then.
pub fn since(family: &str, path: &Path, from: usize) -> std::io::Result<(Vec<Value>, usize)> {
    let mut text = fs::read_to_string(path)?;
    let last = text.rfind('\n').map_or(0, |at| at + 1);
    if serde_json::from_str::<Value>(&text[last..]).is_err() {
        text.truncate(last);
    }
    let items = if family == "codex" {
        codex_items(&text, from)
    } else {
        claude_items(&text, false, from)
    };
    Ok((items, text.len()))
}

/// The model and reasoning effort `session` ran on last, as its CLI's record
/// says them: Claude Code's on each reply (`message.model`, `effort`), Codex's
/// on each turn (`turn_context`). Either is `None` where the record does not
/// say it (an older CLI, a session that never answered).
pub fn last_choice(family: &str, settings: &Value, session: &str) -> (Option<String>, Option<String>) {
    record(family, settings, session)
        .and_then(|path| fs::read_to_string(path).ok())
        .map(|text| last_choice_in(family, &text))
        .unwrap_or_default()
}

fn last_choice_in(family: &str, record: &str) -> (Option<String>, Option<String>) {
    let (mut model, mut effort) = (None, None);
    let text = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    for (_, line) in lines(record) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        let (said_model, said_effort) = match (family, entry["type"].as_str()) {
            // A reply Claude Code made up itself (an API error) names no model.
            ("claude", Some("assistant")) if entry["message"]["model"] != "<synthetic>" => {
                (&entry["message"]["model"], &entry["effort"])
            }
            ("codex", Some("turn_context")) => (&entry["payload"]["model"], &entry["payload"]["effort"]),
            _ => continue,
        };
        model = text(said_model).or(model);
        effort = text(said_effort).or(effort);
    }
    (model, effort)
}

/// What was said in `session` of a provider of `family`, by its CLI's
/// record: nothing if there is no such record here.
pub fn read(family: &str, settings: &Value, session: &str) -> Vec<Value> {
    if family == "antigravity" {
        // An id, as the CLIs make them: not a path to anywhere.
        if session.is_empty()
            || !session
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return Vec::new();
        }
        return antigravity_subagent(settings, session).unwrap_or_default();
    }
    record(family, settings, session)
        .and_then(|path| since(family, &path, 0).ok())
        .map(|(said, _)| said)
        .unwrap_or_default()
}

/// Where a folder's repository is kept, from its `origin` (`git@github.com:
/// me/app.git`, `https://github.com/me/app`): its host and path
/// (`github.com/me/app`), the same for every clone and worktree of it, and
/// its name (`me/app`).
pub fn remote_key(url: &str) -> Option<(String, String)> {
    let url = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let rest = match url.split_once("://") {
        Some((_, rest)) => rest.split_once('@').map_or(rest, |(_, after)| after).to_owned(),
        // scp-like: `git@host:path`.
        None => {
            let (host, path) = url.split_once(':')?;
            let host = host.split_once('@').map_or(host, |(_, after)| after);
            format!("{host}/{path}")
        }
    };
    let mut parts = rest.splitn(2, '/');
    let host = parts.next()?.split(':').next()?.to_lowercase();
    let path = parts.next()?.trim_matches('/');
    if host.is_empty() || path.is_empty() {
        return None;
    }
    let name: Vec<&str> = path.rsplitn(3, '/').take(2).collect();
    let repository = name.into_iter().rev().collect::<Vec<_>>().join("/");
    Some((format!("{host}/{path}"), repository))
}

/// The folders Claude Code's and Codex's sessions ran in, as projects to
/// bring in with their sessions (as T3 Code brings them in): each
/// folder still there, its sessions newest first, how many, when last,
/// from which agents, and its repository (`origin`'s, the same for every
/// clone and worktree). `sessions` are what [`recent`] lists; the newest
/// folder first.
pub fn projects(sessions: Vec<Value>) -> Vec<Value> {
    let mut folders: Vec<(String, Vec<Value>)> = Vec::new();
    for session in sessions {
        let Some(cwd) = session["cwd"].as_str().map(str::to_owned) else { continue };
        match folders.iter_mut().find(|(path, _)| *path == cwd) {
            Some((_, of)) => of.push(session),
            None => folders.push((cwd, vec![session])),
        }
    }
    let mut projects: Vec<Value> = folders
        .into_iter()
        .filter(|(path, _)| Path::new(path).is_dir())
        .map(|(path, mut of)| {
            of.sort_by(|a, b| b["lastActivityAt"].as_str().cmp(&a["lastActivityAt"].as_str()));
            let mut sources: Vec<&str> = Vec::new();
            for session in &of {
                if let Some(provider) = session["providerId"].as_str()
                    && !sources.contains(&provider)
                {
                    sources.push(provider);
                }
            }
            let sources: Vec<String> = sources.into_iter().map(str::to_owned).collect();
            let origin = std::process::Command::new("git")
                .args(["-C", &path, "config", "--get", "remote.origin.url"])
                .stdin(std::process::Stdio::null())
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned());
            let git = std::process::Command::new("git")
                .args(["-C", &path, "rev-parse", "--is-inside-work-tree"])
                .stdin(std::process::Stdio::null())
                .output()
                .is_ok_and(|out| out.status.success());
            let (remote, repository) = origin.as_deref().and_then(remote_key).unzip();
            let title = path.trim_end_matches('/').rsplit('/').next().unwrap_or(&path).to_owned();
            json!({"path":path,"title":title,"git":git,"remoteKey":remote,"repository":repository,
                "threads":of.len(),"lastActivityAt":of[0]["lastActivityAt"],"sources":sources,"sessions":of})
        })
        .collect();
    projects.sort_by(|a, b| b["lastActivityAt"].as_str().cmp(&a["lastActivityAt"].as_str()));
    projects
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_repository_is_known_by_its_origin_however_written() {
        for url in [
            "git@github.com:me/app.git",
            "https://github.com/me/app",
            "https://user@github.com/me/app.git/",
            "ssh://git@github.com:22/me/app.git",
        ] {
            assert_eq!(remote_key(url), Some(("github.com/me/app".into(), "me/app".into())), "{url}");
        }
        assert_eq!(
            remote_key("https://gitlab.example.com/group/sub/app.git"),
            Some(("gitlab.example.com/group/sub/app".into(), "sub/app".into()))
        );
        assert_eq!(remote_key("not a url"), None);
    }

    #[test]
    fn sessions_become_the_projects_of_their_folders() {
        let here = tempfile::tempdir().unwrap();
        let (a, b) = (here.path().join("a"), here.path().join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let session = |cwd: &Path, id: &str, at: &str, provider: &str| {
            json!({"providerId":provider,"providerHandleId":id,"cwd":cwd,"lastActivityAt":at})
        };
        let gone = here.path().join("gone");
        let found = projects(vec![
            session(&a, "1", "2026-11-01T00:00:00Z", "claude"),
            session(&b, "2", "2026-11-20T00:00:00Z", "codex"),
            session(&a, "3", "2026-11-10T00:00:00Z", "codex"),
            session(&gone, "4", "2026-11-25T00:00:00Z", "claude"),
        ]);
        let paths: Vec<_> = found.iter().map(|p| p["path"].clone()).collect();
        assert_eq!(paths, [json!(b), json!(a)], "newest first, a folder no longer there left out");
        assert_eq!(found[1]["threads"], 2);
        assert_eq!(found[1]["lastActivityAt"], "2026-11-10T00:00:00Z");
        assert_eq!(found[1]["sessions"][0]["providerHandleId"], "3");
        assert_eq!(found[1]["sources"], json!(["codex", "claude"]));
        assert_eq!(found[1]["git"], false);
    }

    use super::*;

    #[test]
    fn a_session_is_taken_on_the_model_and_effort_it_ran_on_last() {
        let lines = |entries: &[Value]| entries.iter().map(|e| format!("{e}\n")).collect::<String>();
        let claude = lines(&[
            json!({"type":"user","permissionMode":"default","message":{"content":"go"}}),
            json!({"type":"assistant","effort":"high","message":{"model":"claude-sonnet-5-5","content":[]}}),
            json!({"type":"user","message":{"content":"/model opus"}}),
            json!({"type":"assistant","effort":"xhigh","message":{"model":"claude-opus-5-5","content":[]}}),
            // An API error Claude Code answers with itself: not a model it ran on.
            json!({"type":"assistant","message":{"model":"<synthetic>","content":[]}}),
        ]);
        assert_eq!(last_choice_in("claude", &claude), (Some("claude-opus-5-5".into()), Some("xhigh".into())));
        // An older Claude Code: no effort said.
        let older = lines(&[json!({"type":"assistant","message":{"model":"claude-sonnet-4-5","content":[]}})]);
        assert_eq!(last_choice_in("claude", &older), (Some("claude-sonnet-4-5".into()), None));
        let codex = lines(&[
            json!({"type":"turn_context","payload":{"model":"gpt-5-codex","effort":"medium"}}),
            json!({"type":"turn_context","payload":{"model":"gpt-5.5","effort":"xhigh"}}),
        ]);
        assert_eq!(last_choice_in("codex", &codex), (Some("gpt-5.5".into()), Some("xhigh".into())));
        // Nothing answered yet, and a line cut short.
        let unanswered = lines(&[json!({"type":"user","message":{"content":"go"}})]) + "{\"type\":\"assi";
        assert_eq!(last_choice_in("claude", &unanswered), (None, None));
    }

    #[test]
    fn an_agent_a_session_started_is_read_from_its_own_record() {
        let config = tempfile::tempdir().unwrap();
        let folder = config.path().join("projects/-w");
        let subs = folder.join("s1/subagents");
        fs::create_dir_all(&subs).unwrap();
        fs::write(folder.join("s1.jsonl"), format!("{}\n", json!({"type":"user","uuid":"u1","sessionId":"s1","message":{"content":"go"}}))).unwrap();
        fs::write(subs.join("agent-x1.meta.json"), json!({"toolUseId":"toolu_1","description":"Look around"}).to_string()).unwrap();
        let lines = [
            json!({"type":"user","isSidechain":true,"agentId":"x1","message":{"content":"Look around the folder"}}),
            json!({"type":"user","isSidechain":true,"isMeta":true,"message":{"content":"noted"}}),
            json!({"type":"assistant","isSidechain":true,"agentId":"x1","message":{"content":[{"type":"text","text":"Two files."}]}}),
        ];
        fs::write(subs.join("agent-x1.jsonl"), lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        let settings = json!({"env":{"CLAUDE_CONFIG_DIR":config.path()}});
        let items = claude_subagent(&settings, "s1", "toolu_1").unwrap();
        let said: Vec<_> = items.iter().map(|i| (i["type"].as_str().unwrap(), i["text"].as_str().unwrap_or_default())).collect();
        assert_eq!(said, [("user_message", "Look around the folder"), ("assistant_message", "Two files.")]);
        // Another call's agent, or a session with none: no record.
        assert!(claude_subagent(&settings, "s1", "toolu_2").is_none());
        assert!(claude_subagent(&settings, "s2", "toolu_1").is_none());
        // The session's own record still leaves its agents' words out.
        assert_eq!(read("claude", &settings, "s1").len(), 1);
    }

    #[test]
    fn a_cut_before_the_first_message_leaves_no_session_to_resume() {
        let config = tempfile::tempdir().unwrap();
        let folder = config.path().join("projects/-w");
        fs::create_dir_all(&folder).unwrap();
        let lines = [
            json!({"type":"queue-operation","sessionId":"s1"}),
            json!({"type":"user","uuid":"u1","sessionId":"s1","message":{"content":"hi"}}),
            json!({"type":"assistant","uuid":"a1","sessionId":"s1","message":{"content":[{"type":"text","text":"hello"}]}}),
            json!({"type":"user","uuid":"u2","sessionId":"s1","message":{"content":"more"}}),
        ];
        let record: String = lines.iter().map(|l| format!("{l}\n")).collect();
        fs::write(folder.join("s1.jsonl"), record).unwrap();
        let settings = json!({"env":{"CLAUDE_CONFIG_DIR":config.path()}});
        // Before the first message: nothing said would be left.
        assert_eq!(cut(&settings, "s1", "u1"), Ok(None));
        // Before a later one: a session with what came before, under its own id.
        let fresh = cut(&settings, "s1", "u2").unwrap().unwrap();
        let kept = fs::read_to_string(folder.join(format!("{fresh}.jsonl"))).unwrap();
        assert_eq!(kept.lines().count(), 3);
        assert!(!kept.contains("\"s1\"") && !kept.contains("u2"), "{kept}");
        assert_eq!(
            cut(&settings, "s1", "gone"),
            Err("Claude Code's record does not have that message".to_owned())
        );
    }

    #[test]
    fn claude_code_s_record_is_what_was_said_and_done() {
        let record = [
            json!({"type":"user","uuid":"u1","message":{"content":"fix it"}}),
            json!({"type":"user","isMeta":true,"message":{"content":"a note to itself"}}),
            json!({"type":"user","message":{"content":"<local-command-stdout>set</local-command-stdout>"}}),
            json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Looking."},
                {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}),
            json!({"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"a sub-agent"}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"a.txt"}]},
                "toolUseResult":{"stdout":"a.txt","stderr":""}}),
            json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"One file."}]}}),
            json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Done."}]}}),
            json!({"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error"}]}}),
        ]
        .map(|entry| entry.to_string())
        .join("\n");
        let items = claude(&record);
        let kinds: Vec<_> = items
            .iter()
            .map(|item| item["type"].as_str().unwrap())
            .collect();
        assert_eq!(
            kinds,
            [
                "user_message",
                "assistant_message",
                "tool_call",
                "tool_call",
                "assistant_message",
                "assistant_message"
            ]
        );
        assert_eq!(
            (&items[0]["text"], &items[0]["messageId"]),
            (&json!("fix it"), &json!("u1"))
        );
        assert_eq!(
            (&items[3]["status"], &items[3]["detail"]["output"]),
            (&json!("completed"), &json!("a.txt"))
        );
        assert_eq!(items[5]["text"], "\n\nDone.");
    }

    #[test]
    fn a_record_is_read_on_from_where_it_was_read_to() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s1.jsonl");
        let line = |entry: Value| format!("{entry}\n");
        let mut record = line(json!({"type":"user","uuid":"u1","message":{"content":"look"}}))
            + &line(json!({"type":"assistant","message":{"model":"m","content":[
                {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}));
        fs::write(&path, &record).unwrap();
        let (said, end) = since("claude", &path, 0).unwrap();
        assert_eq!((said.len(), end), (2, record.len()));
        assert_eq!(since("claude", &path, end).unwrap(), (vec![], end));

        // The call made before is known when it is answered; the line
        // being written now is left for the next time.
        record += &line(json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"t1","content":"a.txt"}]}}));
        record += &line(json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"One."}]}}));
        let whole = record.len();
        fs::write(&path, format!("{record}{}", r#"{"type":"assis"#)).unwrap();
        let (said, end) = since("claude", &path, end).unwrap();
        assert_eq!(end, whole);
        assert_eq!(
            (&said[0]["callId"], &said[0]["status"], &said[0]["detail"]["command"]),
            (&json!("t1"), &json!("completed"), &json!("ls"))
        );
        assert_eq!((said.len(), &said[1]["text"]), (2, &json!("One.")));

        // A reply that goes on joins what was read of it.
        record += &line(json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"Two."}]}}));
        fs::write(&path, &record).unwrap();
        let (said, _) = since("claude", &path, end).unwrap();
        assert_eq!((said.len(), &said[0]["text"]), (1, &json!("\n\nTwo.")));
    }

    #[test]
    fn a_compaction_is_said_and_its_summary_is_not_the_person_s() {
        let record = [
            json!({"type":"user","uuid":"u1","message":{"content":"go"}}),
            json!({"type":"system","subtype":"compact_boundary","content":"Conversation compacted"}),
            json!({"type":"user","uuid":"u2","isCompactSummary":true,"message":{"content":"This session is being continued"}}),
            json!({"type":"assistant","message":{"model":"m","content":[{"type":"text","text":"On."}]}}),
        ]
        .map(|entry| entry.to_string())
        .join("\n");
        let kinds: Vec<_> = claude(&record)
            .iter()
            .map(|item| item["type"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(kinds, ["user_message", "compaction", "assistant_message"]);
    }

    #[test]
    fn compaction_history_retains_available_metadata() {
        let record = json!({"type":"system","subtype":"compact_boundary","compactMetadata":{
            "trigger":"manual","preTokens":172000,"postTokens":46000
        }});
        let items = claude(&record.to_string());
        assert_eq!(items[0]["trigger"], "manual");
        assert_eq!(items[0]["beforeTokens"], 172000);
        assert_eq!(items[0]["afterTokens"], 46000);
        let record = json!({"type":"event_msg","payload":{"type":"item_completed",
            "item":{"type":"ContextCompaction","id":"one"}}});
        let items = codex(&record.to_string());
        assert_eq!(items[0]["type"], "compaction");
        assert_eq!(items[0]["compactionId"], "one");
        assert!(items[0]["trigger"].is_null());
    }

    #[test]
    fn codex_s_record_is_its_finished_items() {
        let done = |item: Value| {
            json!({"type":"event_msg","payload":{"type":"item_completed","item":item}}).to_string()
        };
        let record = [
            json!({"type":"response_item","payload":{"type":"message","role":"user"}}).to_string(),
            done(json!({"type":"UserMessage","id":"u","content":[{"type":"text","text":"go"}]})),
            done(json!({"type":"Reasoning","id":"r","summary_text":["Thinking it over"]})),
            done(json!({"type":"CommandExecution","id":"c","command":"ls","cwd":"/w","aggregated_output":"a\n","exit_code":0,"status":"completed"})),
            done(json!({"type":"AgentMessage","id":"a","content":[{"type":"Text","text":"done"}]})),
        ]
        .join("\n");
        let items = codex(&record);
        assert_eq!(items.len(), 4);
        assert_eq!(
            items[0],
            json!({"type":"user_message","text":"go","messageId":"u"})
        );
        assert_eq!(
            items[2]["detail"],
            json!({"type":"shell","command":"ls","cwd":"/w","output":"a\n","exitCode":0})
        );
        assert_eq!(items[3], json!({"type":"assistant_message","text":"done"}));
    }

    #[test]
    fn only_an_id_is_looked_for() {
        assert!(read("claude", &Value::Null, "../../etc/passwd").is_empty());
        assert!(read("codex", &Value::Null, "").is_empty());
        assert!(antigravity_transcript_path(&Value::Null, "../../etc/passwd").is_none());
        assert!(antigravity_transcript_path(&Value::Null, "").is_none());
    }

    #[test]
    fn antigravity_transcript_parses_prompts_tools_results_and_state() {
        let dir = tempfile::tempdir().unwrap();
        let cid = "94bf1a09-a58e-4669-b9d5-23407369b217";
        let log_dir = dir
            .path()
            .join("antigravity-acp/brain")
            .join(cid)
            .join(".system_generated/logs");
        fs::create_dir_all(&log_dir).unwrap();
        let running_lines = [
            json!({
                "step_index": 0,
                "source": "SYSTEM",
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-02T05:51:28Z",
                "content": "The following is a <SYSTEM_MESSAGE>.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T05:51:28Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Inspect mobile UI\n</SYSTEM_MESSAGE>"
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-02T05:51:29Z",
                "thinking": "Reading mobile files.",
                "tool_calls": [
                    {"name": "read_file", "args": {"Path": "\"/w/mobile/src/app/subagent.tsx\""}},
                    {"name": "run_command", "args": {"CommandLine": "\"git status\""}}
                ]
            }),
            json!({
                "step_index": 2,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-02T05:51:30Z",
                "content": "Created At: 2026-12-02T13:51:30+08:00\nCompleted At: 2026-12-02T13:51:31+08:00\nCreated At: 2026-12-02T13:51:30+08:00\nCompleted At: 2026-12-02T13:51:31+08:00\nShowing lines 1-2 of 2\n1: ok"
            }),
        ];
        let running_text: String = running_lines.iter().map(|l| format!("{l}\n")).collect();
        assert_eq!(antigravity_transcript_state(&running_text, 0), (3, Some("running")));
        let running_items = antigravity(&running_text);
        assert_eq!(running_items[0]["type"], "user_message");
        assert_eq!(running_items[0]["text"], "Inspect mobile UI");
        assert_eq!(running_items[1]["type"], "reasoning");
        assert_eq!(running_items[2]["detail"]["type"], "read");
        assert_eq!(running_items[2]["detail"]["filePath"], "/w/mobile/src/app/subagent.tsx");
        assert_eq!(running_items[2]["status"], "completed");
        assert_eq!(running_items[2]["detail"]["content"], "Showing lines 1-2 of 2\n1: ok");
        assert_eq!(running_items[3]["detail"]["type"], "shell");
        assert_eq!(running_items[3]["detail"]["command"], "git status");
        assert_eq!(running_items[3]["status"], "running");

        let done_lines = [
            json!({
                "step_index": 3,
                "source": "MODEL",
                "type": "GENERIC",
                "status": "ERROR",
                "error": "exit 1",
                "created_at": "2026-12-02T05:51:32Z",
                "content": "Created At: 2026-12-02T13:51:32+08:00\nfatal: not a repo"
            }),
            json!({
                "step_index": 4,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-02T05:51:35Z",
                "content": "Report sent to parent agent."
            }),
        ];
        let full_text = format!(
            "{running_text}{}",
            done_lines.iter().map(|l| format!("{l}\n")).collect::<String>()
        );
        fs::write(log_dir.join("transcript.jsonl"), &full_text).unwrap();
        assert_eq!(antigravity_transcript_state(&full_text, 0), (5, Some("completed")));
        assert_eq!(antigravity_transcript_state(&full_text, 5), (5, None));

        let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
        let items = antigravity_subagent(&settings, cid).unwrap();
        assert_eq!(items[3]["status"], "failed");
        assert_eq!(items[3]["error"], "exit 1");
        assert_eq!(items[4]["type"], "assistant_message");
        assert_eq!(items[4]["text"], "Report sent to parent agent.");
    }

    #[test]
    fn imported_claude_and_codex_records_keep_assistant_timestamps() {
        let claude_record = [
            json!({"type":"user","uuid":"u1","timestamp":"2026-12-01T08:30:00Z","message":{"content":"hi"}}),
            json!({"type":"assistant","timestamp":"2026-12-01T08:30:45Z","message":{"model":"m","content":[{"type":"text","text":"hello"}]}}),
        ]
        .map(|entry| entry.to_string())
        .join("\n");
        let c_items = claude(&claude_record);
        assert_eq!(c_items[0]["at"], "2026-12-01T08:30:00Z");
        assert_eq!(c_items[1]["at"], "2026-12-01T08:30:45Z");

        let codex_record = [
            json!({"type":"event_msg","timestamp":"2026-12-01T09:00:00Z","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"go"}]}}}),
            json!({"type":"event_msg","timestamp":"2026-12-01T09:02:10Z","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a1","content":[{"type":"Text","text":"done"}]}}}),
        ]
        .map(|entry| entry.to_string())
        .join("\n");
        let x_items = codex(&codex_record);
        assert_eq!(x_items[0]["at"], "2026-12-01T09:00:00Z");
        assert_eq!(x_items[1]["at"], "2026-12-01T09:02:10Z");
    }

    #[test]
    fn antigravity_transcript_step_reads_incrementally_and_handles_torn_lines() {
        let line1 = "{\"type\":\"USER_INPUT\",\"status\":\"DONE\"}\n";
        let partial_a = "{\"type\":\"PLANNER_RESPONSE\",";
        let partial_b = "\"status\":\"DONE\"}\n";

        let chunk1 = format!("{line1}{partial_a}");
        let (consumed1, lines1, state1) = antigravity_transcript_step(chunk1.as_bytes(), 0, 0);
        assert_eq!(consumed1, line1.len(), "must stop before incomplete trailing line");
        assert_eq!(lines1, 1);
        assert_eq!(state1, Some("running"));

        // Resume from committed byte offset once writer flushes remainder of line 2.
        let chunk2 = format!("{partial_a}{partial_b}");
        let (consumed2, lines2, state2) = antigravity_transcript_step(chunk2.as_bytes(), lines1, 0);
        assert_eq!(consumed2, chunk2.len());
        assert_eq!(lines2, 2);
        assert_eq!(state2, Some("completed"));

        // When woke_at_lines == 2, no new state is emitted until a 3rd line arrives.
        let (_, lines_same, state_none) = antigravity_transcript_step(b"", 2, 2);
        assert_eq!(lines_same, 2);
        assert_eq!(state_none, None);
    }
}

/// The files named as `named` says at most `depth` folders under `dir`,
/// each with when it was last written.
fn all(
    dir: &Path,
    depth: usize,
    named: &dyn Fn(&str) -> bool,
    found: &mut Vec<(std::time::SystemTime, PathBuf)>,
) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_file() && entry.file_name().to_str().is_some_and(named) {
            if let Ok(written) = entry.metadata().and_then(|metadata| metadata.modified()) {
                found.push((written, entry.path()));
            }
        } else if kind.is_dir() && depth > 0 {
            all(&entry.path(), depth - 1, named, found);
        }
    }
}

/// The sessions `family`'s CLI has records of on this host, the latest
/// first: for a person to pick one to bring into Aries. Each is read
/// only as far as it says where it ran and what was first asked.
pub fn recent(
    provider: &str,
    family: &str,
    settings: &Value,
    limit: usize,
    query: &str,
) -> Vec<Value> {
    use std::io::{BufRead, BufReader};
    // Only Claude Code's and Codex's sessions are kept where they can be
    // read and continued: another family (Gemini CLI, Antigravity) has
    // none to give, rather than Claude Code's under its own name.
    if !matches!(family, "claude" | "codex") {
        return Vec::new();
    }
    let mut records = Vec::new();
    if family == "codex" {
        let dir = crate::models::kept(settings, "CODEX_HOME", ".codex").join("sessions");
        all(
            &dir,
            3,
            &|name| name.starts_with("rollout-") && name.ends_with(".jsonl"),
            &mut records,
        );
    } else {
        let dir = crate::models::kept(settings, "CLAUDE_CONFIG_DIR", ".claude").join("projects");
        all(&dir, 1, &|name| name.ends_with(".jsonl"), &mut records);
    }
    records.sort_by(|left, right| right.0.cmp(&left.0));
    let query = query.to_lowercase();
    let mut sessions = Vec::new();
    // With something to find, further back is looked through for it.
    for (written, path) in
        records
            .into_iter()
            .take(if query.is_empty() { limit } else { limit * 5 })
    {
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        let (mut id, mut cwd, mut first) = (None::<String>, None::<String>, None::<String>);
        for line in BufReader::new(file).lines().take(120).map_while(Result::ok) {
            let Ok(entry) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if family == "codex" {
                let payload = &entry["payload"];
                if entry["type"] == "session_meta" {
                    id = payload["id"].as_str().map(str::to_owned);
                    cwd = payload["cwd"].as_str().map(str::to_owned);
                } else if payload["type"] == "item_completed"
                    && payload["item"]["type"] == "UserMessage"
                {
                    first = payload["item"]["content"][0]["text"]
                        .as_str()
                        .map(str::to_owned);
                }
            } else {
                id = id.or_else(|| entry["sessionId"].as_str().map(str::to_owned));
                cwd = cwd.or_else(|| entry["cwd"].as_str().map(str::to_owned));
                if entry["type"] == "user"
                    && entry["isMeta"] != true
                    && entry["isSidechain"] != true
                {
                    let content = &entry["message"]["content"];
                    first = content
                        .as_str()
                        .or_else(|| {
                            content
                                .as_array()?
                                .iter()
                                .find_map(|block| block["text"].as_str())
                        })
                        .and_then(typed)
                        .map(str::to_owned);
                }
            }
            if id.is_some() && cwd.is_some() && first.is_some() {
                break;
            }
        }
        let (Some(id), Some(cwd)) = (id, cwd) else {
            continue;
        };
        let title: String = first.unwrap_or_default().chars().take(120).collect();
        if !query.is_empty()
            && !title.to_lowercase().contains(&query)
            && !cwd.to_lowercase().contains(&query)
        {
            continue;
        }
        sessions.push(json!({"providerId":provider,"providerLabel":if family == "codex" { "Codex" } else { "Claude" },
            "providerHandleId":id,"cwd":cwd,"title":if title.is_empty() { Value::Null } else { json!(title) },
            "lastActivityAt":chrono::DateTime::<chrono::Utc>::from(written).to_rfc3339()}));
        if sessions.len() == limit {
            break;
        }
    }
    sessions
}
