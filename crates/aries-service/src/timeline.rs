//! One agent's conversation, as rows.
//!
//! An agent's stream is a sequence of items, each with the next `seq`:
//! a piece of the reply being written, a tool call starting, the same
//! call finishing. A row is what those add up to: the reply so far, the
//! call as it stands. It covers the range of the stream it was made
//! from (`start..=end`), which is what a client's cursor is compared
//! with, and it is built here exactly as a client builds it from the
//! live stream, so a page fetched afterwards shows what was watched.
//!
//! Kept as a log beside the service's state, one file an agent: a row
//! is appended when it changes and the last line for a `start` is the
//! row. A reply is not written while it streams (one line a word would
//! be the whole reply again each time), only once something follows it
//! or its turn ends.

use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
};

pub struct Row {
    pub start: u64,
    pub end: u64,
    pub item: Value,
}

/// The two interruption classes that can be inferred from provider timeline
/// events. Policy denials are eligible for the execution contract's bounded
/// read-only continuation. Ordinary tool failures remain terminal until a
/// human or the owning agent decides what to do next.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InterruptionKind {
    PolicyDenied,
    ToolFailed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnInterruption {
    pub message: String,
    pub kind: InterruptionKind,
}

pub struct UnsavedLog {
    pub path: PathBuf,
    pub bytes: Vec<u8>,
    pub rows: Vec<(u64, u64)>,
}

pub struct Timeline {
    rows: Vec<Row>,
    /// Index of the most recent `tool_call` row per non-empty `callId` for O(1) updates.
    call_index: HashMap<String, usize>,
    seq: u64,
    path: PathBuf,
    /// The `start` of each row changed since the log was last written.
    unsaved: BTreeSet<u64>,
}

/// A call's output longer than this (in bytes) is cut in a brief page.
const OUTPUT: usize = 2048;
/// What is left of it at either end, in characters.
const OUTPUT_ENDS: usize = 400;

fn normalize_legacy_diff_detail(item: &mut Value) {
    if item["type"] != "tool_call" {
        return;
    }
    let Some(detail) = item.get("detail").and_then(Value::as_object) else {
        return;
    };
    let kind = detail.get("type").and_then(Value::as_str);
    let has_counts = detail.get("addedLines").and_then(Value::as_u64).is_some()
        && detail.get("removedLines").and_then(Value::as_u64).is_some();
    let needs_norm = match kind {
        Some("edit") => {
            if let Some(diff) = detail.get("unifiedDiff").and_then(Value::as_str) {
                !has_counts
                    || detail.contains_key("oldString")
                    || detail.contains_key("newString")
                    || crate::provider::diff::needs_clip(diff)
            } else {
                detail.get("oldString").and_then(Value::as_str).is_some()
                    || detail.get("newString").and_then(Value::as_str).is_some()
            }
        }
        Some("write") => {
            if let Some(diff) = detail.get("unifiedDiff").and_then(Value::as_str) {
                !has_counts || crate::provider::diff::needs_clip(diff)
            } else if let Some(content) = detail.get("content").and_then(Value::as_str) {
                !has_counts || crate::provider::diff::needs_clip(content)
            } else {
                false
            }
        }
        _ => false,
    };
    if needs_norm {
        let detail = item["detail"].take();
        item["detail"] = crate::provider::diff::normalize_tool_detail(detail);
    }
}

pub(crate) fn normalize_item(item: &mut Value) {
    crate::orchestration::brief::normalize_timeline_item(item);
    normalize_legacy_diff_detail(item);
}

fn normalize_item_on_read(item: &mut Value) {
    normalize_item(item);
}

