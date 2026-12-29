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
    ops::transcript::{
        antigravity_app_data_dir, claude_answered_named, claude_detail, claude_said,
    },
    tool,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{Read, Seek, SeekFrom},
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

fn refused_call(text: &str) -> bool {
    text.starts_with("The user doesn't want to proceed with this tool use")
}

fn interrupted_during_a_call(content: &Value) -> bool {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["text"].as_str())
        .any(|text| text.starts_with("[Request interrupted by user for tool use"))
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
    let mut refused: Vec<Value> = Vec::new();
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
                if interrupted_during_a_call(content) {
                    for mut item in refused.drain(..) {
                        if emit {
                            item["status"] = json!("canceled");
                            item["error"] = Value::Null;
                            items.push(item);
                        }
                    }
                }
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
                            let extension =
                                match block["source"]["media_type"].as_str().unwrap_or_default() {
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
                            let text = claude_said(&block["content"]);
                            let refusal = block["is_error"] == true && refused_call(&text);
                            if !emit && !refusal {
                                items.note_kind("tool_call");
                                continue;
                            }
                            let failed = block["is_error"] == true;
                            let detail = claude_answered_named(
                                &name,
                                claude_detail(&name, &input),
                                &text,
                                &entry["toolUseResult"],
                                failed,
                            );
                            let status = if failed { "failed" } else { "completed" };
                            let item =
                                tool(id, &name, status, detail, failed.then_some(text.as_str()));
                            if refusal {
                                refused.push(item.clone());
                            }
                            if emit {
                                items.push(item);
                            } else {
                                items.note_kind("tool_call");
                            }
                        }
                        _ => {}
                    }
                }
                if !words.is_empty() || !pictures.is_empty() {
                    if emit {
                        // Pictures alone: their names stand for the words (`textToSend`).
                        let text = if words.is_empty() {
                            pictures
                                .iter()
                                .map(|name| format!("[{name}]"))
                                .collect::<Vec<_>>()
                                .join(" ")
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
                refused.clear();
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
                                    claude_detail(name, &block["input"]),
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
        "UserMessage" => {
            (!codex_words(&item["content"]).trim().is_empty()).then_some("user_message")
        }
        "AgentMessage" => {
            (!codex_words(&item["content"]).trim().is_empty()).then_some("assistant_message")
        }
        "Reasoning" => {
            (!codex_words(&item["summary_text"]).trim().is_empty()).then_some("reasoning")
        }
        "ContextCompaction" => Some("compaction"),
        "CommandExecution" | "McpToolCall" => Some("tool_call"),
        _ => None,
    }
}

fn codex_items_from(slice: &str, prev_kind: Option<&'static str>) -> Vec<Value> {
    let mut items = Items::default();
    if let Some(kind) = prev_kind {
        items.note_kind(kind);
    }
    for line in slice.split_inclusive('\n') {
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

fn codex_prev_kind(file: &mut fs::File, before: usize) -> std::io::Result<Option<&'static str>> {
    const CHUNK: usize = 64 * 1024;
    let mut end = before;
    let mut carry: Vec<u8> = Vec::new();
    while end > 0 {
        let start = end.saturating_sub(CHUNK);
        let read_len = end - start;
        file.seek(SeekFrom::Start(start as u64))?;
        let mut chunk = vec![0u8; read_len];
        file.read_exact(&mut chunk)?;
        chunk.extend_from_slice(&carry);
        let first_nl = if start > 0 {
            chunk.iter().position(|&b| b == b'\n')
        } else {
            None
        };
        let (head, complete) = match first_nl {
            Some(pos) => (&chunk[..pos], &chunk[pos + 1..]),
            None if start > 0 => {
                carry = chunk;
                end = start;
                continue;
            }
            None => (&[][..], &chunk[..]),
        };
        for line in complete.rsplit(|&b| b == b'\n') {
            if let Ok(text) = std::str::from_utf8(line)
                && let Some(kind) = codex_line_kind(text)
            {
                return Ok(Some(kind));
            }
        }
        carry = head.to_vec();
        end = start;
    }
    if !carry.is_empty()
        && let Ok(text) = std::str::from_utf8(&carry)
        && let Some(kind) = codex_line_kind(text)
    {
        return Ok(Some(kind));
    }
    Ok(None)
}

fn codex_items(record: &str, from: usize) -> Vec<Value> {
    if from >= record.len() {
        return Vec::new();
    }
    let mut prev_kind = None;
    let slice_start = if from == 0 {
        0
    } else {
        let pos = if record.is_char_boundary(from) && record.as_bytes()[from - 1] == b'\n' {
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
                    prev_kind = Some(kind);
                    break;
                }
            }
        }
        pos
    };
    if slice_start >= record.len() {
        return Vec::new();
    }
    codex_items_from(&record[slice_start..], prev_kind)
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

const AGY_MAX_META_BYTES: u64 = 1024 * 1024;
const AGY_MAX_SUBAGENT_DIR_SCAN: usize = 4096;
const AGY_MAX_SUBAGENT_FILES: usize = 512;
const AGY_MAX_INBOX_DIR_SCAN: usize = 8192;
const AGY_MAX_INBOX_FILES: usize = 2048;
const AGY_MAX_TRANSCRIPT_READ_BYTES: u64 = 2 * 1024 * 1024;
const AGY_MAX_POLL_CHUNK_BYTES: u64 = 512 * 1024;

fn is_valid_antigravity_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn antigravity_brain_root_dir(settings: &Value) -> Option<cap_std::fs::Dir> {
    let root = antigravity_app_data_dir(settings)?.join("brain");
    cap_std::fs::Dir::open_ambient_dir(&root, cap_std::ambient_authority()).ok()
}

/// Opens a regular non-symlink file confined inside `<profile>/antigravity-acp/brain/`.
fn open_antigravity_brain_file(
    settings: &Value,
    rel_path: &Path,
) -> Option<(cap_std::fs::File, u64)> {
    let brain = antigravity_brain_root_dir(settings)?;
    let meta = brain.symlink_metadata(rel_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let file = brain.open(rel_path).ok()?;
    let opened_meta = file.metadata().ok()?;
    if !opened_meta.is_file() {
        return None;
    }
    Some((file, opened_meta.len()))
}

fn read_bounded_brain_file(settings: &Value, rel_path: &Path, max_bytes: u64) -> Option<String> {
    let (file, len) = open_antigravity_brain_file(settings, rel_path)?;
    if len > max_bytes {
        return None;
    }
    let mut buf = Vec::with_capacity(len as usize);
    file.take(max_bytes).read_to_end(&mut buf).ok()?;
    String::from_utf8(buf).ok()
}

/// Where Antigravity ACP keeps a conversation's compact transcript:
/// `<profile>/antigravity-acp/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
#[cfg(test)]
pub fn antigravity_transcript_path(settings: &Value, conversation_id: &str) -> Option<PathBuf> {
    if !is_valid_antigravity_id(conversation_id) {
        return None;
    }
    let app_data = antigravity_app_data_dir(settings)?;
    Some(
        app_data
            .join("brain")
            .join(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    )
}

fn antigravity_transcript_rel_path(conversation_id: &str) -> Option<PathBuf> {
    if !is_valid_antigravity_id(conversation_id) {
        return None;
    }
    Some(
        PathBuf::from(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    )
}

/// Returns true iff `<brain>/<conversation_id>/.system_generated/logs/transcript.jsonl`
/// exists as a regular non-symlink file inside the Antigravity brain directory.
pub fn antigravity_has_transcript(settings: &Value, conversation_id: &str) -> bool {
    let Some(rel) = antigravity_transcript_rel_path(conversation_id) else {
        return false;
    };
    open_antigravity_brain_file(settings, &rel).is_some()
}

/// Bounded chunk read from an Antigravity `transcript.jsonl` for live polling.
pub struct AntigravityTranscriptChunk {
    pub bytes: Vec<u8>,
    pub start_offset: u64,
    pub rewound: bool,
}

/// Safely reads the next bounded chunk (up to 512 KiB) of `transcript.jsonl` without
/// following symlinks. Returns `None` when the file is absent, invalid, or unchanged
/// at `last_seen_len`. When the file shrank or jumped ahead by more than 2 MiB, sets
/// `rewound = true` so callers reset their cursor and `woke_at_lines`.
pub fn read_antigravity_transcript_chunk(
    settings: &Value,
    conversation_id: &str,
    start_offset: u64,
    last_seen_len: u64,
) -> Option<AntigravityTranscriptChunk> {
    let rel = antigravity_transcript_rel_path(conversation_id)?;
    let (mut file, len) = open_antigravity_brain_file(settings, &rel)?;
    if len == last_seen_len {
        return None;
    }
    let (mut actual_start, rewound, align_line) = if len < start_offset {
        (0u64, true, false)
    } else if len.saturating_sub(start_offset) > AGY_MAX_TRANSCRIPT_READ_BYTES {
        (len.saturating_sub(AGY_MAX_POLL_CHUNK_BYTES), true, true)
    } else {
        (start_offset, false, false)
    };
    if actual_start > 0 {
        file.seek(SeekFrom::Start(actual_start)).ok()?;
    }
    let to_read = len
        .saturating_sub(actual_start)
        .min(AGY_MAX_POLL_CHUNK_BYTES);
    let mut bytes = Vec::with_capacity(to_read as usize);
    file.take(to_read).read_to_end(&mut bytes).ok()?;
    if align_line {
        if let Some(nl) = bytes.iter().position(|&b| b == b'\n') {
            let skip = nl + 1;
            actual_start += skip as u64;
            bytes.drain(..skip);
        } else {
            actual_start += bytes.len() as u64;
            bytes.clear();
        }
    }
    Some(AntigravityTranscriptChunk {
        bytes,
        start_offset: actual_start,
        rewound,
    })
}

/// A member listed in `<brain>/<coordinator>/.system_generated/swarm/members.json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AntigravitySwarmMember {
    pub name: String,
    pub conversation_id: String,
    pub model: Option<String>,
    pub role: String,
    pub killed_or_stopped: bool,
    pub parked: bool,
    pub working: bool,
}

/// Snapshot of `<brain>/<coordinator>/.system_generated/swarm/members.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AntigravitySwarmRoster {
    pub title: Option<String>,
    pub members: Vec<AntigravitySwarmMember>,
}

/// Reads Antigravity's read-only Swarm roster file (`members.json`) for `root_session_id`.
pub fn antigravity_swarm_roster(
    settings: &Value,
    root_session_id: &str,
) -> Option<AntigravitySwarmRoster> {
    if !is_valid_antigravity_id(root_session_id) {
        return None;
    }
    let rel = PathBuf::from(root_session_id)
        .join(".system_generated")
        .join("swarm")
        .join("members.json");
    let raw = read_bounded_brain_file(settings, &rel, AGY_MAX_META_BYTES)?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let title = parsed["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut members = Vec::new();
    if let Some(map) = parsed["members"].as_object() {
        for (name, member) in map {
            let name = name.trim();
            if name.is_empty() {
                continue;
            }
            let Some(cid) = member["conversation_id"]
                .as_str()
                .map(str::trim)
                .filter(|s| is_valid_antigravity_id(s) && *s != root_session_id)
            else {
                continue;
            };
            let role = member["role"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("worker")
                .to_owned();
            if role == "coordinator" {
                continue;
            }
            let model = member["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let desired = member["desired_state"].as_str().unwrap_or_default();
            let phase = member["phase"].as_str().unwrap_or_default();
            let wake_mode = member["wake_mode"].as_str().unwrap_or_default();
            let killed_or_stopped = member["killed"] == true
                || matches!(desired, "KILLED" | "STOPPED")
                || matches!(phase, "KILLED" | "STOPPED");
            let parked = !killed_or_stopped && matches!(wake_mode, "mentions" | "anything");
            let working = !killed_or_stopped
                && !parked
                && matches!(wake_mode, "" | "working")
                && matches!(desired, "" | "RUNNING")
                && matches!(phase, "" | "RUNNING");
            members.push(AntigravitySwarmMember {
                name: name.to_owned(),
                conversation_id: cid.to_owned(),
                model,
                role,
                killed_or_stopped,
                parked,
                working,
            });
        }
    }
    members.sort_by(|a, b| a.name.cmp(&b.name));
    Some(AntigravitySwarmRoster { title, members })
}

/// A detached subagent record listed in `<brain>/<root>/.system_generated/subagents/<childId>.json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AntigravityDetachedSubagent {
    pub conversation_id: String,
    pub role: Option<String>,
    pub type_name: Option<String>,
    pub swarm_name: Option<String>,
    pub killed: bool,
}

fn swarm_name_from_descriptor_role(role: &str) -> Option<String> {
    let inner = role
        .trim()
        .strip_prefix("Swarm Worker (")?
        .strip_suffix(')')?
        .trim();
    (!inner.is_empty()).then(|| inner.trim_start_matches('@').to_owned())
}

/// Direct O(1) check of whether `<brain>/<root>/.system_generated/subagents/<childId>.json`
/// marks the child `SUBAGENT_STATE_KILLED`, without scanning the directory.
pub fn antigravity_subagent_is_killed(
    settings: &Value,
    root_session_id: &str,
    child_conversation_id: &str,
) -> bool {
    if !is_valid_antigravity_id(root_session_id) || !is_valid_antigravity_id(child_conversation_id)
    {
        return false;
    }
    let rel = PathBuf::from(root_session_id)
        .join(".system_generated")
        .join("subagents")
        .join(format!("{child_conversation_id}.json"));
    let Some(raw) = read_bounded_brain_file(settings, &rel, AGY_MAX_META_BYTES) else {
        return false;
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .is_some_and(|parsed| parsed["state"].as_str() == Some("SUBAGENT_STATE_KILLED"))
}

/// Returns the modification time of `<brain>/<child_id>/.system_generated/messages`
/// so callers can skip re-scanning an unchanged negative inbox on repeated polls.
pub fn antigravity_child_inbox_mtime(
    settings: &Value,
    child_conversation_id: &str,
) -> Option<std::time::SystemTime> {
    if !is_valid_antigravity_id(child_conversation_id) {
        return None;
    }
    let brain = antigravity_brain_root_dir(settings)?;
    let rel = PathBuf::from(child_conversation_id)
        .join(".system_generated")
        .join("messages");
    let meta = brain.symlink_metadata(&rel).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    meta.modified().ok().map(|t| t.into_std())
}

/// Lists detached subagent records under `<brain>/<root>/.system_generated/subagents/`,
/// prioritizing newest files deterministically when large sessions exceed the cap.
pub fn antigravity_detached_subagents(
    settings: &Value,
    root_session_id: &str,
) -> Vec<AntigravityDetachedSubagent> {
    if !is_valid_antigravity_id(root_session_id) {
        return Vec::new();
    }
    let Some(brain) = antigravity_brain_root_dir(settings) else {
        return Vec::new();
    };
    let rel_dir = PathBuf::from(root_session_id)
        .join(".system_generated")
        .join("subagents");
    let Ok(dir) = brain.open_dir(&rel_dir) else {
        return Vec::new();
    };
    let Ok(entries) = dir.entries() else {
        return Vec::new();
    };
    let mut candidates: Vec<(Option<std::time::SystemTime>, String)> = Vec::new();
    for entry in entries.flatten().take(AGY_MAX_SUBAGENT_DIR_SCAN) {
        let name = entry.file_name();
        let Some(fname) = name.to_str() else {
            continue;
        };
        let Some(stem) = fname.strip_suffix(".json") else {
            continue;
        };
        if !is_valid_antigravity_id(stem) || stem == root_session_id {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| t.into_std());
        candidates.push((mtime, stem.to_owned()));
    }
    // Newest first, with deterministic filename tie-break.
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut out = Vec::new();
    for (_, stem) in candidates.into_iter().take(AGY_MAX_SUBAGENT_FILES) {
        let rel_file = rel_dir.join(format!("{stem}.json"));
        let Some(raw) = read_bounded_brain_file(settings, &rel_file, AGY_MAX_META_BYTES) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Some(cid) = parsed["conversationId"].as_str()
            && cid != stem
        {
            continue;
        }
        let role = parsed["subagentDescriptor"]["role"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let type_name = parsed["subagentDescriptor"]["typeName"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let swarm_name = role.as_deref().and_then(swarm_name_from_descriptor_role);
        let killed = parsed["state"].as_str() == Some("SUBAGENT_STATE_KILLED");
        out.push(AntigravityDetachedSubagent {
            conversation_id: stem,
            role,
            type_name,
            swarm_name,
            killed,
        });
    }
    out
}

/// Inspects `<brain>/<child_id>/.system_generated/messages/*.json` (oldest first,
/// since launch messages arrive first) to find the parent's launching
/// `invoke_subagent` or `swarm` tool call (`(tool_call_id, tool_name)`).
pub fn antigravity_child_launch_call(
    settings: &Value,
    root_session_id: &str,
    child_conversation_id: &str,
) -> Option<(String, String)> {
    if !is_valid_antigravity_id(root_session_id) || !is_valid_antigravity_id(child_conversation_id)
    {
        return None;
    }
    let brain = antigravity_brain_root_dir(settings)?;
    let rel_dir = PathBuf::from(child_conversation_id)
        .join(".system_generated")
        .join("messages");
    let dir = brain.open_dir(&rel_dir).ok()?;
    let entries = dir.entries().ok()?;
    let mut candidates: Vec<(Option<std::time::SystemTime>, String)> = Vec::new();
    for entry in entries.flatten().take(AGY_MAX_INBOX_DIR_SCAN) {
        let name = entry.file_name();
        let Some(fname) = name.to_str() else {
            continue;
        };
        if !fname.ends_with(".json") || fname == "read.json" {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| t.into_std());
        candidates.push((mtime, fname.to_owned()));
    }
    // Oldest first so the launching message is found immediately even in large inboxes.
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    for (_, fname) in candidates.into_iter().take(AGY_MAX_INBOX_FILES) {
        let rel_file = rel_dir.join(&fname);
        let Some(raw) = read_bounded_brain_file(settings, &rel_file, AGY_MAX_META_BYTES) else {
            continue;
        };
        let Ok(msg) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if msg["sender"].as_str() != Some(root_session_id) {
            continue;
        }
        let tool_meta = &msg["sourceMetadata"]["tool"];
        if let Some(conv) = tool_meta["conversationId"].as_str()
            && conv != root_session_id
        {
            continue;
        }
        let call = &tool_meta["toolCall"];
        let Some(name) = call["name"].as_str() else {
            continue;
        };
        if !matches!(name, "invoke_subagent" | "swarm") {
            continue;
        }
        if let Some(id) = call["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some((id.to_owned(), name.to_owned()));
        }
    }
    None
}

/// Resolves an Antigravity tracked subagent or Swarm worker id (e.g. `call_123`,
/// `call_123:worker-1`, or `swarm:<cid>`) to its on-disk `conversationId` using
/// Antigravity's `swarm/members.json` and `subagents/` + child inbox launch metadata.
pub fn resolve_antigravity_subagent_conversation_id(
    settings: &Value,
    root_session_id: &str,
    subagent_id: &str,
    title_hint: Option<&str>,
    swarm_hint: bool,
) -> Option<String> {
    if let Some(cid) = subagent_id.strip_prefix("swarm:")
        && is_valid_antigravity_id(cid)
    {
        return Some(cid.to_owned());
    }
    let (launch_call_id, explicit_worker_name) = match subagent_id.split_once(':') {
        Some((call_id, worker)) if !call_id.is_empty() && !worker.is_empty() => {
            (call_id, Some(worker.trim().trim_start_matches('@')))
        }
        _ => (subagent_id, None),
    };
    let inferred_worker_name = explicit_worker_name.or_else(|| {
        title_hint
            .map(str::trim)
            .and_then(|t| t.strip_prefix('@'))
            .filter(|s| !s.is_empty())
    });

    if (swarm_hint || inferred_worker_name.is_some())
        && let Some(worker_name) = inferred_worker_name
        && let Some(roster) = antigravity_swarm_roster(settings, root_session_id)
        && let Some(member) = roster
            .members
            .iter()
            .find(|m| m.name.eq_ignore_ascii_case(worker_name))
    {
        return Some(member.conversation_id.clone());
    }

    let detached = antigravity_detached_subagents(settings, root_session_id);
    let mut matches: Vec<&AntigravityDetachedSubagent> = Vec::new();
    for child in &detached {
        if let Some((call_id, _)) =
            antigravity_child_launch_call(settings, root_session_id, &child.conversation_id)
            && call_id == launch_call_id
        {
            if let Some(worker_name) = inferred_worker_name {
                if child
                    .swarm_name
                    .as_deref()
                    .is_some_and(|n| n.eq_ignore_ascii_case(worker_name))
                {
                    return Some(child.conversation_id.clone());
                }
            } else {
                return Some(child.conversation_id.clone());
            }
            matches.push(child);
        }
    }
    if matches.len() == 1 {
        return Some(matches[0].conversation_id.clone());
    }
    if is_valid_antigravity_id(subagent_id) && antigravity_has_transcript(settings, subagent_id) {
        return Some(subagent_id.to_owned());
    }
    None
}

/// Decodes a value inside Antigravity `transcript.jsonl`'s `tool_calls[].args`,
/// where scalar and structured values are serialized as JSON strings
/// (e.g. `"\"/path/to/file\""`, `"5000"`).
fn decode_agy_arg(value: &Value) -> Value {
    match value {
        Value::String(s) => {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| Value::String(s.clone()))
        }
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
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => {
            let file_path =
                json!(field(&["Path", "TargetFile", "file_path", "path"]).unwrap_or_default());
            let edits = ["Edits", "edits", "ReplacementChunks", "replacement_chunks"]
                .iter()
                .find_map(|k| args[*k].as_array())
                .filter(|list| !list.is_empty());
            let detail = if let Some(edits) = edits {
                let blocks: Vec<(&str, &str)> = edits
                    .iter()
                    .filter_map(|e| {
                        let old = [
                            "Target",
                            "target",
                            "TargetContent",
                            "target_content",
                            "old_string",
                            "oldString",
                        ]
                        .iter()
                        .find_map(|k| e[*k].as_str());
                        let new = [
                            "Replacement",
                            "replacement",
                            "ReplacementContent",
                            "replacement_content",
                            "new_string",
                            "newString",
                        ]
                        .iter()
                        .find_map(|k| e[*k].as_str());
                        (old.is_some() || new.is_some())
                            .then(|| (old.unwrap_or_default(), new.unwrap_or_default()))
                    })
                    .collect();
                if blocks.is_empty() {
                    json!({"type": "edit", "filePath": file_path})
                } else {
                    crate::provider::diff::edit_from_blocks(file_path, blocks)
                }
            } else {
                let old = ["Target", "TargetContent", "old_string", "oldString"]
                    .iter()
                    .find_map(|k| args[*k].as_str());
                let new = [
                    "Replacement",
                    "ReplacementContent",
                    "new_string",
                    "newString",
                ]
                .iter()
                .find_map(|k| args[*k].as_str());
                if old.is_some() || new.is_some() {
                    crate::provider::diff::edit_from_texts(
                        file_path,
                        old.unwrap_or_default(),
                        new.unwrap_or_default(),
                    )
                } else {
                    json!({"type": "edit", "filePath": file_path})
                }
            };
            ("edit", detail)
        }
        "write_file" | "write_to_file" => {
            let file_path =
                json!(field(&["Path", "TargetFile", "file_path", "path"]).unwrap_or_default());
            let detail = match ["Content", "CodeContent", "content"]
                .iter()
                .find_map(|k| args[*k].as_str())
            {
                Some(content) => crate::provider::diff::write_detail(file_path, content),
                None => json!({"type": "write", "filePath": file_path}),
            };
            ("write", detail)
        }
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
        "post_message" => {
            let channel = field(&["channel", "Channel"])
                .map(|c| c.trim().trim_start_matches('#'))
                .filter(|c| !c.is_empty() && *c != "main");
            let text = field(&["text", "message", "Message", "content"]).unwrap_or_default();
            let body = match channel {
                Some(ch) if !text.is_empty() => format!("#{ch}\n{text}"),
                Some(ch) => format!("#{ch}"),
                None => text.to_owned(),
            };
            (
                "Post to swarm board",
                json!({
                    "type": "plain_text",
                    "text": body,
                }),
            )
        }
        "read_board" => {
            let text = if args["status"] == true {
                "Read swarm status".to_owned()
            } else if let Some(ch) = field(&["channel", "Channel"])
                .map(|c| c.trim().trim_start_matches('#'))
                .filter(|c| !c.is_empty() && *c != "main" && *c != "*")
            {
                format!("#{ch}")
            } else {
                String::new()
            };
            (
                "Read swarm board",
                json!({
                    "type": "plain_text",
                    "text": text,
                }),
            )
        }
        "swarm_wait" => (
            "Wait for swarm board",
            json!({
                "type": "plain_text",
                "text": field(&["for", "mode", "reason", "channel"]).unwrap_or_default(),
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

/// Incremental state carried across `antigravity_transcript_step_with_cursor` calls
/// so tool-result pairing (notably `swarm_wait` completion) and model tracking work
/// cleanly across chunk boundaries.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AntigravityTranscriptCursor {
    pub pending_tools: VecDeque<String>,
    pub saw_swarm_wait_done: bool,
    pub last_model: Option<String>,
}

fn antigravity_advance_cursor(
    cursor: &mut AntigravityTranscriptCursor,
    entry: &Value,
) -> Option<&'static str> {
    let status = entry["status"].as_str().unwrap_or_default();
    let kind = entry["type"].as_str().unwrap_or_default();
    match kind {
        "CHECKPOINT" => None,
        "USER_INPUT" => {
            cursor.pending_tools.clear();
            cursor.saw_swarm_wait_done = false;
            Some("running")
        }
        "SYSTEM_MESSAGE" => {
            let content = entry["content"].as_str().unwrap_or_default();
            if content.contains("All your subagents and background tasks have been stopped") {
                return None;
            }
            cursor.pending_tools.clear();
            cursor.saw_swarm_wait_done = false;
            Some("running")
        }
        "ERROR_MESSAGE" => {
            cursor.pending_tools.clear();
            cursor.saw_swarm_wait_done = false;
            Some("failed")
        }
        "PLANNER_RESPONSE" => {
            cursor.pending_tools.clear();
            cursor.saw_swarm_wait_done = false;
            if let Some(model) = entry["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                cursor.last_model = Some(model.to_owned());
            }
            if let Some(calls) = entry["tool_calls"].as_array() {
                for call in calls {
                    let raw = call["name"].as_str().unwrap_or("tool");
                    let bare = raw.rsplit(':').next().unwrap_or(raw);
                    cursor.pending_tools.push_back(bare.to_owned());
                }
            }
            let has_tools = !cursor.pending_tools.is_empty();
            Some(match status {
                "DONE" if !has_tools => "completed",
                "ERROR" => "failed",
                "CANCELED" | "CANCELLED" => "canceled",
                _ => "running",
            })
        }
        _ => {
            if let Some(tool_name) = cursor.pending_tools.pop_front()
                && tool_name == "swarm_wait"
                && status == "DONE"
            {
                cursor.saw_swarm_wait_done = true;
            }
            if cursor.saw_swarm_wait_done && cursor.pending_tools.is_empty() {
                Some("completed")
            } else {
                Some("running")
            }
        }
    }
}

/// Incrementally parses newly appended bytes from an Antigravity `transcript.jsonl`
/// while updating `cursor`, returning `(consumed_bytes, total_lines, next_state)`.
///
/// Any incomplete non-newline-terminated trailing JSON fragment is left unconsumed
/// so the next poll retries from the start of that line once the writer flushes it.
pub fn antigravity_transcript_step_with_cursor(
    chunk: &[u8],
    base_lines: usize,
    woke_at_lines: usize,
    cursor: &mut AntigravityTranscriptCursor,
) -> (usize, usize, Option<&'static str>) {
    let mut consumed = 0usize;
    let mut lines = base_lines;
    let mut last_state: Option<&'static str> = None;
    let mut offset = 0usize;
    while offset < chunk.len() {
        if let Some(rel_nl) = chunk[offset..].iter().position(|&b| b == b'\n') {
            let next_offset = offset + rel_nl + 1;
            let segment = &chunk[offset..offset + rel_nl];
            let text = String::from_utf8_lossy(segment);
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                lines += 1;
                if let Ok(entry) = serde_json::from_str::<Value>(trimmed)
                    && let Some(state) = antigravity_advance_cursor(cursor, &entry)
                {
                    last_state = Some(state);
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
                if let Some(state) = antigravity_advance_cursor(cursor, &entry) {
                    last_state = Some(state);
                }
                consumed = chunk.len();
            }
            break;
        }
    }
    if lines <= woke_at_lines {
        return (consumed, lines, None);
    }
    (consumed, lines, last_state)
}

/// Stateless wrapper around [`antigravity_transcript_step_with_cursor`].
#[cfg(test)]
pub fn antigravity_transcript_step(
    chunk: &[u8],
    base_lines: usize,
    woke_at_lines: usize,
) -> (usize, usize, Option<&'static str>) {
    let mut cursor = AntigravityTranscriptCursor::default();
    antigravity_transcript_step_with_cursor(chunk, base_lines, woke_at_lines, &mut cursor)
}

/// Inspects an Antigravity `transcript.jsonl` to determine line count and
/// live execution state (`running`, `completed`, `failed`, `canceled`) relative
/// to `woke_at_lines` (the line count when the subagent was last woken).
#[cfg(test)]
pub fn antigravity_transcript_state(
    record: &str,
    woke_at_lines: usize,
) -> (usize, Option<&'static str>) {
    let (_, lines, state) = antigravity_transcript_step(record.as_bytes(), 0, woke_at_lines);
    (lines, state)
}

/// Antigravity's compact `transcript.jsonl` record of a conversation (used for
/// subagents and swarm workers), as Aries timeline items.
pub fn antigravity(record: &str) -> Vec<Value> {
    antigravity_with_truncation(record, false)
}

fn antigravity_with_truncation(record: &str, truncated: bool) -> Vec<Value> {
    let mut items = Items::default();
    let mut pending_tools: VecDeque<usize> = VecDeque::new();
    let mut head_cut_off = truncated;
    let finish_pending = |list: &mut Vec<Value>, pending: &mut VecDeque<usize>| {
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
        let kind = entry["type"].as_str();
        if kind == Some("CHECKPOINT") {
            continue;
        }
        if head_cut_off
            && !matches!(
                kind,
                Some("USER_INPUT" | "SYSTEM_MESSAGE" | "PLANNER_RESPONSE" | "ERROR_MESSAGE")
            )
        {
            continue;
        }
        head_cut_off = false;
        match kind {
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
            Some("ERROR_MESSAGE") => {
                finish_pending(&mut items.list, &mut pending_tools);
                let message = entry["error"]
                    .as_str()
                    .or_else(|| entry["content"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(message) = message {
                    let mut row = json!({"type":"error","message":clip_output(message)});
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
                        let (kind_name, mut detail) = agy_tool_detail(raw_name, &args);
                        let display = if kind_name == "tool" { bare } else { kind_name };
                        let call_id = call["id"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("step-{step_index}-{idx}"));
                        if bare == "invoke_subagent" && detail["type"] == "sub_agent" {
                            detail["subagentIds"] = json!([call_id]);
                        }
                        let mut row = tool(&call_id, display, "running", detail, None);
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
                let in_progress = matches!(status_str, "RUNNING" | "PENDING" | "IN_PROGRESS");
                row["status"] = json!(if failed {
                    "failed"
                } else if canceled {
                    "canceled"
                } else if in_progress {
                    "running"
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
                let final_status = row["status"].as_str().unwrap_or("completed").to_owned();
                let row_name = row["name"].as_str().unwrap_or_default().to_owned();
                if matches!(row["detail"]["type"].as_str(), Some("shell" | "unknown")) {
                    let raw = if cleaned.is_empty() {
                        Value::Null
                    } else {
                        json!(cleaned)
                    };
                    crate::orchestration::brief::re_enrich_tool_detail_with_raw(
                        &row_name,
                        &final_status,
                        &mut row["detail"],
                        &raw,
                    );
                }
                if !cleaned.is_empty() {
                    let out = clip_output(cleaned);
                    match row["detail"]["type"].as_str() {
                        Some("shell" | "unknown") => row["detail"]["output"] = json!(out),
                        Some("read") if row["detail"]["content"].is_null() => {
                            row["detail"]["content"] = json!(out);
                        }
                        Some("fetch") => row["detail"]["result"] = json!(out),
                        Some("plain_text")
                            if row["detail"]["text"]
                                .as_str()
                                .is_none_or(|t| t.trim().is_empty()) =>
                        {
                            row["detail"]["text"] = json!(out);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    items.list
}

/// Parses a possibly tail-truncated slice of `transcript.jsonl`, skipping leading
/// orphaned tool-result steps when `truncated` is true so a cut-off tail without
/// its preceding `PLANNER_RESPONSE` never fabricates a false `running` state.
fn antigravity_tail_state_from_slice(
    slice: &[u8],
    truncated: bool,
) -> (Option<&'static str>, Option<String>, bool) {
    let mut cursor = AntigravityTranscriptCursor::default();
    let mut head_cut_off = truncated;
    let mut saw_boundary = !truncated;
    let mut last_state: Option<&'static str> = None;
    for line in String::from_utf8_lossy(slice).lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = entry["type"].as_str();
        if kind == Some("CHECKPOINT") {
            continue;
        }
        let is_boundary = matches!(
            kind,
            Some("USER_INPUT" | "SYSTEM_MESSAGE" | "PLANNER_RESPONSE" | "ERROR_MESSAGE")
        );
        if head_cut_off && !is_boundary {
            continue;
        }
        if is_boundary {
            saw_boundary = true;
            head_cut_off = false;
        }
        if let Some(state) = antigravity_advance_cursor(&mut cursor, &entry) {
            last_state = Some(state);
        }
    }
    let state = if saw_boundary { last_state } else { None };
    (state, cursor.last_model, saw_boundary)
}

/// Reads the tail of an Antigravity `transcript.jsonl` to determine its current
/// execution state (`running` / `completed` / `failed` / `canceled`) and latest
/// executed model without loading arbitrarily huge transcripts into memory or
/// following symlinks.
pub fn antigravity_transcript_tail_state(
    settings: &Value,
    conversation_id: &str,
) -> (Option<&'static str>, Option<String>) {
    let Some(rel) = antigravity_transcript_rel_path(conversation_id) else {
        return (None, None);
    };
    let Some((mut file, len)) = open_antigravity_brain_file(settings, &rel) else {
        return (None, None);
    };
    if len == 0 {
        return (None, None);
    }
    const INITIAL_TAIL_BYTES: u64 = 256 * 1024;
    for tail_cap in [INITIAL_TAIL_BYTES, AGY_MAX_TRANSCRIPT_READ_BYTES] {
        let start = len.saturating_sub(tail_cap);
        if file.seek(SeekFrom::Start(start)).is_err() {
            return (None, None);
        }
        let to_read = len.saturating_sub(start).min(tail_cap);
        let mut buf = Vec::with_capacity(to_read as usize);
        if (&file).take(to_read).read_to_end(&mut buf).is_err() {
            return (None, None);
        }
        let slice = if start > 0 {
            let line_start = buf
                .iter()
                .position(|&b| b == b'\n')
                .map_or(buf.len(), |i| i + 1);
            &buf[line_start..]
        } else {
            &buf[..]
        };
        let (state, model, saw_boundary) = antigravity_tail_state_from_slice(slice, start > 0);
        if saw_boundary || start == 0 {
            return (state, model);
        }
    }
    (None, None)
}

/// What an Antigravity subagent or swarm worker said and did, read from its
/// live `transcript.jsonl` under `<profile>/antigravity-acp/brain/<id>/`.
pub fn antigravity_subagent(settings: &Value, conversation_id: &str) -> Option<Vec<Value>> {
    let rel = antigravity_transcript_rel_path(conversation_id)?;
    let (mut file, len) = open_antigravity_brain_file(settings, &rel)?;
    if len <= AGY_MAX_TRANSCRIPT_READ_BYTES {
        let mut buf = Vec::with_capacity(len as usize);
        file.take(AGY_MAX_TRANSCRIPT_READ_BYTES)
            .read_to_end(&mut buf)
            .ok()?;
        let record = String::from_utf8_lossy(&buf);
        return Some(antigravity(&record));
    }
    let start = len.saturating_sub(AGY_MAX_TRANSCRIPT_READ_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::with_capacity((len - start) as usize);
    file.take(AGY_MAX_TRANSCRIPT_READ_BYTES)
        .read_to_end(&mut buf)
        .ok()?;
    let line_start = buf
        .iter()
        .position(|&b| b == b'\n')
        .map_or(buf.len(), |i| i + 1);
    let record = String::from_utf8_lossy(&buf[line_start..]);
    Some(antigravity_with_truncation(&record, true))
}

/// The pictures of the message Claude Code recorded under `message`
/// (its uuid, the id the message was sent with), as `{mimeType, data}`:
/// for messages whose pictures this service did not keep itself.
pub fn claude_pictures(settings: &Value, session: &str, message: &str) -> Vec<Value> {
    let Some(record) =
        claude_record(settings, session).and_then(|path| fs::read_to_string(path).ok())
    else {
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
            mime.starts_with("image/")
                .then(|| json!({"mimeType":mime,"data":data}))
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

fn claude_tail_self_contained(tail: &str) -> bool {
    let mut defined: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut saw_first_item = false;
    let mut assistant_in_tail = false;
    for (_, line) in lines(tail) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["isSidechain"] == true
            || entry["isMeta"] == true
            || entry["isCompactSummary"] == true
        {
            continue;
        }
        let content = &entry["message"]["content"];
        match entry["type"].as_str() {
            Some("user") => {
                if interrupted_during_a_call(content) && !assistant_in_tail {
                    return false;
                }
                if content.as_str().and_then(typed).is_some() {
                    saw_first_item = true;
                }
                for block in content.as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("tool_result") => {
                            let id = block["tool_use_id"].as_str().unwrap_or_default();
                            if !defined.remove(id) {
                                return false;
                            }
                            saw_first_item = true;
                        }
                        Some("text") if block["text"].as_str().and_then(typed).is_some() => {
                            saw_first_item = true;
                        }
                        Some("image") => {
                            saw_first_item = true;
                        }
                        _ => {}
                    }
                }
            }
            Some("assistant") if entry["message"]["model"] != "<synthetic>" => {
                assistant_in_tail = true;
                for block in content.as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("text") => {
                            if !block["text"].as_str().unwrap_or_default().trim().is_empty() {
                                if !saw_first_item {
                                    return false;
                                }
                                saw_first_item = true;
                            }
                        }
                        Some("thinking") => {
                            if !block["thinking"]
                                .as_str()
                                .unwrap_or_default()
                                .trim()
                                .is_empty()
                            {
                                if !saw_first_item {
                                    return false;
                                }
                                saw_first_item = true;
                            }
                        }
                        Some("tool_use") => {
                            if let (Some(id), Some(_)) =
                                (block["id"].as_str(), block["name"].as_str())
                            {
                                defined.insert(id.to_owned());
                                saw_first_item = true;
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some("system") if entry["subtype"] == "compact_boundary" => {
                saw_first_item = true;
            }
            _ => {}
        }
    }
    true
}

pub fn since(family: &str, path: &Path, from: usize) -> std::io::Result<(Vec<Value>, usize)> {
    if from > 0 {
        let mut file = fs::File::open(path)?;
        let len = file.metadata()?.len() as usize;
        if from >= len {
            return Ok((Vec::new(), len));
        }
        file.seek(SeekFrom::Start((from - 1) as u64))?;
        let mut prev = [0u8; 1];
        file.read_exact(&mut prev)?;
        let mut tail = String::new();
        let tail_ok = file.read_to_string(&mut tail).is_ok();
        if tail_ok && (prev[0] == b'\n' || tail.starts_with('\n')) {
            let last = tail.rfind('\n').map_or(0, |at| at + 1);
            if !tail[last..].is_empty() && serde_json::from_str::<Value>(&tail[last..]).is_err() {
                tail.truncate(last);
            }
            if tail.is_empty() {
                return Ok((Vec::new(), from));
            }
            if family == "codex" {
                let prev_kind = codex_prev_kind(&mut file, from)?;
                let items = codex_items_from(&tail, prev_kind);
                return Ok((items, from + tail.len()));
            }
            if claude_tail_self_contained(&tail) {
                let items = claude_items(&tail, false, 0);
                return Ok((items, from + tail.len()));
            }
        }
    }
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
pub fn last_choice(
    family: &str,
    settings: &Value,
    session: &str,
) -> (Option<String>, Option<String>) {
    record(family, settings, session)
        .and_then(|path| fs::read_to_string(path).ok())
        .map(|text| last_choice_in(family, &text))
        .unwrap_or_default()
}

fn last_choice_in(family: &str, record: &str) -> (Option<String>, Option<String>) {
    let (mut model, mut effort) = (None, None);
    let text = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    for (_, line) in lines(record) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let (said_model, said_effort) = match (family, entry["type"].as_str()) {
            // A reply Claude Code made up itself (an API error) names no model.
            ("claude", Some("assistant")) if entry["message"]["model"] != "<synthetic>" => {
                (&entry["message"]["model"], &entry["effort"])
            }
            ("codex", Some("turn_context")) => {
                (&entry["payload"]["model"], &entry["payload"]["effort"])
            }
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
        Some((_, rest)) => rest
            .split_once('@')
            .map_or(rest, |(_, after)| after)
            .to_owned(),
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
    let mut index: HashMap<String, usize> = HashMap::new();
    for session in sessions {
        let Some(cwd) = session["cwd"].as_str().map(str::to_owned) else {
            continue;
        };
        if let Some(&pos) = index.get(&cwd) {
            folders[pos].1.push(session);
        } else {
            let pos = folders.len();
            index.insert(cwd.clone(), pos);
            folders.push((cwd, vec![session]));
        }
    }
    let existing: Vec<(String, Vec<Value>)> = folders
        .into_iter()
        .filter(|(path, _)| Path::new(path).is_dir())
        .collect();
    let git_probe = |path: &str| -> (bool, Option<String>) {
        let is_git = std::process::Command::new("git")
            .args(["-C", path, "rev-parse", "--is-inside-work-tree"])
            .stdin(std::process::Stdio::null())
            .output()
            .is_ok_and(|out| out.status.success());
        if !is_git {
            return (false, None);
        }
        let origin = std::process::Command::new("git")
            .args(["-C", path, "config", "--get", "remote.origin.url"])
            .stdin(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned());
        (true, origin)
    };
    let git_results: Vec<(bool, Option<String>)> = if existing.len() <= 1 {
        existing.iter().map(|(path, _)| git_probe(path)).collect()
    } else {
        type GitProbeSlot = std::sync::Mutex<Option<(bool, Option<String>)>>;
        let paths: Vec<&str> = existing.iter().map(|(path, _)| path.as_str()).collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let results: Vec<GitProbeSlot> = (0..paths.len())
            .map(|_| std::sync::Mutex::new(None))
            .collect();
        let workers = paths.len().min(6);
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if i >= paths.len() {
                            break;
                        }
                        let probed = git_probe(paths[i]);
                        *results[i].lock().unwrap_or_else(|p| p.into_inner()) = Some(probed);
                    }
                });
            }
        });
        results
            .into_iter()
            .map(|slot| slot.into_inner().unwrap_or(None).unwrap_or((false, None)))
            .collect()
    };
    let mut projects: Vec<Value> = existing
        .into_iter()
        .zip(git_results)
        .map(|((path, mut of), (git, origin))| {
            of.sort_by(|a, b| b["lastActivityAt"].as_str().cmp(&a["lastActivityAt"].as_str()));
            let mut seen_sources: std::collections::HashSet<&str> =
                std::collections::HashSet::new();
            let mut sources: Vec<String> = Vec::new();
            for session in &of {
                if let Some(provider) = session["providerId"].as_str()
                    && seen_sources.insert(provider)
                {
                    sources.push(provider.to_owned());
                }
            }
            let (remote, repository) = origin.as_deref().and_then(remote_key).unzip();
            let title = path.trim_end_matches('/').rsplit('/').next().unwrap_or(&path).to_owned();
            json!({"path":path,"title":title,"git":git,"remoteKey":remote,"repository":repository,
                "threads":of.len(),"lastActivityAt":of[0]["lastActivityAt"],"sources":sources,"sessions":of})
        })
        .collect();
    projects.sort_by(|a, b| {
        b["lastActivityAt"]
            .as_str()
            .cmp(&a["lastActivityAt"].as_str())
    });
    projects
}

#[cfg(test)]
mod tests;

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
    records.sort_by_key(|entry| std::cmp::Reverse(entry.0));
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
