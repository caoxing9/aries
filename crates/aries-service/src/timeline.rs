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

/// `item` as a brief page has it: the long output of a call by its two ends,
/// `detail.outputCut` the bytes there were. The whole call is asked for when
/// it is opened ([`Timeline::call`]), so one with no id is left as it is.
fn brief(item: &Value) -> Value {
    let mut item = crate::orchestration::brief::enrich_item(item);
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
        Ok(rows.into_iter().map(|(_, item)| item).collect())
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
        let timeline = Self {
            seq: max_end.max(seq_floor),
            unsaved: BTreeSet::new(),
            call_index,
            rows,
            path,
        };
        if lines > 64 && lines > timeline.rows.len() * 2 {
            timeline.rewrite_slice(&timeline.rows)?;
        }
        Ok(timeline)
    }

    pub fn seq(&self) -> u64 {
        self.seq
    }

    pub fn rows_len(&self) -> usize {
        self.rows.len()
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
            row.item = item.clone();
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
        self.rows.push(Row {
            start: seq,
            end: seq,
            item: item.clone(),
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
                out[name] = row.item.clone();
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
                    crate::orchestration::brief::enrich_item(&row.item)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn timeline(dir: &tempfile::TempDir) -> Timeline {
        Timeline::load(dir.path().join("a.jsonl")).unwrap()
    }

    fn starts(page: &Value) -> Vec<(u64, u64)> {
        page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry["seqStart"].as_u64().unwrap(),
                    entry["seqEnd"].as_u64().unwrap(),
                )
            })
            .collect()
    }

    #[test]
    fn compaction_keeps_its_place_across_reloads_and_interruption() {
        let dir = tempfile::tempdir().unwrap();
        let mut log = timeline(&dir);
        log.push(&json!({"type":"compaction","status":"loading","compactionId":"one"}));
        log.push(&json!({"type":"assistant_message","text":"continued"}));
        log.save().unwrap();
        let mut log = timeline(&dir);
        log.push(&json!({"type":"compaction","status":"completed","compactionId":"one"}));
        log.push(&json!({"type":"compaction","status":"loading","compactionId":"two"}));
        for item in log.unfinished("canceled") {
            log.push(&item);
        }
        log.save().unwrap();
        let log = timeline(&dir);
        let page = log.page("e", &json!({}));
        assert_eq!(starts(&page), [(1, 3), (2, 2), (4, 5)]);
        assert_eq!(page["entries"][0]["item"]["status"], "completed");
        assert_eq!(page["entries"][2]["item"]["status"], "canceled");
    }

    #[test]
    fn a_reply_is_one_row_and_a_call_keeps_its_place() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"user_message","text":"go","messageId":"m1"}));
        rows.push(&json!({"type":"assistant_message","text":"Loo"}));
        rows.push(&json!({"type":"assistant_message","text":"king"}));
        rows.push(&json!({"type":"tool_call","callId":"c1","status":"running"}));
        rows.push(&json!({"type":"assistant_message","text":"Done"}));
        rows.push(&json!({"type":"tool_call","callId":"c1","status":"completed"}));
        let page = rows.page("a", &json!({}));
        assert_eq!(starts(&page), [(1, 1), (2, 3), (4, 6), (5, 5)]);
        assert_eq!(page["entries"][1]["item"]["text"], "Looking");
        assert_eq!(page["entries"][2]["item"]["status"], "completed");
        assert_eq!(page["endCursor"]["seq"], 6);
        assert_eq!(rows.sent("m1"), Some(1));
        assert_eq!(rows.last_reply(), Some("Done"));
    }

    #[test]
    fn merged_text_rows_keep_their_latest_timestamp() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"assistant_message","text":"Hel","at":"2026-12-02T02:00:01Z"}));
        rows.push(&json!({"type":"assistant_message","text":"lo","at":"2026-12-02T02:00:25Z"}));
        let page = rows.page("a", &json!({}));
        assert_eq!(page["entries"][0]["item"]["text"], "Hello");
        assert_eq!(page["entries"][0]["item"]["at"], "2026-12-02T02:00:25Z");
    }

    #[test]
    fn what_was_saved_is_what_loads_and_a_later_line_is_the_row() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"tool_call","callId":"c1","status":"running"}));
        rows.save().unwrap();
        rows.push(&json!({"type":"tool_call","callId":"c1","status":"completed"}));
        rows.push(&json!({"type":"assistant_message","text":"written"}));
        rows.save().unwrap();
        rows.push(&json!({"type":"assistant_message","text":" and lost"}));
        let mut loaded = timeline(&dir);
        let page = loaded.page("a", &json!({}));
        assert_eq!(starts(&page), [(1, 2), (3, 3)]);
        assert_eq!(page["entries"][0]["item"]["status"], "completed");
        assert_eq!(page["entries"][1]["item"]["text"], "written");
        assert_eq!(
            loaded.push(&json!({"type":"user_message","text":"next"})),
            4
        );
    }

    #[test]
    fn pages_go_after_and_before_a_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        for index in 0..6 {
            rows.push(&json!({"type":"user_message","text":index.to_string()}));
        }
        let tail = rows.page("a", &json!({"limit":2}));
        assert_eq!(starts(&tail), [(5, 5), (6, 6)]);
        assert_eq!(
            (tail["hasOlder"].clone(), tail["reset"].clone()),
            (json!(true), json!(true))
        );
        let before = rows.page(
            "a",
            &json!({"limit":2,"direction":"before","cursor":tail["startCursor"]}),
        );
        assert_eq!(starts(&before), [(3, 3), (4, 4)]);
        assert_eq!(before["reset"], false);
        let after = rows.page(
            "a",
            &json!({"direction":"after","cursor":{"epoch":"a","seq":4}}),
        );
        assert_eq!(starts(&after), [(5, 5), (6, 6)]);
        let other = rows.page(
            "a",
            &json!({"direction":"after","cursor":{"epoch":"b","seq":4}}),
        );
        assert_eq!(other["reset"], true);
        let none = rows.page(
            "a",
            &json!({"direction":"after","cursor":{"epoch":"a","seq":6}}),
        );
        assert_eq!(
            (starts(&none), none["endCursor"]["seq"].clone()),
            (vec![], json!(6))
        );
    }

    #[test]
    fn a_brief_page_cuts_long_outputs_and_says_what_is_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        let long = "长".repeat(5000);
        let call = |id: &str, output: Value| json!({"type":"tool_call","callId":id,"status":"completed","detail":{"type":"shell","output":output}});
        rows.push(&json!({"type":"user_message","text":"go","messageId":"m"}));
        rows.push(&json!({"type":"todo","items":[{"text":"a","completed":false}]}));
        rows.push(&call("long", json!(long)));
        rows.push(&call(
            "object",
            json!({"content":[{"data":"x".repeat(9000)}]}),
        ));
        rows.push(&call("short", json!("ok")));
        rows.push(&call("", json!(long)));
        let page = rows.page("a", &json!({"limit":4,"brief":true}));
        let detail = |at: usize| page["entries"][at]["item"]["detail"].clone();
        assert_eq!(detail(0)["outputCut"], 15000);
        assert_eq!(
            detail(0)["output"].as_str().unwrap().chars().count(),
            2 * OUTPUT_ENDS + 3
        );
        assert!(detail(1)["outputCut"].as_u64().unwrap() > 9000);
        assert_eq!(detail(2), json!({"type":"shell","output":"ok"}));
        assert_eq!(detail(3)["output"], json!(long));
        assert_eq!(page["earlier"]["user"]["messageId"], "m");
        assert_eq!(page["earlier"]["todo"]["items"][0]["text"], "a");
        assert_eq!(rows.call("long").unwrap()["detail"]["output"], json!(long));
        assert!(rows.call("none").is_none());
        // Who does not ask for it has everything.
        let page = rows.page("a", &json!({"limit":4}));
        assert_eq!(page["entries"][0]["item"]["detail"]["output"], json!(long));
        assert!(page["earlier"].is_null());
        // What is in the page is not said to be before it.
        let page = rows.page("a", &json!({"brief":true}));
        assert_eq!(page["earlier"], json!({}));
    }

    #[test]
    fn a_todo_list_updates_in_place_within_its_turn_and_starts_anew_in_the_next() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"user_message","text":"first"}));
        rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"a","completed":false}]}));
        rows.push(&json!({"type":"assistant_message","text":"working"}));
        rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"a","completed":true}]}));
        rows.push(&json!({"type":"user_message","text":"second"}));
        rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"b","completed":false}]}));
        rows.push(&json!({"type":"todo","tasks":true,"items":[{"text":"b","completed":true}]}));
        let page = rows.page("a", &json!({}));
        assert_eq!(starts(&page), [(1, 1), (2, 4), (3, 3), (5, 5), (6, 7)]);
        assert_eq!(page["entries"][1]["item"]["items"][0]["completed"], true);
        assert_eq!(page["entries"][4]["item"]["items"][0]["text"], "b");
        assert_eq!(page["entries"][4]["item"]["items"][0]["completed"], true);
    }

    #[test]
    fn consecutive_retry_rows_update_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"user_message","text":"go"}));
        rows.push(&json!({"type":"retry","attempt":1,"max":3,"error":"net","delayMs":3000,"source":"aries"}));
        rows.push(&json!({"type":"retry","attempt":1,"max":3,"error":"net","delayMs":4000,"source":"aries","waitingForNetwork":true}));
        rows.push(&json!({"type":"assistant_message","text":"recovered"}));
        let page = rows.page("a", &json!({}));
        assert_eq!(starts(&page), [(1, 1), (2, 3), (4, 4)]);
        assert_eq!(page["entries"][1]["item"]["waitingForNetwork"], true);
    }

    #[test]
    fn cut_persists_seq_floor_and_transient_save_error_preserves_unsaved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cut.jsonl");
        let mut rows = Timeline::load(path.clone()).unwrap();
        rows.push(&json!({"type":"user_message","text":"first","messageId":"m1"}));
        rows.push(&json!({"type":"assistant_message","text":"reply 1"}));
        rows.push(&json!({"type":"user_message","text":"second","messageId":"m2"}));
        rows.push(&json!({"type":"assistant_message","text":"reply 2"}));
        rows.push(&json!({"type":"tool_call","callId":"c1","status":"completed"}));
        rows.save().unwrap();
        assert_eq!(rows.seq(), 5);

        assert!(rows.cut("m2").unwrap());
        assert_eq!(rows.seq(), 5);
        assert_eq!(rows.rows_len(), 2);

        let mut reloaded = Timeline::load(path.clone()).unwrap();
        assert_eq!(reloaded.seq(), 5);
        assert_eq!(reloaded.rows_len(), 2);
        assert_eq!(
            reloaded.push(&json!({"type":"user_message","text":"third","messageId":"m3"})),
            6
        );

        assert!(reloaded.cut("m1").unwrap());
        let empty_reloaded = Timeline::load(path).unwrap();
        assert!(empty_reloaded.is_empty());
        assert_eq!(empty_reloaded.seq(), 6);

        let blocked = dir.path().join("blocked.jsonl");
        let mut failing = Timeline::load(blocked.clone()).unwrap();
        failing.push(&json!({"type":"user_message","text":"keep me","messageId":"k1"}));
        fs::create_dir(&blocked).unwrap();
        assert!(failing.save().is_err());
        assert!(failing.has_unsaved());
        fs::remove_dir(&blocked).unwrap();
        failing.save().unwrap();
        assert!(!failing.has_unsaved());
        let recovered = Timeline::load(blocked).unwrap();
        assert_eq!(recovered.sent("k1"), Some(1));
    }

    #[test]
    fn last_turn_reply_never_falls_back_to_prior_turn_when_latest_turn_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"user_message","text":"turn 1","messageId":"m1"}));
        rows.push(&json!({"type":"assistant_message","text":"TURN_1_ANSWER"}));
        assert_eq!(rows.last_turn_reply().as_deref(), Some("TURN_1_ANSWER"));

        rows.push(&json!({"type":"user_message","text":"turn 2","messageId":"m2"}));
        rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"failed","detail":{"type":"shell","command":"false","exitCode":1,"output":"boom"}}));
        assert_eq!(rows.last_turn_reply(), None);
        assert_eq!(rows.turn_reply_for("m1").as_deref(), Some("TURN_1_ANSWER"));
        assert_eq!(rows.turn_reply_for("m2"), None);
    }

    #[test]
    fn turn_reply_for_and_tool_summary_scope_strictly_to_target_message() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"user_message","text":"turn 1","messageId":"m1"}));
        rows.push(&json!({"type":"tool_call","callId":"c1","name":"Edit","status":"completed","detail":{"type":"edit","filePath":"src/old.rs"}}));
        rows.push(&json!({"type":"assistant_message","text":"old reply"}));
        rows.push(&json!({"type":"user_message","text":"turn 2","messageId":"m2"}));
        rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"completed","detail":{"type":"shell","command":"cargo test","exitCode":0}}));
        rows.push(&json!({"type":"tool_call","callId":"c3","name":"Edit","status":"completed","detail":{"type":"edit","filePath":"src/new.rs"}}));
        rows.push(&json!({"type":"tool_call","callId":"c4","name":"shell","status":"failed","detail":{"type":"shell","command":"cargo clippy","exitCode":101,"output":"warning denied"}}));
        rows.push(&json!({"type":"assistant_message","text":"new reply"}));

        assert_eq!(rows.turn_reply_for("m1").as_deref(), Some("old reply"));
        assert_eq!(rows.turn_reply_for("m2").as_deref(), Some("new reply"));

        let s1 = rows.turn_tool_summary(Some("m1"));
        assert_eq!(s1["totalCalls"], 1);
        assert_eq!(s1["failedCalls"], 0);
        assert_eq!(s1["editedFiles"], json!(["src/old.rs"]));

        let s2 = rows.turn_tool_summary(Some("m2"));
        assert_eq!(s2["totalCalls"], 3);
        assert_eq!(s2["failedCalls"], 1);
        assert_eq!(s2["editedFiles"], json!(["src/new.rs"]));
        assert_eq!(s2["commands"].as_array().unwrap().len(), 2);
        assert!(s2["lastError"].as_str().unwrap().contains("warning denied"));
    }

    #[test]
    fn current_turn_activity_reports_running_tool_and_progress() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = timeline(&dir);
        rows.push(&json!({"type":"user_message","text":"work","messageId":"m1"}));
        rows.push(&json!({"type":"tool_call","callId":"c1","name":"shell","status":"completed","detail":{"type":"shell","command":"git status"}}));
        rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"running","detail":{"type":"shell","command":"cargo test --workspace"}}));

        let active = rows.current_turn_activity();
        assert_eq!(active["toolCallCount"], 2);
        assert_eq!(active["hasAssistantText"], false);
        assert_eq!(active["runningTool"]["name"], "shell");
        assert!(
            active["runningTool"]["target"]
                .as_str()
                .unwrap()
                .contains("cargo test")
        );

        rows.push(&json!({"type":"tool_call","callId":"c2","name":"shell","status":"completed","detail":{"type":"shell","command":"cargo test --workspace","exitCode":0}}));
        rows.push(&json!({"type":"assistant_message","text":"all passed"}));
        let done = rows.current_turn_activity();
        assert!(done["runningTool"].is_null());
        assert_eq!(done["lastTool"]["name"], "shell");
        assert_eq!(done["hasAssistantText"], true);
    }

    #[test]
    fn brief_attaches_compact_orch_workers_while_cutting_long_output() {
        let payload = serde_json::to_string(&json!({
            "completed": [{
                "workerId": "w-brief-1",
                "label": "Audit",
                "provider": "codex",
                "status": "idle",
                "phase": "completed",
                "lastReply": "x".repeat(3000)
            }]
        }))
        .unwrap();
        assert!(payload.len() > OUTPUT);

        let item = json!({
            "type": "tool_call",
            "callId": "call-brief-1",
            "name": "aries_orch.aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {"content": [{"type": "text", "text": payload}]}
            }
        });
        let briefed = brief(&item);
        assert!(briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert!(
            briefed["detail"]["output"]
                .as_str()
                .unwrap()
                .contains("\n…\n")
        );
        assert_eq!(
            briefed["detail"]["orchWorkers"],
            json!([{
                "workerId": "w-brief-1",
                "label": "Audit",
                "provider": "codex",
                "status": "idle",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            }])
        );

        let err_item = json!({
            "type": "tool_call",
            "callId": "call-brief-err",
            "name": "aries_orch.aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {
                    "isError": true,
                    "content": [{"type": "text", "text": "boom ".repeat(600)}]
                }
            }
        });
        let err_briefed = brief(&err_item);
        assert!(err_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert_eq!(err_briefed["detail"]["outputIsError"], json!(true));
        assert!(err_briefed["detail"].get("orchWorkers").is_none());

        let failed_item = json!({
            "type": "tool_call",
            "callId": "call-brief-failed",
            "name": "aries_orch.aries_orch",
            "status": "failed",
            "detail": {
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {"content": [{"type": "text", "text": payload}]}
            }
        });
        let failed_briefed = brief(&failed_item);
        assert!(failed_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert!(failed_briefed["detail"].get("orchWorkers").is_none());

        let huge_item = crate::provider::tool(
            "call-brief-60k",
            "aries_orch.aries_orch",
            "completed",
            json!({
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {
                    "content": [{
                        "type": "text",
                        "text": serde_json::to_string(&json!({
                            "completed": [
                                {
                                    "workerId": "w-60k-1",
                                    "label": "Huge worker",
                                    "provider": "codex",
                                    "status": "idle",
                                    "phase": "completed",
                                    "lastReply": "z".repeat(crate::provider::diff::KEPT + 10_000)
                                },
                                {
                                    "workerId": "w-60k-2",
                                    "label": "Trailing worker",
                                    "provider": "claude",
                                    "status": "idle",
                                    "phase": "completed",
                                    "lastReply": "ok"
                                }
                            ]
                        })).unwrap()
                    }]
                }
            }),
            None,
        );
        let huge_briefed = brief(&huge_item);
        assert!(huge_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert_eq!(
            huge_briefed["detail"]["orchWorkers"],
            json!([
                {
                    "workerId": "w-60k-1",
                    "label": "Huge worker",
                    "provider": "codex",
                    "status": "idle",
                    "phase": "completed",
                    "sourceAction": "wait",
                    "hasOutcome": true
                },
                {
                    "workerId": "w-60k-2",
                    "label": "Trailing worker",
                    "provider": "claude",
                    "status": "idle",
                    "phase": "completed",
                    "sourceAction": "wait",
                    "hasOutcome": true
                }
            ])
        );

        let plain = json!({
            "type": "tool_call",
            "callId": "call-brief-2",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "echo hi",
                "output": "y".repeat(3000)
            }
        });
        let plain_briefed = brief(&plain);
        assert!(plain_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert!(plain_briefed["detail"].get("orchWorkers").is_none());

        let peer_output = serde_json::to_string(&json!({
            "workerId": "conv-peer-1",
            "peer": true,
            "delivery": "dispatched",
            "pendingInbox": [{"workerId": "w-sibling", "summary": "p".repeat(2500)}]
        }))
        .unwrap();
        assert!(peer_output.len() > OUTPUT);
        let peer_item = json!({
            "type": "tool_call",
            "callId": "call-brief-peer",
            "name": "aries_orch.aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "send", "workerId": "conv-peer-1"},
                "output": {"content": [{"type": "text", "text": peer_output}]}
            }
        });
        let peer_briefed = brief(&peer_item);
        assert!(peer_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert_eq!(peer_briefed["detail"]["peer"], json!(true));
        assert!(peer_briefed["detail"].get("orchWorkers").is_none());

        let cat_fixture = json!({
            "type": "tool_call",
            "callId": "call-cat-fixture",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "cat fixture.json",
                "output": serde_json::to_string(&json!({
                    "isError": true,
                    "peer": true,
                    "body": "x".repeat(2500)
                })).unwrap()
            }
        });
        let cat_briefed = brief(&cat_fixture);
        assert!(cat_briefed["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert!(cat_briefed["detail"].get("outputIsError").is_none());
        assert!(cat_briefed["detail"].get("peer").is_none());
        assert!(cat_briefed["detail"].get("orchWorkers").is_none());

        let peer_json = serde_json::to_string_pretty(&json!({
            "workerId": "peer-1",
            "peer": true,
            "delivery": "dispatched"
        }))
        .unwrap();
        let peer_then_wait_2k = format!(
            "{peer_json}\n[completed] Build (codex) · w1\n{}\n",
            "build log line ".repeat(200)
        );
        assert!(peer_then_wait_2k.len() > OUTPUT);
        let peer_wait_item_2k = json!({
            "type": "tool_call",
            "callId": "call-peer-wait-2k",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker send peer-1 --json \"hi\" && aries worker wait w1",
                "output": peer_then_wait_2k
            }
        });
        let briefed_2k = brief(&peer_wait_item_2k);
        assert!(briefed_2k["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert_ne!(briefed_2k["detail"].get("peer"), Some(&json!(true)));
        assert_eq!(
            briefed_2k["detail"]["orchWorkers"],
            json!([{
                "workerId": "w1",
                "label": "Build",
                "provider": "codex",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            }])
        );

        let peer_then_wait_60k = format!(
            "{peer_json}\n[completed] Build (codex) · w1\n{}\n",
            "b".repeat(crate::provider::diff::KEPT + 10_000)
        );
        let peer_wait_tool_60k = crate::provider::tool(
            "call-peer-wait-60k",
            "shell",
            "completed",
            json!({
                "type": "shell",
                "command": "aries worker send peer-1 --json \"hi\" && aries worker wait w1",
                "output": peer_then_wait_60k
            }),
            None,
        );
        assert_ne!(peer_wait_tool_60k["detail"].get("peer"), Some(&json!(true)));
        let briefed_60k = brief(&peer_wait_tool_60k);
        assert!(briefed_60k["detail"]["outputCut"].as_u64().unwrap() > OUTPUT as u64);
        assert_ne!(briefed_60k["detail"].get("peer"), Some(&json!(true)));
        assert_eq!(
            briefed_60k["detail"]["orchWorkers"],
            json!([{
                "workerId": "w1",
                "label": "Build",
                "provider": "codex",
                "phase": "completed",
                "sourceAction": "wait",
                "hasOutcome": true
            }])
        );

        let single_peer_shell_output = serde_json::to_string_pretty(&json!({
            "workerId": "peer-1",
            "peer": true,
            "delivery": "dispatched",
            "pendingInbox": [{"summary": "p".repeat(2500)}]
        }))
        .unwrap();
        let single_peer_shell = json!({
            "type": "tool_call",
            "callId": "call-single-peer-shell",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker send peer-1 --json \"hi\"",
                "output": format!("{single_peer_shell_output}\n")
            }
        });
        let single_peer_briefed = brief(&single_peer_shell);
        assert_eq!(single_peer_briefed["detail"]["peer"], json!(true));
        assert!(single_peer_briefed["detail"].get("orchWorkers").is_none());

        let dir = tempfile::tempdir().unwrap();
        let mut log = timeline(&dir);
        log.push(&json!({
            "type": "tool_call",
            "callId": "legacy-short",
            "name": "aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "delegate", "to": "codex"},
                "output": "{\"workerId\":\"w-leg-1\",\"isolation\":\"worktree\"}"
            }
        }));
        log.push(&json!({
            "type": "tool_call",
            "callId": "legacy-long",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker wait w-leg-2",
                "output": format!("[completed] Task (codex) · w-leg-2\n{}\n", "d".repeat(2500))
            }
        }));
        for req in [json!({"brief": true}), json!({"brief": false})] {
            let page = log.page("e", &req);
            let e0 = &page["entries"][0]["item"]["detail"];
            let e1 = &page["entries"][1]["item"]["detail"];
            assert_eq!(e0["orchActions"], json!(["delegate"]));
            assert_eq!(e0["orchWorkers"][0]["workerId"], json!("w-leg-1"));
            assert_eq!(e1["orchActions"], json!(["wait"]));
            assert_eq!(e1["orchWorkers"][0]["workerId"], json!("w-leg-2"));
            if req["brief"] == true {
                assert!(e1["outputCut"].as_u64().unwrap() > OUTPUT as u64);
            } else {
                assert!(e1.get("outputCut").is_none());
            }
        }

        let running_wait = crate::provider::tool(
            "c-cancel-wait",
            "shell",
            "running",
            json!({"type": "shell", "command": "aries worker wait w-cancel"}),
            None,
        );
        assert_eq!(
            running_wait["detail"]["orchWorkers"][0]["workerId"],
            json!("w-cancel")
        );
        log.push(&running_wait);
        let canceled = log.unfinished("canceled");
        let canceled_wait = canceled
            .iter()
            .find(|i| i["callId"] == "c-cancel-wait")
            .unwrap();
        assert_eq!(canceled_wait["status"], "canceled");
        assert_eq!(canceled_wait["detail"]["orchActions"], json!(["wait"]));
        assert!(canceled_wait["detail"].get("orchWorkers").is_none());
    }
}