/// `item` as a brief page has it: the long output of a call by its two ends,
/// `detail.outputCut` the bytes there were. The whole call is asked for when
/// it is opened ([`Timeline::call`]), so one with no id is left as it is.
fn brief(item: &Value) -> Value {
    let mut item = crate::orchestration::brief::enrich_item(item);
    normalize_legacy_diff_detail(&mut item);
    if item["type"] != "tool_call" || item["callId"].as_str().is_none_or(str::is_empty) {
        return item;
    }
    let said;
    let output = match &item["detail"]["output"] {
        Value::Null => return item,
        Value::String(text) => text.as_str(),
        other => {
            said = other.to_string();
            said.as_str()
        }
    };
    if output.len() <= OUTPUT {
        return item;
    }
    let place = |at: Option<(usize, char)>, none| at.map_or(none, |(at, _)| at);
    let head = place(output.char_indices().nth(OUTPUT_ENDS), output.len());
    let tail = place(output.char_indices().nth_back(OUTPUT_ENDS - 1), 0).max(head);
    let cut = format!("{}\n…\n{}", &output[..head], &output[tail..]);
    let bytes = output.len();
    item["detail"]["output"] = json!(cut);
    item["detail"]["outputCut"] = json!(bytes);
    item
}

fn text_row(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("assistant_message" | "reasoning")
    )
}

/// Deletes the log of `agent` under `home`, and those of the agents it started.
pub fn remove(home: &Path, agent: &str) -> io::Result<()> {
    if !crate::pictures::named(agent) {
        return Ok(());
    }
    let dir = home.join("timelines");
    let there = |done: io::Result<()>| match done {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        done => done,
    };
    there(fs::remove_file(dir.join(format!("{agent}.jsonl"))))?;
    there(fs::remove_dir_all(dir.join(format!("{agent}.subs"))))
}

impl Timeline {
    pub fn read_items(path: &Path) -> io::Result<Vec<Value>> {
        let mut rows: Vec<(u64, Value)> = Vec::new();
        let mut by_start: HashMap<u64, usize> = HashMap::new();
        let mut sorted = true;
        let mut last_start = 0u64;
        match fs::File::open(path) {
            Ok(file) => {
                let mut reader = BufReader::new(file);
                let mut line = String::new();
                loop {
                    line.clear();
                    if reader.read_line(&mut line)? == 0 {
                        break;
                    }
                    let Ok(mut row) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    let (Some(start), Some(_end)) = (row["s"].as_u64(), row["e"].as_u64()) else {
                        continue;
                    };
                    let item = row["i"].take();
                    if let Some(&idx) = by_start.get(&start) {
                        rows[idx].1 = item;
                    } else {
                        if !rows.is_empty() && start < last_start {
                            sorted = false;
                        }
                        last_start = start;
                        by_start.insert(start, rows.len());
                        rows.push((start, item));
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        drop(by_start);
        if !sorted {
            rows.sort_by_key(|(start, _)| *start);
        }
        Ok(rows
            .into_iter()
            .map(|(_, mut item)| {
                normalize_item_on_read(&mut item);
                item
            })
            .collect())
    }

    pub fn load(path: PathBuf) -> io::Result<Self> {
        let mut rows: Vec<Row> = Vec::new();
        let mut by_start: HashMap<u64, usize> = HashMap::new();
        let mut sorted = true;
        let mut last_start = 0u64;
        let mut lines = 0usize;
        let mut seq_floor = 0u64;
        match fs::File::open(&path) {
            Ok(file) => {
                let mut reader = BufReader::new(file);
                let mut line = String::new();
                loop {
                    line.clear();
                    if reader.read_line(&mut line)? == 0 {
                        break;
                    }
                    let Ok(mut row) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if let Some(floor) = row["seqFloor"].as_u64() {
                        seq_floor = seq_floor.max(floor);
                        continue;
                    }
                    let (Some(start), Some(end)) = (row["s"].as_u64(), row["e"].as_u64()) else {
                        continue;
                    };
                    lines += 1;
                    let item = row["i"].take();
                    if let Some(&idx) = by_start.get(&start) {
                        rows[idx] = Row { start, end, item };
                    } else {
                        if !rows.is_empty() && start < last_start {
                            sorted = false;
                        }
                        last_start = start;
                        by_start.insert(start, rows.len());
                        rows.push(Row { start, end, item });
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        drop(by_start);
        if !sorted {
            rows.sort_by_key(|row| row.start);
        }
        let mut call_index = HashMap::new();
        for (idx, row) in rows.iter().enumerate() {
            if row.item["type"] == "tool_call"
                && let Some(call) = row.item["callId"].as_str().filter(|c| !c.is_empty())
            {
                call_index.insert(call.to_owned(), idx);
            }
        }
        let max_end = rows.iter().map(|row| row.end).max().unwrap_or(0);
        let mut timeline = Self {
            seq: max_end.max(seq_floor),
            unsaved: BTreeSet::new(),
            call_index,
            rows,
            path,
        };
        if lines > 64 && lines > timeline.rows.len() * 2 {
            timeline.rewrite_slice(&timeline.rows)?;
        }
        for row in &mut timeline.rows {
            normalize_item_on_read(&mut row.item);
        }
        Ok(timeline)
    }

    pub fn seq(&self) -> u64 {
        self.seq
    }

    pub fn rows_len(&self) -> usize {
        self.rows.len()
    }

    pub fn rows(&self) -> &[Row] {
        &self.rows
    }

    pub fn has_subagent_rows(&self) -> bool {
        self.rows.iter().any(row_has_subagent_signal)
    }

    pub fn current_turn_key(&self, epoch: &str) -> Option<String> {
        if self.rows.is_empty() {
            return None;
        }
        Some(
            self.rows
                .iter()
                .rev()
                .find(|row| is_human_user_message(&row.item))
                .map_or_else(
                    || "head".to_owned(),
                    |row| turn_key_for_human_row(row, epoch),
                ),
        )
    }

    pub fn leading_turn_key(&self, epoch: &str, first_row_start: u64) -> Option<String> {
        let idx = self
            .rows
            .binary_search_by_key(&first_row_start, |row| row.start)
            .ok()?;
        if is_human_user_message(&self.rows[idx].item) {
            return None;
        }
        Some(
            self.rows[..idx]
                .iter()
                .rev()
                .find(|row| is_human_user_message(&row.item))
                .map_or_else(
                    || "head".to_owned(),
                    |row| turn_key_for_human_row(row, epoch),
                ),
        )
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn has_unsaved(&self) -> bool {
        !self.unsaved.is_empty()
    }

    fn line(row: &Row) -> String {
        format!("{}\n", json!({"s":row.start,"e":row.end,"i":row.item}))
    }

    fn rewrite_slice(&self, rows: &[Row]) -> io::Result<()> {
        let dir = self
            .path
            .parent()
            .ok_or_else(|| io::Error::other("No timeline directory"))?;
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        let max_end = rows.iter().map(|row| row.end).max().unwrap_or(0);
        for row in rows {
            file.write_all(Self::line(row).as_bytes())?;
        }
        if self.seq > max_end {
            file.write_all(format!("{}\n", json!({"seqFloor": self.seq})).as_bytes())?;
        }
        file.as_file().sync_all()?;
        file.persist(&self.path)?;
        Ok(())
    }

    pub fn snapshot_unsaved_log(&self) -> Option<UnsavedLog> {
        if self.unsaved.is_empty() {
            return None;
        }
        let mut bytes = Vec::new();
        let mut rows = Vec::with_capacity(self.unsaved.len());
        for &start in &self.unsaved {
            if let Ok(idx) = self.rows.binary_search_by_key(&start, |row| row.start) {
                let row = &self.rows[idx];
                bytes.extend_from_slice(Self::line(row).as_bytes());
                rows.push((row.start, row.end));
            }
        }
        (!bytes.is_empty()).then_some(UnsavedLog {
            path: self.path.clone(),
            bytes,
            rows,
        })
    }

    pub fn ack_saved(&mut self, rows: &[(u64, u64)]) {
        for &(start, end) in rows {
            let clear = match self.rows.binary_search_by_key(&start, |row| row.start) {
                Ok(idx) => self.rows[idx].end <= end,
                Err(_) => true,
            };
            if clear {
                self.unsaved.remove(&start);
            }
        }
    }

    pub fn append_log(path: &Path, bytes: &[u8], sync: bool) -> io::Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?;
        file.write_all(bytes)?;
        if sync {
            file.sync_data()?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn save(&mut self) -> io::Result<()> {
        let Some(batch) = self.snapshot_unsaved_log() else {
            return Ok(());
        };
        Self::append_log(&batch.path, &batch.bytes, false)?;
        self.ack_saved(&batch.rows);
        Ok(())
    }

    /// Adds one item of the stream and returns its `seq`. Text joins the
    /// row being written, a tool call replaces its earlier state (found
    /// by `callId`), a todo list replaces this turn's earlier one, and
    /// anything else is a row of its own.
    pub fn push(&mut self, item: &Value) -> u64 {
        self.seq += 1;
        let seq = self.seq;
        let kind = item["type"].as_str();
        if text_row(item)
            && let Some(last) = self.rows.last_mut()
            && last.item["type"].as_str() == kind
        {
            let delta = item["text"].as_str().unwrap_or_default();
            if let Some(Value::String(existing)) = last.item.get_mut("text") {
                existing.push_str(delta);
            } else {
                last.item["text"] = json!(delta);
            }
            if !item["at"].is_null() {
                last.item["at"] = item["at"].clone();
            }
            last.end = seq;
            self.unsaved.insert(last.start);
            return seq;
        }
        if kind == Some("tool_call")
            && let Some(call) = item["callId"].as_str().filter(|call| !call.is_empty())
            && let Some(&idx) = self.call_index.get(call)
            && let Some(row) = self.rows.get_mut(idx)
            && row.item["type"] == "tool_call"
            && row.item["callId"] == call
        {
            let mut normalized = item.clone();
            normalize_item_on_read(&mut normalized);
            row.item = normalized;
            row.end = seq;
            self.unsaved.insert(row.start);
            return seq;
        }
        if kind == Some("todo")
            && let Some(row) = self
                .rows
                .iter_mut()
                .rev()
                .take_while(|row| row.item["type"] != "user_message")
                .find(|row| row.item["type"] == "todo")
        {
            row.item = item.clone();
            row.end = seq;
            self.unsaved.insert(row.start);
            return seq;
        }
        if kind == Some("compaction")
            && let Some(id) = item["compactionId"].as_str()
            && let Some(row) = self
                .rows
                .iter_mut()
                .rev()
                .find(|row| row.item["type"] == "compaction" && row.item["compactionId"] == id)
        {
            row.item = item.clone();
            row.end = seq;
            self.unsaved.insert(row.start);
            return seq;
        }
        if kind == Some("retry")
            && let Some(last) = self.rows.last_mut()
            && last.item["type"] == "retry"
        {
            last.item = item.clone();
            last.end = seq;
            self.unsaved.insert(last.start);
            return seq;
        }
        let idx = self.rows.len();
        if kind == Some("tool_call")
            && let Some(call) = item["callId"].as_str().filter(|call| !call.is_empty())
        {
            self.call_index.insert(call.to_owned(), idx);
        }
        let mut stored = item.clone();
        normalize_item_on_read(&mut stored);
        self.rows.push(Row {
            start: seq,
            end: seq,
            item: stored,
        });
        self.unsaved.insert(seq);
        seq
    }

    /// Its rows' items, in order.
    pub fn items(&self) -> impl Iterator<Item = &Value> {
        self.rows.iter().map(|row| &row.item)
    }

    /// How many of the person's messages there are from the one sent
    /// as `message_id` on, that one counted: none if it is not here.
    pub fn turns_from(&self, message_id: &str) -> u64 {
        let Some(at) = self.rows.iter().position(|row| {
            row.item["type"] == "user_message" && row.item["messageId"] == message_id
        }) else {
            return 0;
        };
        self.rows[at..]
            .iter()
            .filter(|row| row.item["type"] == "user_message")
            .count() as u64
    }

    /// Drops the message sent as `message_id` and everything after it.
    /// Places in the stream are not given again: what follows starts
    /// after the last one there was.
    pub fn cut(&mut self, message_id: &str) -> io::Result<bool> {
        let Some(at) = self.rows.iter().position(|row| {
            row.item["type"] == "user_message" && row.item["messageId"] == message_id
        }) else {
            return Ok(false);
        };
        self.rewrite_slice(&self.rows[..at])?;
        self.rows.truncate(at);
        self.call_index.retain(|_, idx| *idx < at);
        self.unsaved.clear();
        Ok(true)
    }

    /// Whether nothing has been said in it, as far as it knows.
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    /// Where the message a client sent as `message_id` is, if it was
    /// taken: the same send again gets the same answer.
    pub fn sent(&self, message_id: &str) -> Option<u64> {
        self.rows
            .iter()
            .rev()
            .find(|row| row.item["type"] == "user_message" && row.item["messageId"] == message_id)
            .map(|row| row.start)
    }

    #[cfg(test)]
    pub fn last_reply(&self) -> Option<&str> {
        self.rows
            .iter()
            .rev()
            .find(|row| row.item["type"] == "assistant_message")
            .and_then(|row| row.item["text"].as_str())
    }

    fn turn_slice(&self, message_id: Option<&str>) -> &[Row] {
        if let Some(target_id) = message_id.map(str::trim).filter(|s| !s.is_empty())
            && let Some(start_idx) = self.rows.iter().rposition(|row| {
                row.item["type"] == "user_message"
                    && row.item["messageId"].as_str() == Some(target_id)
            })
        {
            let body_start = start_idx + 1;
            let body_end = self.rows[body_start..]
                .iter()
                .position(|row| row.item["type"] == "user_message")
                .map_or(self.rows.len(), |offset| body_start + offset);
            return &self.rows[body_start..body_end];
        }
        let start = self
            .rows
            .iter()
            .rposition(|row| row.item["type"] == "user_message")
            .map_or(0, |idx| idx + 1);
        &self.rows[start..]
    }

    pub fn latest_turn_items(&self) -> impl Iterator<Item = &Value> {
        self.turn_slice(None).iter().map(|row| &row.item)
    }

    pub fn turn_reply_for(&self, message_id: &str) -> Option<String> {
        let parts: Vec<&str> = self
            .turn_slice(Some(message_id))
            .iter()
            .filter(|row| row.item["type"] == "assistant_message")
            .filter_map(|row| row.item["text"].as_str().map(str::trim))
            .filter(|text| !text.is_empty())
            .collect();
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    }

    pub fn last_turn_reply(&self) -> Option<String> {
        let parts: Vec<&str> = self
            .turn_slice(None)
            .iter()
            .filter(|row| row.item["type"] == "assistant_message")
            .filter_map(|row| row.item["text"].as_str().map(str::trim))
            .filter(|text| !text.is_empty())
            .collect();
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    }

    pub fn turn_tool_summary(&self, message_id: Option<&str>) -> Value {
        let slice = self.turn_slice(message_id);
        let mut total_calls: usize = 0;
        let mut failed_calls: usize = 0;
        let mut edited_files: Vec<String> = Vec::new();
        let mut commands: Vec<Value> = Vec::new();
        let mut last_error: Option<String> = None;

        for row in slice {
            match row.item["type"].as_str() {
                Some("tool_call") => {
                    total_calls += 1;
                    let status = row.item["status"].as_str().unwrap_or("completed");
                    let err_field = row.item["error"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if status == "failed" || err_field.is_some() {
                        failed_calls += 1;
                        if let Some(msg) = err_field.or_else(|| {
                            row.item
                                .pointer("/detail/output")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                        }) {
                            last_error = Some(clip_chars(msg.lines().next().unwrap_or(msg), 180));
                        }
                    }
                    let detail = &row.item["detail"];
                    match detail["type"].as_str() {
                        Some("edit" | "write") => {
                            if let Some(fp) = detail["filePath"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                && !edited_files.iter().any(|existing| existing == fp)
                                && edited_files.len() < 12
                            {
                                edited_files.push(fp.to_owned());
                            }
                        }
                        Some("shell") => {
                            if let Some(cmd) = detail["command"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                let mut entry = json!({
                                    "command": clip_chars(cmd, 120),
                                    "status": status,
                                });
                                if let Some(code) = detail["exitCode"].as_i64() {
                                    entry["exitCode"] = json!(code);
                                }
                                if commands.len() >= 6 {
                                    commands.remove(0);
                                }
                                commands.push(entry);
                            }
                        }
                        _ => {}
                    }
                }
                Some("policy_denied") => {
                    failed_calls += 1;
                    if let Some(msg) = row.item["message"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        last_error = Some(clip_chars(msg, 180));
                    }
                }
                Some("error") => {
                    if let Some(msg) = row.item["message"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        last_error = Some(clip_chars(msg, 180));
                    }
                }
                _ => {}
            }
        }

        let mut out = json!({
            "totalCalls": total_calls,
            "failedCalls": failed_calls,
        });
        if !edited_files.is_empty() {
            out["editedFiles"] = json!(edited_files);
        }
        if !commands.is_empty() {
            out["commands"] = json!(commands);
        }
        if let Some(err) = last_error {
            out["lastError"] = json!(err);
        }
        out
    }

    pub fn current_turn_activity(&self) -> Value {
        let slice = self.turn_slice(None);
        let mut tool_call_count: usize = 0;
        let mut has_assistant_text = false;
        let mut running_tool: Option<Value> = None;
        let mut last_tool: Option<Value> = None;

        for row in slice {
            match row.item["type"].as_str() {
                Some("assistant_message")
                    if row.item["text"]
                        .as_str()
                        .is_some_and(|t| !t.trim().is_empty()) =>
                {
                    has_assistant_text = true;
                }
                Some("tool_call") => {
                    tool_call_count += 1;
                    let name = row.item["name"].as_str().unwrap_or("tool");
                    let status = row.item["status"].as_str().unwrap_or("completed");
                    let target = tool_target_preview(&row.item["detail"]);
                    let mut entry = json!({
                        "name": name,
                        "status": status,
                    });
                    if let Some(t) = target {
                        entry["target"] = json!(t);
                    }
                    if status == "running" {
                        running_tool = Some(entry.clone());
                    }
                    last_tool = Some(entry);
                }
                _ => {}
            }
        }

        let mut out = json!({
            "toolCallCount": tool_call_count,
            "hasAssistantText": has_assistant_text,
        });
        if let Some(rt) = running_tool {
            out["runningTool"] = rt;
        }
        if let Some(lt) = last_tool {
            out["lastTool"] = lt;
        }
        out
    }

    /// Detects when a turn ended abruptly on a policy/permission denial (or with
    /// zero assistant output after a failed tool call) without any follow-up
    /// assistant reply, so orchestration can report `interrupted` instead of
    /// falsely marking the worker `completed`.
    pub fn last_turn_interruption_detail(&self) -> Option<TurnInterruption> {
        let start = self
            .rows
            .iter()
            .rposition(|row| row.item["type"] == "user_message")
            .map_or(0, |idx| idx + 1);
        let slice = &self.rows[start..];
        // Provider adapters report policy denials as a typed timeline item.
        // This is the primary path. The string classifier below remains only
        // for records written by older service versions.
        let mut last_assistant_idx: Option<usize> = None;
        let mut last_policy_denied: Option<(usize, &Value)> = None;
        let mut last_failed_tool: Option<(usize, String, bool)> = None;
        for (idx, row) in slice.iter().enumerate() {
            match row.item["type"].as_str() {
                Some("assistant_message")
                    if row.item["text"]
                        .as_str()
                        .is_some_and(|t| !t.trim().is_empty()) =>
                {
                    last_assistant_idx = Some(idx);
                }
                Some("policy_denied") => {
                    last_policy_denied = Some((idx, &row.item));
                }
                Some("tool_call") => {
                    let is_failed = row.item["status"] == "failed";
                    let err_field = row.item["error"].as_str().filter(|s| !s.trim().is_empty());
                    if is_failed || err_field.is_some() {
                        let err_str = err_field.or_else(|| {
                            row.item
                                .pointer("/detail/output")
                                .and_then(Value::as_str)
                                .filter(|s| !s.trim().is_empty())
                        });
                        let msg = err_str.unwrap_or("Tool call failed").trim().to_owned();
                        let low = msg.to_ascii_lowercase();
                        let is_policy_denial = low.contains("permission check failed")
                            || low.contains("user denied permission")
                            || low.contains("denied by")
                            || low.contains("not permitted");
                        last_failed_tool = Some((idx, msg, is_policy_denial));
                    }
                }
                _ => {}
            }
        }
        if let Some((policy_idx, item)) = last_policy_denied
            && !last_assistant_idx.is_some_and(|assistant_idx| assistant_idx > policy_idx)
        {
            let message = item["message"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .unwrap_or("The execution policy denied a tool request");
            return Some(TurnInterruption {
                message: message.chars().take(180).collect(),
                kind: InterruptionKind::PolicyDenied,
            });
        }
        let (fail_idx, msg, is_policy_denial) = last_failed_tool?;
        let recovered = last_assistant_idx.is_some_and(|a_idx| a_idx > fail_idx);
        if recovered {
            return None;
        }
        if is_policy_denial || last_assistant_idx.is_none() {
            let first_line = msg.lines().next().unwrap_or(&msg).trim();
            let capped: String = first_line.chars().take(180).collect();
            return Some(TurnInterruption {
                message: if capped.is_empty() {
                    "Interrupted before completing response".to_owned()
                } else {
                    capped
                },
                kind: if is_policy_denial {
                    InterruptionKind::PolicyDenied
                } else {
                    InterruptionKind::ToolFailed
                },
            });
        }
        None
    }

    /// Calls still shown as running, which nothing is running any more
    /// (their turn was stopped, or their agent's process ended): each as
    /// `status`, for the stream.
    pub fn unfinished(&self, status: &str) -> Vec<Value> {
        self.rows
            .iter()
            .filter(|row| {
                (row.item["type"] == "tool_call" && row.item["status"] == "running")
                    || (row.item["type"] == "compaction"
                        && row.item["compactionId"].is_string()
                        && row.item["status"] == "loading")
            })
            .map(|row| {
                let mut item = row.item.clone();
                item["status"] = json!(status);
                if item["type"] == "tool_call" {
                    let name = item["name"].as_str().unwrap_or_default().to_owned();
                    crate::orchestration::brief::re_enrich_tool_detail_with_raw(
                        &name,
                        status,
                        &mut item["detail"],
                        &Value::Null,
                    );
                }
                item
            })
            .collect()
    }

    /// The call `id` as it stands, whole.
    pub fn call(&self, id: &str) -> Option<&Value> {
        self.call_index
            .get(id)
            .and_then(|&idx| self.rows.get(idx))
            .map(|row| &row.item)
    }

    /// The last message and the last task list, each only when it is before
    /// `rows` and none is in them: what a client shows of a conversation
    /// whatever part of it is loaded.
    fn earlier(&self, rows: &[&Row]) -> Value {
        let mut out = json!({});
        let Some(first) = rows.first() else {
            return out;
        };
        let before = &self.rows[..self.rows.partition_point(|row| row.start < first.start)];
        for (name, kind) in [("user", "user_message"), ("todo", "todo")] {
            if rows.iter().all(|row| row.item["type"] != kind)
                && let Some(row) = before.iter().rev().find(|row| row.item["type"] == kind)
            {
                out[name] = crate::orchestration::brief::enrich_item(&row.item);
            }
        }
        out
    }

    /// A page of rows: the latest, those after a cursor, or those before
    /// one. `brief`: long outputs are cut, and the latest page says what is
    /// [`Timeline::earlier`]. `epoch` names this conversation's stream; a cursor from
    /// another gets the latest page, marked `reset`.
    pub fn page(&self, epoch: &str, request: &Value) -> Value {
        let limit = request["limit"].as_u64().unwrap_or(40).clamp(1, 200) as usize;
        let cursor = &request["cursor"];
        let at = cursor["seq"].as_u64().filter(|_| cursor["epoch"] == epoch);
        let (rows, older, newer, reset): (Vec<&Row>, bool, bool, bool) =
            match (request["direction"].as_str(), at) {
                // Everything that changed since: order by `row.end` ascending
                // before slicing to `limit` so an earlier row updated in place
                // (high `end`, low `start`) never pushes `endCursor` past
                // unvisited rows with smaller `end`. Then sort the page back
                // into display (`start`) order.
                (Some("after"), Some(at)) => {
                    let mut since: Vec<&Row> =
                        self.rows.iter().filter(|row| row.end > at).collect();
                    since.sort_unstable_by_key(|row| (row.end, row.start));
                    let newer = since.len() > limit;
                    since.truncate(limit);
                    since.sort_unstable_by_key(|row| row.start);
                    let older = since
                        .first()
                        .is_some_and(|first| first.start > self.rows[0].start);
                    (since, older, newer, false)
                }
                (Some("before"), Some(at)) => {
                    let until = self.rows.partition_point(|row| row.start < at);
                    let from = until.saturating_sub(limit);
                    (
                        self.rows[from..until].iter().collect(),
                        from > 0,
                        until < self.rows.len(),
                        false,
                    )
                }
                _ => {
                    let from = self.rows.len().saturating_sub(limit);
                    (self.rows[from..].iter().collect(), from > 0, false, true)
                }
            };
        // A page that reaches the end is the conversation as of now,
        // whichever row was written to last.
        let end = if newer {
            rows.iter().map(|row| row.end).max().unwrap_or(0)
        } else {
            self.seq
        };
        let short = request["brief"] == true;
        let entries: Vec<_> = rows
            .iter()
            .map(|row| {
                let item = if short {
                    brief(&row.item)
                } else {
                    let mut item = crate::orchestration::brief::enrich_item(&row.item);
                    normalize_legacy_diff_detail(&mut item);
                    item
                };
                json!({"item":item,"seqStart":row.start,"seqEnd":row.end})
            })
            .collect();
        let mut page = json!({"entries":entries,"epoch":epoch,"reset":reset,"hasOlder":older,"hasNewer":newer,
            "startCursor":{"epoch":epoch,"seq":rows.first().map_or(end, |row| row.start)},
            "endCursor":{"epoch":epoch,"seq":end}});
        if short && reset {
            page["earlier"] = self.earlier(&rows);
        }
        page
    }
}

fn clip_chars(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

fn tool_target_preview(detail: &Value) -> Option<String> {
    match detail["type"].as_str() {
        Some("shell") => detail["command"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| clip_chars(s, 100)),
        Some("read" | "edit" | "write") => detail["filePath"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| clip_chars(s, 120)),
        Some("search") => detail["query"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| clip_chars(s, 100)),
        Some("fetch") => detail["url"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| clip_chars(s, 120)),
        _ => None,
    }
}

pub fn is_human_user_message(item: &Value) -> bool {
    item["type"].as_str() == Some("user_message")
        && !matches!(
            item["source"].as_str(),
            Some("orchestration" | "peer" | "limit")
        )
}

pub fn turn_key_for_human_row(row: &Row, epoch: &str) -> String {
    if let Some(mid) = row.item["messageId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        format!("u:{mid}")
    } else {
        format!("s:{epoch}:{}", row.start)
    }
}

pub fn item_has_subagent_signal(item: &Value) -> bool {
    match item["type"].as_str() {
        Some("user_message") => item["source"].as_str() == Some("orchestration"),
        Some("tool_call") => {
            let detail = &item["detail"];
            detail["type"].as_str() == Some("sub_agent")
                || detail.get("orch").is_some_and(Value::is_object)
                || detail
                    .get("orchWorkers")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| !arr.is_empty())
                || detail
                    .get("orchActions")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| !arr.is_empty())
        }
        _ => false,
    }
}

pub fn row_has_subagent_signal(row: &Row) -> bool {
    item_has_subagent_signal(&row.item)
}

#[cfg(test)]
mod tests;
