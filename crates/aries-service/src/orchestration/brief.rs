use crate::provider::{diff, policy};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerBucket {
    Completed,
    WaitingOnHuman,
    StillRunning,
    Single,
}

#[derive(Default)]
struct CliCommandScope {
    restrict_to_actions: bool,
    has_delegate: bool,
    has_wait: bool,
    wait_unrestricted: bool,
    wait_ids: HashSet<String>,
    has_send: bool,
    send_unrestricted: bool,
    send_ids: HashSet<String>,
    has_read: bool,
    read_unrestricted: bool,
    read_ids: HashSet<String>,
    has_apply: bool,
    apply_unrestricted: bool,
    apply_ids: HashSet<String>,
}

impl CliCommandScope {
    fn unrestricted() -> Self {
        Self {
            restrict_to_actions: false,
            has_delegate: true,
            has_wait: true,
            wait_unrestricted: true,
            has_send: true,
            send_unrestricted: true,
            has_read: true,
            read_unrestricted: true,
            has_apply: true,
            apply_unrestricted: true,
            ..Self::default()
        }
    }

    fn from_single_action(action: &str) -> Self {
        let mut scope = Self {
            restrict_to_actions: true,
            ..Self::default()
        };
        match action {
            "delegate" => scope.has_delegate = true,
            "wait" => {
                scope.has_wait = true;
                scope.wait_unrestricted = true;
            }
            "send" => {
                scope.has_send = true;
                scope.send_unrestricted = true;
            }
            "read" => {
                scope.has_read = true;
                scope.read_unrestricted = true;
            }
            "apply" => {
                scope.has_apply = true;
                scope.apply_unrestricted = true;
            }
            _ => {}
        }
        scope
    }

    fn is_empty(&self) -> bool {
        !self.has_delegate && !self.has_wait && !self.has_send && !self.has_read && !self.has_apply
    }

    fn allows_delegate(&self) -> bool {
        !self.restrict_to_actions || self.has_delegate
    }

    fn allows_wait_id(&self, id: &str) -> bool {
        if !self.restrict_to_actions {
            return true;
        }
        self.has_wait
            && (self.wait_unrestricted || self.wait_ids.is_empty() || self.wait_ids.contains(id))
    }

    fn allows_send_id(&self, id: &str) -> bool {
        if !self.restrict_to_actions {
            return true;
        }
        self.has_send
            && (self.send_unrestricted || self.send_ids.is_empty() || self.send_ids.contains(id))
    }

    fn allows_read_id(&self, id: &str) -> bool {
        if !self.restrict_to_actions {
            return true;
        }
        self.has_read
            && (self.read_unrestricted || self.read_ids.is_empty() || self.read_ids.contains(id))
    }

    fn allows_apply_id(&self, id: &str) -> bool {
        if !self.restrict_to_actions {
            return true;
        }
        self.has_apply
            && (self.apply_unrestricted || self.apply_ids.is_empty() || self.apply_ids.contains(id))
    }

    fn single_action_hint(&self) -> Option<&'static str> {
        let count = usize::from(self.has_delegate)
            + usize::from(self.has_wait)
            + usize::from(self.has_send)
            + usize::from(self.has_read)
            + usize::from(self.has_apply);
        if count != 1 {
            return None;
        }
        if self.has_delegate {
            Some("delegate")
        } else if self.has_wait {
            Some("wait")
        } else if self.has_send {
            Some("send")
        } else if self.has_read {
            Some("read")
        } else {
            Some("apply")
        }
    }

    fn allows_single_json_worker(&self, action: Option<&str>, id: &str) -> bool {
        if !self.restrict_to_actions {
            return true;
        }
        match action {
            Some("delegate") => self.allows_delegate(),
            Some("wait") => self.allows_wait_id(id),
            Some("send") => self.allows_send_id(id),
            Some("read") => self.allows_read_id(id),
            Some("apply") => self.allows_apply_id(id),
            _ => false,
        }
    }
}

enum StreamPiece {
    Json(Value),
    TextLine(String),
}

struct CliSegmentAction {
    action: &'static str,
    worker_ids: Vec<String>,
    unrestricted: bool,
}

pub(crate) fn is_error_output(output: &Value) -> bool {
    if output["isError"] == Value::Bool(true) {
        return true;
    }
    extract_orch_json_output_raw(output).is_some_and(|obj| obj["isError"] == Value::Bool(true))
}

fn is_error_output_for(name: &str, detail: &Value, output: &Value) -> bool {
    if output.is_object() && output["isError"] == Value::Bool(true) {
        return true;
    }
    if is_aries_orch_mcp_tool_shape(name, detail) {
        return is_error_output(output);
    }
    false
}

pub(crate) fn is_tool_error_output(item: &Value) -> bool {
    let name = item["name"].as_str().unwrap_or_default();
    is_error_output_for(name, &item["detail"], &item["detail"]["output"])
}

pub(crate) fn is_peer_output(output: &Value) -> bool {
    if output["peer"] == Value::Bool(true) {
        return true;
    }
    extract_orch_json_output_raw(output).is_some_and(|obj| obj["peer"] == Value::Bool(true))
}

fn is_single_peer_json_stream(output: &Value) -> bool {
    let text = extract_orch_text_output(output);
    if text.trim().is_empty() {
        return false;
    }
    let mut non_empty = split_stream_pieces(&text).into_iter().filter(|p| match p {
        StreamPiece::Json(_) => true,
        StreamPiece::TextLine(line) => !line.trim().is_empty(),
    });
    match (non_empty.next(), non_empty.next()) {
        (Some(StreamPiece::Json(obj)), None) => obj["peer"] == Value::Bool(true),
        _ => false,
    }
}

fn is_peer_output_for(name: &str, detail: &Value, output: &Value) -> bool {
    let Some(scope) = orchestration_tool_scope(name, detail) else {
        return false;
    };
    if is_aries_orch_mcp_tool_shape(name, detail) {
        return is_peer_output(output);
    }
    if scope.single_action_hint() != Some("send") {
        return false;
    }
    is_single_peer_json_stream(output)
}

pub(crate) fn is_tool_peer_output(item: &Value) -> bool {
    let name = item["name"].as_str().unwrap_or_default();
    is_peer_output_for(name, &item["detail"], &item["detail"]["output"])
}

pub(crate) fn extract_brief_orch_workers(item: &Value) -> Vec<Value> {
    if item["status"] == "failed"
        || item["detail"]["outputIsError"] == Value::Bool(true)
        || item["detail"]["peer"] == Value::Bool(true)
        || is_tool_error_output(item)
        || is_tool_peer_output(item)
    {
        return Vec::new();
    }
    let name = item["name"].as_str().unwrap_or_default();
    extract_orch_workers_for(name, &item["detail"], &item["detail"]["output"])
}

pub(crate) fn attach_orch_metadata_from_raw(
    name: &str,
    status: &str,
    detail: &mut Value,
    raw_output: &Value,
) {
    if !detail.is_object() {
        return;
    }
    if is_error_output_for(name, detail, raw_output) {
        detail["outputIsError"] = json!(true);
        return;
    }
    if is_peer_output_for(name, detail, raw_output) {
        detail["peer"] = json!(true);
        return;
    }
    if status == "failed"
        || detail["outputIsError"] == Value::Bool(true)
        || detail["peer"] == Value::Bool(true)
        || detail.get("orchWorkers").is_some()
    {
        return;
    }
    let workers = extract_orch_workers_for(name, detail, raw_output);
    if !workers.is_empty() {
        detail["orchWorkers"] = Value::Array(workers);
    }
}

pub(crate) fn attach_orch_metadata_before_clip(name: &str, status: &str, detail: &mut Value) {
    if !matches!(detail["type"].as_str(), Some("shell" | "unknown")) {
        return;
    }
    let Some(raw_output) = detail.get("output").filter(|v| !v.is_null()).cloned() else {
        return;
    };
    if !diff::exceeds_budget(&raw_output, diff::KEPT) {
        return;
    }
    attach_orch_metadata_from_raw(name, status, detail, &raw_output);
}

fn clip_chars(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

fn non_empty_str(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn is_aries_orch_mcp_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let normalized = lower
        .strip_prefix("mcp tool ")
        .map(str::trim_start)
        .unwrap_or(lower.as_str());
    if normalized.is_empty() || normalized.bytes().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    normalized == "aries_orch"
        || normalized == "aries-orch"
        || normalized.ends_with("__aries_orch")
        || normalized.ends_with("__aries-orch")
        || normalized.ends_with(".aries_orch")
        || normalized.ends_with(".aries-orch")
        || normalized.ends_with("/aries_orch")
        || normalized.ends_with("/aries-orch")
        || normalized.ends_with(":aries_orch")
        || normalized.ends_with(":aries-orch")
        || (normalized.starts_with("mcp__")
            && (normalized.contains("aries_orch") || normalized.contains("aries-orch")))
}

fn as_json_object(value: &Value) -> Option<Value> {
    match value {
        Value::Object(_) => Some(value.clone()),
        Value::String(text) => parse_json_object(text),
        _ => None,
    }
}

fn unwrap_mcp_input_object(obj: Value) -> Value {
    let is_wrapper = (obj.get("ServerName").is_some() || obj.get("server_name").is_some())
        && (obj.get("ToolName").is_some() || obj.get("tool_name").is_some());
    if !is_wrapper {
        return obj;
    }
    obj.get("Arguments")
        .or_else(|| obj.get("arguments"))
        .and_then(as_json_object)
        .unwrap_or(obj)
}

fn orch_input_action(detail: &Value) -> Option<String> {
    let input = detail
        .get("input")
        .and_then(as_json_object)
        .or_else(|| detail.get("arguments").and_then(as_json_object))
        .map(unwrap_mcp_input_object)?;
    non_empty_str(&input["action"]).map(str::to_ascii_lowercase)
}

fn canonical_evidence_action(action: &str) -> Option<&'static str> {
    match action {
        "delegate" | "spawn" => Some("delegate"),
        "wait" => Some("wait"),
        "send" => Some("send"),
        "read" => Some("read"),
        "apply" => Some("apply"),
        _ => None,
    }
}

fn is_aries_orch_mcp_tool_shape(name: &str, detail: &Value) -> bool {
    let trimmed = name.trim();
    if !is_aries_orch_mcp_name(trimmed) {
        return false;
    }
    match detail["type"].as_str().unwrap_or_default() {
        "shell" => trimmed.to_ascii_lowercase().starts_with("mcp tool "),
        "" | "unknown" | "mcp" => true,
        _ => false,
    }
}

fn is_aries_binary_token(token: &str) -> bool {
    let base = token.rsplit('/').next().unwrap_or(token);
    matches!(base, "aries" | "aries-service")
}

fn is_aries_cli_value_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--to"
            | "--route"
            | "--context"
            | "--attach"
            | "--role"
            | "--isolation"
            | "--group"
            | "--label"
            | "--effort"
            | "--timeout"
            | "--mode"
            | "--prompt-file"
            | "--parent"
            | "--path"
            | "--tail"
            | "--offset"
            | "--home"
            | "--title"
            | "--kind"
            | "--summary"
            | "--file"
            | "--fallback"
            | "--require"
            | "--exclude"
    )
}

fn parse_aries_shell_segment(argv: &[String]) -> Option<CliSegmentAction> {
    let first = argv.first()?;
    if !is_aries_binary_token(first) {
        return None;
    }
    let mut idx = 1;
    let mut words: Vec<&str> = Vec::new();
    let mut saw_info_flag = false;
    let mut has_all_or_group = false;
    let mut after_double_dash = false;
    while idx < argv.len() {
        let tok = argv[idx].as_str();
        if !after_double_dash {
            if tok == "--" {
                after_double_dash = true;
                idx += 1;
                continue;
            }
            if matches!(tok, "--help" | "-h" | "--list") {
                saw_info_flag = true;
                idx += 1;
                continue;
            }
            if tok == "--all" {
                has_all_or_group = true;
                idx += 1;
                continue;
            }
            if tok == "--group" {
                has_all_or_group = true;
                idx += 2;
                continue;
            }
            if tok.starts_with("--group=") {
                has_all_or_group = true;
                idx += 1;
                continue;
            }
            if tok.starts_with("--") {
                if !tok.contains('=') && is_aries_cli_value_flag(tok) {
                    idx += 2;
                } else {
                    idx += 1;
                }
                continue;
            }
            if tok.starts_with('-') && tok.len() > 1 {
                idx += 1;
                continue;
            }
        }
        words.push(tok);
        idx += 1;
    }
    if saw_info_flag {
        return None;
    }
    match words.as_slice() {
        ["delegate", ..] => Some(CliSegmentAction {
            action: "delegate",
            worker_ids: Vec::new(),
            unrestricted: false,
        }),
        ["worker", "wait", rest @ ..] => {
            let mut worker_ids = Vec::new();
            let mut unrestricted = has_all_or_group || rest.is_empty();
            for &tok in rest {
                if is_cli_worker_id(tok) {
                    worker_ids.push(tok.to_owned());
                } else {
                    unrestricted = true;
                }
            }
            Some(CliSegmentAction {
                action: "wait",
                worker_ids,
                unrestricted,
            })
        }
        ["worker", action @ ("send" | "read" | "apply"), rest @ ..] => {
            let (worker_ids, unrestricted) = match rest.first().copied() {
                Some(tok) if is_cli_worker_id(tok) => (vec![tok.to_owned()], false),
                _ => (Vec::new(), true),
            };
            let action = match *action {
                "send" => "send",
                "read" => "read",
                _ => "apply",
            };
            Some(CliSegmentAction {
                action,
                worker_ids,
                unrestricted,
            })
        }
        _ => None,
    }
}

fn orch_shell_scope(cmd: &str) -> Option<CliCommandScope> {
    let stmts = policy::parse_shell_statements(cmd)?;
    let mut scope = CliCommandScope {
        restrict_to_actions: true,
        ..CliCommandScope::default()
    };
    for stmt in &stmts {
        for seg in &stmt.pipeline {
            let Some(parsed) = parse_aries_shell_segment(&seg.argv) else {
                continue;
            };
            match parsed.action {
                "delegate" => scope.has_delegate = true,
                "wait" => {
                    scope.has_wait = true;
                    if parsed.unrestricted {
                        scope.wait_unrestricted = true;
                    } else {
                        scope.wait_ids.extend(parsed.worker_ids);
                    }
                }
                "send" => {
                    scope.has_send = true;
                    if parsed.unrestricted {
                        scope.send_unrestricted = true;
                    } else {
                        scope.send_ids.extend(parsed.worker_ids);
                    }
                }
                "read" => {
                    scope.has_read = true;
                    if parsed.unrestricted {
                        scope.read_unrestricted = true;
                    } else {
                        scope.read_ids.extend(parsed.worker_ids);
                    }
                }
                "apply" => {
                    scope.has_apply = true;
                    if parsed.unrestricted {
                        scope.apply_unrestricted = true;
                    } else {
                        scope.apply_ids.extend(parsed.worker_ids);
                    }
                }
                _ => {}
            }
        }
    }
    (!scope.is_empty()).then_some(scope)
}

fn orchestration_tool_scope(name: &str, detail: &Value) -> Option<CliCommandScope> {
    if is_aries_orch_mcp_tool_shape(name, detail) {
        return match orch_input_action(detail) {
            Some(action) => {
                canonical_evidence_action(&action).map(CliCommandScope::from_single_action)
            }
            None => Some(CliCommandScope::unrestricted()),
        };
    }
    if detail["type"] == "shell"
        && let Some(cmd) = detail["command"].as_str()
    {
        return orch_shell_scope(cmd);
    }
    None
}

fn parse_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .filter(Value::is_object)
}

fn parse_json_object_before_inbox(raw: &str) -> Option<Value> {
    if let Some(direct) = parse_json_object(raw) {
        return Some(direct);
    }
    if let Some(at) = raw.find("\n\n[Aries Inbox")
        && let Some(before) = parse_json_object(&raw[..at])
    {
        return Some(before);
    }
    if let Some(end) = raw.rfind("\n}\n")
        && let Some(before) = parse_json_object(&raw[..end + 2])
    {
        return Some(before);
    }
    None
}

fn extract_orch_json_output_raw(output: &Value) -> Option<Value> {
    match output {
        Value::String(text) => parse_json_object_before_inbox(text),
        Value::Array(parts) => {
            for part in parts {
                if part.is_object()
                    && (part["type"].is_null() || part["type"] == "text")
                    && let Some(text) = part["text"].as_str()
                    && let Some(parsed) = parse_json_object_before_inbox(text)
                {
                    return Some(parsed);
                }
            }
            None
        }
        Value::Object(obj) => {
            if let Some(content) = obj.get("content")
                && content.is_array()
            {
                return extract_orch_json_output_raw(content);
            }
            let has_orch_keys = obj.contains_key("workerId")
                || obj.contains_key("agent")
                || obj.contains_key("completed")
                || obj.contains_key("waitingOnHuman")
                || obj.contains_key("stillRunning")
                || obj.contains_key("workers")
                || obj.contains_key("summary")
                || obj.contains_key("providers")
                || obj.contains_key("boardId")
                || obj.contains_key("isError")
                || obj.contains_key("peer");
            if !has_orch_keys && let Some(text) = obj.get("text").and_then(Value::as_str) {
                return parse_json_object_before_inbox(text);
            }
            Some(output.clone())
        }
        _ => None,
    }
}

fn extract_orch_text_output(output: &Value) -> String {
    match output {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| {
                if part.is_object() && (part["type"].is_null() || part["type"] == "text") {
                    part["text"].as_str()
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(obj) => {
            if let Some(content) = obj.get("content")
                && content.is_array()
            {
                return extract_orch_text_output(content);
            }
            obj.get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        }
        _ => String::new(),
    }
}

fn compact_diff_stat(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let additions = obj.get("additions").and_then(Value::as_u64).unwrap_or(0);
    let deletions = obj.get("deletions").and_then(Value::as_u64).unwrap_or(0);
    let files: Vec<Value> = obj
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(non_empty_str)
        .map(|s| json!(s))
        .collect();
    if additions == 0 && deletions == 0 && files.is_empty() {
        return None;
    }
    Some(json!({
        "additions": additions,
        "deletions": deletions,
        "files": files,
    }))
}

fn is_terminal_phase(phase: &str) -> bool {
    matches!(phase, "completed" | "failed" | "interrupted" | "canceled")
}

fn is_non_terminal_phase(phase: &str) -> bool {
    matches!(
        phase,
        "waiting_human" | "waiting" | "running" | "queued" | "starting" | "recovering" | "settling"
    )
}

fn is_terminal_error_or_cancel_status(status: &str) -> bool {
    matches!(
        status,
        "error" | "failed" | "interrupted" | "canceled" | "removed"
    )
}

fn is_terminal_status(status: &str) -> bool {
    status == "completed" || is_terminal_error_or_cancel_status(status)
}

fn normalize_bucket_state(
    bucket: WorkerBucket,
    raw_phase: Option<&str>,
    raw_status: Option<&str>,
) -> (Option<String>, Option<String>, bool) {
    let phase_lower = raw_phase.map(str::to_ascii_lowercase);
    let status_lower = raw_status.map(str::to_ascii_lowercase);
    match bucket {
        WorkerBucket::Completed => {
            let phase = match phase_lower.as_deref() {
                Some("completed" | "failed" | "interrupted" | "canceled") => phase_lower,
                Some("error") => Some("failed".to_owned()),
                _ => match status_lower.as_deref() {
                    Some("error" | "failed") => Some("failed".to_owned()),
                    Some("interrupted") => Some("interrupted".to_owned()),
                    Some("canceled" | "removed") => Some("canceled".to_owned()),
                    _ => Some("completed".to_owned()),
                },
            };
            (phase, raw_status.map(str::to_owned), true)
        }
        WorkerBucket::WaitingOnHuman => (
            Some("waiting_human".to_owned()),
            Some("waiting".to_owned()),
            false,
        ),
        WorkerBucket::StillRunning => {
            let phase = match phase_lower.as_deref() {
                None | Some("idle") => Some("running".to_owned()),
                Some(p) if is_terminal_phase(p) => Some("running".to_owned()),
                _ => raw_phase.map(str::to_owned),
            };
            let status = match status_lower.as_deref() {
                None | Some("idle") => Some("running".to_owned()),
                Some(s) if is_terminal_status(s) => Some("running".to_owned()),
                _ => raw_status.map(str::to_owned),
            };
            (phase, status, false)
        }
        WorkerBucket::Single => {
            let has_outcome = phase_lower.as_deref().is_some_and(is_terminal_phase)
                || (!phase_lower.as_deref().is_some_and(is_non_terminal_phase)
                    && status_lower.as_deref().is_some_and(is_terminal_status));
            (
                raw_phase.map(str::to_owned),
                raw_status.map(str::to_owned),
                has_outcome,
            )
        }
    }
}

fn is_direct_orch_json_object(output: &Value) -> bool {
    let Some(obj) = output.as_object() else {
        return false;
    };
    if obj.get("content").is_some_and(Value::is_array) {
        return false;
    }
    let has_orch_keys = obj.contains_key("workerId")
        || obj.contains_key("agent")
        || obj.contains_key("completed")
        || obj.contains_key("waitingOnHuman")
        || obj.contains_key("stillRunning")
        || obj.contains_key("workers")
        || obj.contains_key("summary")
        || obj.contains_key("providers")
        || obj.contains_key("boardId")
        || obj.contains_key("isError")
        || obj.contains_key("peer");
    has_orch_keys || !obj.get("text").is_some_and(Value::is_string)
}

fn find_balanced_json_object_end(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'{') {
        return None;
    }
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    let mut k = start;
    while k < bytes.len() {
        let b = bytes[k];
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
        } else {
            match b {
                b'"' => in_string = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(k);
                    }
                }
                _ => {}
            }
        }
        k += 1;
    }
    None
}

fn split_stream_pieces(raw: &str) -> Vec<StreamPiece> {
    let body = match raw.find("\n\n[Aries Inbox") {
        Some(at) => &raw[..at],
        None => raw,
    };
    let bytes = body.as_bytes();
    let mut pieces = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let mut j = i;
        while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
            j += 1;
        }
        if j < bytes.len()
            && bytes[j] == b'{'
            && let Some(end) = find_balanced_json_object_end(bytes, j)
        {
            let mut after = end + 1;
            while after < bytes.len() && matches!(bytes[after], b' ' | b'\t') {
                after += 1;
            }
            let clean_boundary =
                after == bytes.len() || matches!(bytes[after], b'\n' | b'\r' | b'{');
            if clean_boundary
                && let Ok(parsed) = serde_json::from_str::<Value>(&body[j..=end])
                && parsed.is_object()
            {
                pieces.push(StreamPiece::Json(parsed));
                i = after;
                if i < bytes.len() && bytes[i] == b'\r' {
                    i += 1;
                }
                if i < bytes.len() && bytes[i] == b'\n' {
                    i += 1;
                }
                continue;
            }
        }
        let line_end = body[i..].find('\n').map_or(bytes.len(), |at| i + at);
        let line = body[i..line_end].trim_end_matches('\r');
        pieces.push(StreamPiece::TextLine(line.to_owned()));
        i = if line_end < bytes.len() {
            line_end + 1
        } else {
            bytes.len()
        };
    }
    pieces
}

fn infer_single_worker_json_action(obj: &Value) -> Option<&'static str> {
    if obj["applied"] == Value::Bool(true) {
        return Some("apply");
    }
    if obj["messages"].is_array() {
        return Some("read");
    }
    if obj["isolation"].is_string() || obj["agent"].is_object() {
        return Some("delegate");
    }
    if obj["delivery"].is_string() {
        return Some("send");
    }
    None
}

fn compact_worker_from_json(
    entry: &Value,
    bucket: WorkerBucket,
    source_action: Option<&str>,
) -> Option<Value> {
    if !entry.is_object() {
        return None;
    }
    let agent = entry.get("agent").filter(|v| v.is_object());
    let lineage = agent
        .and_then(|a| a.get("lineage"))
        .filter(|v| v.is_object())
        .or_else(|| entry.get("lineage").filter(|v| v.is_object()));
    let worker_id = non_empty_str(&entry["workerId"])
        .or_else(|| agent.and_then(|a| non_empty_str(&a["id"])))?;

    let label = non_empty_str(&entry["label"])
        .or_else(|| lineage.and_then(|l| non_empty_str(&l["label"])))
        .or_else(|| non_empty_str(&entry["title"]))
        .or_else(|| agent.and_then(|a| non_empty_str(&a["title"])));
    let provider = non_empty_str(&entry["provider"])
        .or_else(|| agent.and_then(|a| non_empty_str(&a["provider"])));
    let model =
        non_empty_str(&entry["model"]).or_else(|| agent.and_then(|a| non_empty_str(&a["model"])));
    let role =
        non_empty_str(&entry["role"]).or_else(|| lineage.and_then(|l| non_empty_str(&l["role"])));
    let raw_status =
        non_empty_str(&entry["status"]).or_else(|| agent.and_then(|a| non_empty_str(&a["status"])));
    let raw_phase = non_empty_str(&entry["phase"])
        .or_else(|| non_empty_str(&entry["execution"]["phase"]))
        .or_else(|| agent.and_then(|a| non_empty_str(&a["execution"]["phase"])));
    let (phase, status, has_outcome) = normalize_bucket_state(bucket, raw_phase, raw_status);
    let group = non_empty_str(&entry["group"])
        .or_else(|| non_empty_str(&entry["wakeGroupId"]))
        .or_else(|| lineage.and_then(|l| non_empty_str(&l["wakeGroupId"])));
    let isolation = non_empty_str(&entry["isolation"])
        .or_else(|| lineage.and_then(|l| non_empty_str(&l["isolation"])));
    let diff_stat = compact_diff_stat(&entry["diffStat"])
        .or_else(|| lineage.and_then(|l| compact_diff_stat(&l["diffStat"])));
    let error = non_empty_str(&entry["error"])
        .or_else(|| non_empty_str(&entry["lastFailure"]["detail"]))
        .or_else(|| non_empty_str(&entry["lastFailure"]["reason"]))
        .map(|s| clip_chars(s, 512));

    let mut out = serde_json::Map::new();
    out.insert("workerId".into(), json!(worker_id));
    if let Some(v) = label {
        out.insert("label".into(), json!(v));
    }
    if let Some(v) = provider {
        out.insert("provider".into(), json!(v));
    }
    if let Some(v) = model {
        out.insert("model".into(), json!(v));
    }
    if let Some(v) = role {
        out.insert("role".into(), json!(v));
    }
    if let Some(v) = status {
        out.insert("status".into(), json!(v));
    }
    if let Some(v) = phase {
        out.insert("phase".into(), json!(v));
    }
    if let Some(v) = group {
        out.insert("group".into(), json!(v));
    }
    if let Some(v) = isolation {
        out.insert("isolation".into(), json!(v));
    }
    if let Some(v) = diff_stat {
        out.insert("diffStat".into(), v);
    }
    if let Some(v) = error {
        out.insert("error".into(), json!(v));
    }
    if let Some(action) = source_action.or_else(|| non_empty_str(&entry["sourceAction"])) {
        out.insert("sourceAction".into(), json!(action));
    }
    out.insert("hasOutcome".into(), json!(has_outcome));
    Some(Value::Object(out))
}

fn is_excluded_single_worker_json(obj: &Value) -> bool {
    obj["isError"] == Value::Bool(true)
        || obj["peer"] == Value::Bool(true)
        || obj["workers"].is_array()
        || obj["summary"].is_array()
        || obj["providers"].is_array()
        || (obj["candidates"].is_array() && obj["provider"].is_string())
        || obj["boardId"].is_string()
        || obj["cleaned"] == Value::Bool(true)
        || obj["canceled"] == Value::Bool(true)
        || (obj["baseSha"].is_string() && obj["files"].is_array())
        || (obj["runDir"].is_string() && obj["artifacts"].is_array())
}

fn extract_orch_workers_from_json(obj: &Value, scope: &CliCommandScope) -> Vec<Value> {
    if obj["isError"] == Value::Bool(true) || obj["peer"] == Value::Bool(true) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push_unique = |worker: Value| {
        if let Some(id) = worker["workerId"].as_str()
            && seen.insert(id.to_owned())
        {
            out.push(worker);
        }
    };
    let is_wait = obj["completed"].is_array()
        || obj["waitingOnHuman"].is_array()
        || obj["stillRunning"].is_array();
    if is_wait {
        if scope.restrict_to_actions && !scope.has_wait {
            return out;
        }
        for entry in obj["completed"].as_array().into_iter().flatten() {
            if let Some(w) = compact_worker_from_json(entry, WorkerBucket::Completed, Some("wait"))
                && w["workerId"]
                    .as_str()
                    .is_some_and(|id| scope.allows_wait_id(id))
            {
                push_unique(w);
            }
        }
        for entry in obj["waitingOnHuman"].as_array().into_iter().flatten() {
            if let Some(w) =
                compact_worker_from_json(entry, WorkerBucket::WaitingOnHuman, Some("wait"))
                && w["workerId"]
                    .as_str()
                    .is_some_and(|id| scope.allows_wait_id(id))
            {
                push_unique(w);
            }
        }
        for entry in obj["stillRunning"].as_array().into_iter().flatten() {
            if let Some(w) =
                compact_worker_from_json(entry, WorkerBucket::StillRunning, Some("wait"))
                && w["workerId"]
                    .as_str()
                    .is_some_and(|id| scope.allows_wait_id(id))
            {
                push_unique(w);
            }
        }
        return out;
    }
    if is_excluded_single_worker_json(obj) {
        return out;
    }
    let action = infer_single_worker_json_action(obj).or_else(|| scope.single_action_hint());
    if let Some(w) = compact_worker_from_json(obj, WorkerBucket::Single, action)
        && w["workerId"]
            .as_str()
            .is_some_and(|id| scope.allows_single_json_worker(action, id))
    {
        push_unique(w);
    }
    out
}

fn is_cli_worker_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn parse_cli_delegated_line(line: &str) -> Option<Value> {
    let rest = line.strip_prefix("Delegated worker ")?;
    let (worker_id, tail) = rest.split_once(" (")?;
    let worker_id = worker_id.trim();
    if !is_cli_worker_id(worker_id) {
        return None;
    }
    let inside = tail
        .strip_suffix(')')
        .unwrap_or_else(|| tail.split(')').next().unwrap_or(tail));
    let mut parts = inside.split(',');
    let prov_model = parts.next().unwrap_or_default();
    let (provider, model) = prov_model.split_once('/')?;
    let provider = provider.trim();
    let model = model.trim();
    let isolation = parts
        .map(str::trim)
        .find_map(|p| p.strip_prefix("isolation="))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut out = serde_json::Map::new();
    out.insert("workerId".into(), json!(worker_id));
    if !provider.is_empty() {
        out.insert("provider".into(), json!(provider));
    }
    if !model.is_empty() && model != "default" {
        out.insert("model".into(), json!(model));
    }
    if let Some(iso) = isolation {
        out.insert("isolation".into(), json!(iso));
    }
    out.insert("sourceAction".into(), json!("delegate"));
    out.insert("hasOutcome".into(), json!(false));
    Some(Value::Object(out))
}

fn parse_cli_wait_completed_line(line: &str) -> Option<Value> {
    let rest = line.strip_prefix('[')?;
    let (phase, after) = rest.split_once(']')?;
    let normalized_phase = match phase.trim().to_ascii_lowercase().as_str() {
        "completed" | "idle" => "completed",
        "failed" | "error" => "failed",
        "interrupted" => "interrupted",
        "canceled" => "canceled",
        _ => return None,
    };
    let after = after.strip_prefix(' ')?.trim();
    let (left, id_part) = after.rsplit_once(" · ")?;
    let worker_id = id_part.trim();
    if !is_cli_worker_id(worker_id) {
        return None;
    }
    let without_close = left.trim().strip_suffix(')')?;
    let (label, provider) = without_close.rsplit_once(" (")?;
    let label = label.trim();
    let provider = provider.trim();
    if label.is_empty()
        || provider.contains('(')
        || provider.contains(')')
        || provider.bytes().any(|b| b.is_ascii_whitespace())
    {
        return None;
    }
    let mut out = serde_json::Map::new();
    out.insert("workerId".into(), json!(worker_id));
    out.insert("label".into(), json!(label));
    if !provider.is_empty() {
        out.insert("provider".into(), json!(provider));
    }
    out.insert("phase".into(), json!(normalized_phase));
    out.insert("sourceAction".into(), json!("wait"));
    out.insert("hasOutcome".into(), json!(true));
    Some(Value::Object(out))
}

fn parse_cli_wait_active_line(line: &str) -> Option<Value> {
    if let Some(rest) = line.strip_prefix("[waiting_human] ") {
        let before = match rest.split_once(") needs approval:") {
            Some((b, _)) => b,
            None => rest.trim_end().strip_suffix(')')?,
        };
        let (label, worker_id) = before.rsplit_once(" (")?;
        let label = label.trim();
        let worker_id = worker_id.trim();
        if label.is_empty() || !is_cli_worker_id(worker_id) {
            return None;
        }
        return Some(json!({
            "workerId": worker_id,
            "label": label,
            "status": "waiting",
            "phase": "waiting_human",
            "sourceAction": "wait",
            "hasOutcome": false,
        }));
    }
    if let Some(rest) = line.strip_prefix("[running] ") {
        let before = rest.trim_end().strip_suffix(')')?;
        let (label, worker_id) = before.rsplit_once(" (")?;
        let label = label.trim();
        let worker_id = worker_id.trim();
        if label.is_empty() || !is_cli_worker_id(worker_id) {
            return None;
        }
        return Some(json!({
            "workerId": worker_id,
            "label": label,
            "status": "running",
            "phase": "running",
            "sourceAction": "wait",
            "hasOutcome": false,
        }));
    }
    None
}

fn parse_cli_sent_line(line: &str) -> Option<Value> {
    let rest = line.strip_prefix("Sent to worker ")?;
    let (worker_id, _) = rest.split_once(" (")?;
    let worker_id = worker_id.trim();
    is_cli_worker_id(worker_id)
        .then(|| json!({ "workerId": worker_id, "sourceAction": "send", "hasOutcome": false }))
}

fn parse_cli_applied_line(line: &str) -> Option<Value> {
    let rest = line.strip_prefix("Applied worker ")?.trim();
    let worker_id = rest.split_whitespace().next()?;
    is_cli_worker_id(worker_id)
        .then(|| json!({ "workerId": worker_id, "sourceAction": "apply", "hasOutcome": false }))
}

fn is_known_cli_agent_status(status: &str) -> bool {
    matches!(
        status,
        "idle"
            | "running"
            | "initializing"
            | "error"
            | "failed"
            | "interrupted"
            | "canceled"
            | "completed"
    )
}

fn parse_cli_read_line(line: &str) -> Option<Value> {
    let rest = line.strip_prefix("Worker ")?;
    let (worker_id, tail) = rest.split_once(" (")?;
    let worker_id = worker_id.trim();
    if !is_cli_worker_id(worker_id) {
        return None;
    }
    let (prov_model, status_part) = tail.split_once(") [")?;
    let status = status_part.strip_suffix(']')?.trim();
    let status_lower = status.to_ascii_lowercase();
    if !is_known_cli_agent_status(&status_lower) {
        return None;
    }
    let (provider, model) = prov_model.split_once('/')?;
    let provider = provider.trim();
    let model = model.trim();
    let has_outcome = is_terminal_status(&status_lower);
    let mut out = serde_json::Map::new();
    out.insert("workerId".into(), json!(worker_id));
    if !provider.is_empty() {
        out.insert("provider".into(), json!(provider));
    }
    if !model.is_empty() && model != "default" {
        out.insert("model".into(), json!(model));
    }
    out.insert("status".into(), json!(status));
    out.insert("sourceAction".into(), json!("read"));
    out.insert("hasOutcome".into(), json!(has_outcome));
    Some(Value::Object(out))
}

fn parse_scoped_cli_line(line: &str, scope: &CliCommandScope) -> Option<Value> {
    if scope.allows_delegate()
        && let Some(worker) = parse_cli_delegated_line(line)
    {
        return Some(worker);
    }
    if let Some(worker) =
        parse_cli_wait_completed_line(line).or_else(|| parse_cli_wait_active_line(line))
        && worker["workerId"]
            .as_str()
            .is_some_and(|id| scope.allows_wait_id(id))
    {
        return Some(worker);
    }
    if let Some(worker) = parse_cli_sent_line(line)
        && worker["workerId"]
            .as_str()
            .is_some_and(|id| scope.allows_send_id(id))
    {
        return Some(worker);
    }
    if let Some(worker) = parse_cli_applied_line(line)
        && worker["workerId"]
            .as_str()
            .is_some_and(|id| scope.allows_apply_id(id))
    {
        return Some(worker);
    }
    if let Some(worker) = parse_cli_read_line(line)
        && worker["workerId"]
            .as_str()
            .is_some_and(|id| scope.allows_read_id(id))
    {
        return Some(worker);
    }
    None
}

fn merge_cli_worker(
    prev: &mut serde_json::Map<String, Value>,
    next: &serde_json::Map<String, Value>,
) {
    for key in [
        "label",
        "provider",
        "model",
        "role",
        "group",
        "isolation",
        "diffStat",
        "error",
    ] {
        if let Some(val) = next.get(key) {
            prev.insert(key.into(), val.clone());
        }
    }
    let next_has_outcome = next.get("hasOutcome") == Some(&Value::Bool(true));
    if next_has_outcome {
        match next.get("status") {
            Some(val) => {
                prev.insert("status".into(), val.clone());
            }
            None => {
                prev.remove("status");
            }
        }
        if let Some(val) = next.get("phase") {
            prev.insert("phase".into(), val.clone());
        }
        prev.insert("hasOutcome".into(), json!(true));
        match next.get("sourceAction").and_then(Value::as_str) {
            Some("send") => {}
            Some(other) => {
                prev.insert("sourceAction".into(), json!(other));
            }
            None => {
                prev.remove("sourceAction");
            }
        }
    } else {
        if prev.get("sourceAction").and_then(Value::as_str) == Some("send") {
            match next.get("sourceAction").and_then(Value::as_str) {
                Some("send") => {}
                Some(other) => {
                    prev.insert("sourceAction".into(), json!(other));
                }
                None => {
                    prev.remove("sourceAction");
                }
            }
        }
        for key in ["status", "phase"] {
            if !prev.contains_key(key)
                && let Some(val) = next.get(key)
            {
                prev.insert(key.into(), val.clone());
            }
        }
    }
}

fn push_or_merge_worker(out: &mut Vec<Value>, by_id: &mut HashMap<String, usize>, worker: Value) {
    let Some(id) = worker["workerId"].as_str().map(str::to_owned) else {
        return;
    };
    if let Some(&idx) = by_id.get(&id) {
        if let (Some(prev), Some(next)) = (out[idx].as_object_mut(), worker.as_object()) {
            merge_cli_worker(prev, next);
        }
    } else {
        by_id.insert(id, out.len());
        out.push(worker);
    }
}

fn extract_orch_workers_from_stream(raw: &str, scope: &CliCommandScope) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    for piece in split_stream_pieces(raw) {
        match piece {
            StreamPiece::Json(obj) => {
                for worker in extract_orch_workers_from_json(&obj, scope) {
                    push_or_merge_worker(&mut out, &mut by_id, worker);
                }
            }
            StreamPiece::TextLine(line) => {
                if let Some(worker) = parse_scoped_cli_line(&line, scope) {
                    push_or_merge_worker(&mut out, &mut by_id, worker);
                }
            }
        }
    }
    out
}

fn extract_orch_workers_for(name: &str, detail: &Value, output: &Value) -> Vec<Value> {
    let Some(scope) = orchestration_tool_scope(name, detail) else {
        return Vec::new();
    };
    if is_error_output_for(name, detail, output) || is_peer_output_for(name, detail, output) {
        return Vec::new();
    }
    if is_direct_orch_json_object(output) {
        return extract_orch_workers_from_json(output, &scope);
    }
    let text = extract_orch_text_output(output);
    if text.is_empty() {
        return Vec::new();
    }
    extract_orch_workers_from_stream(&text, &scope)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brief_extracts_compact_orch_workers_from_long_wait_json() {
        let huge_reply = "detailed findings ".repeat(200);
        let wait_payload = json!({
            "completed": [
                {
                    "workerId": "w-done",
                    "label": "Parser review",
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "role": "reviewer",
                    "status": "idle",
                    "phase": "completed",
                    "isolation": "worktree",
                    "lastReply": huge_reply,
                    "diffStat": {"additions": 18, "deletions": 4, "files": ["src/timeline.rs"]}
                },
                {
                    "workerId": "w-fail",
                    "label": "Build check",
                    "provider": "claude",
                    "model": "claude-sonnet-4-6",
                    "status": "error",
                    "phase": "failed",
                    "isolation": "shared-readonly",
                    "lastReply": "partial log",
                    "lastFailure": {"reason": "tool_failed", "detail": "cargo test failed"}
                },
                {
                    "workerId": "w-int",
                    "label": "Long audit",
                    "provider": "codex",
                    "status": "idle",
                    "phase": "interrupted",
                    "lastFailure": {"reason": "timeout", "detail": "worker timed out"}
                }
            ],
            "waitingOnHuman": [
                {
                    "workerId": "w-wait",
                    "label": "Deploy verification",
                    "provider": "claude",
                    "status": "running",
                    "tools": ["shell"],
                    "count": 1
                }
            ],
            "stillRunning": [
                {
                    "workerId": "w-run",
                    "label": "Docs update",
                    "provider": "antigravity",
                    "model": "gemini-2.5-pro",
                    "status": "running",
                    "phase": "running",
                    "activity": {"toolCallCount": 5}
                }
            ],
            "timedOut": true,
            "pendingInbox": [
                {
                    "workerId": "w-inbox-ignored",
                    "label": "Unrelated inbox worker",
                    "provider": "codex",
                    "phase": "completed"
                }
            ]
        });
        let text = format!(
            "{}\n\n[Aries Inbox · 1 completed result(s) waiting for you]\n- w-inbox-ignored: done",
            serde_json::to_string_pretty(&wait_payload).unwrap()
        );

        let item = json!({
            "type": "tool_call",
            "callId": "call-wait-1",
            "name": "aries_orch.aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {
                    "content": [{"type": "text", "text": text}]
                }
            }
        });
        let workers = extract_brief_orch_workers(&item);
        assert_eq!(workers.len(), 5);
        assert_eq!(
            workers[0],
            json!({
                "workerId": "w-done",
                "label": "Parser review",
                "provider": "codex",
                "model": "gpt-5.4",
                "role": "reviewer",
                "status": "idle",
                "phase": "completed",
                "isolation": "worktree",
                "diffStat": {"additions": 18, "deletions": 4, "files": ["src/timeline.rs"]},
                "sourceAction": "wait",
                "hasOutcome": true
            })
        );
        assert!(workers[0].get("lastReply").is_none());
        assert_eq!(workers[1]["workerId"], "w-fail");
        assert_eq!(workers[1]["phase"], "failed");
        assert_eq!(workers[1]["status"], "error");
        assert_eq!(workers[1]["error"], "cargo test failed");
        assert_eq!(workers[1]["hasOutcome"], json!(true));
        assert_eq!(workers[2]["workerId"], "w-int");
        assert_eq!(workers[2]["phase"], "interrupted");
        assert_eq!(workers[2]["error"], "worker timed out");
        assert_eq!(workers[2]["hasOutcome"], json!(true));
        assert_eq!(workers[3]["workerId"], "w-wait");
        assert_eq!(workers[3]["phase"], "waiting_human");
        assert_eq!(workers[3]["status"], "waiting");
        assert_eq!(workers[3]["hasOutcome"], json!(false));
        assert!(workers[3].get("tools").is_none());
        assert_eq!(workers[4]["workerId"], "w-run");
        assert_eq!(workers[4]["phase"], "running");
        assert_eq!(workers[4]["status"], "running");
        assert_eq!(workers[4]["hasOutcome"], json!(false));
        assert!(workers[4].get("activity").is_none());
        assert!(workers.iter().all(|w| w["workerId"] != "w-inbox-ignored"));
    }

    #[test]
    fn brief_normalizes_ambiguous_wait_bucket_phases_and_statuses() {
        let item = json!({
            "type": "tool_call",
            "callId": "call-wait-norm",
            "name": "aries_orch.aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {
                    "completed": [
                        {"workerId": "w-comp-idle", "status": "idle", "phase": "idle"}
                    ],
                    "waitingOnHuman": [
                        {"workerId": "w-wait-err", "status": "error", "phase": "failed"}
                    ],
                    "stillRunning": [
                        {"workerId": "w-run-idle", "status": "idle"}
                    ]
                }
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&item)),
            json!([
                {
                    "workerId": "w-comp-idle",
                    "status": "idle",
                    "phase": "completed",
                    "sourceAction": "wait",
                    "hasOutcome": true
                },
                {
                    "workerId": "w-wait-err",
                    "status": "waiting",
                    "phase": "waiting_human",
                    "sourceAction": "wait",
                    "hasOutcome": false
                },
                {
                    "workerId": "w-run-idle",
                    "status": "running",
                    "phase": "running",
                    "sourceAction": "wait",
                    "hasOutcome": false
                }
            ])
        );
    }

    #[test]
    fn brief_extracts_compact_orch_worker_from_long_read_json_and_skips_status_and_peer() {
        let huge_reply = "analysis line\n".repeat(300);
        let read_payload = json!({
            "workerId": "w-read-1",
            "provider": "claude",
            "model": "claude-opus-4-6",
            "status": "idle",
            "phase": "completed",
            "title": "Fallback title",
            "lineage": {
                "label": "Security review",
                "role": "reviewer",
                "wakeGroupId": "grp-sec",
                "isolation": "worktree",
                "diffStat": {"additions": 5, "deletions": 2, "files": ["src/auth.rs"]}
            },
            "lastReply": huge_reply,
            "messages": [{"role": "assistant", "text": huge_reply}],
            "patch": huge_reply,
            "pendingInbox": [{"workerId": "w-other"}]
        });
        let read_text = serde_json::to_string_pretty(&read_payload).unwrap();

        let read_item = json!({
            "type": "tool_call",
            "callId": "call-read-1",
            "name": "mcp__aries_orch__aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "read", "workerId": "w-read-1"},
                "output": read_text
            }
        });
        let extracted = extract_brief_orch_workers(&read_item);
        assert_eq!(
            Value::Array(extracted.clone()),
            json!([{
                "workerId": "w-read-1",
                "label": "Security review",
                "provider": "claude",
                "model": "claude-opus-4-6",
                "role": "reviewer",
                "status": "idle",
                "phase": "completed",
                "group": "grp-sec",
                "isolation": "worktree",
                "diffStat": {"additions": 5, "deletions": 2, "files": ["src/auth.rs"]},
                "sourceAction": "read",
                "hasOutcome": true
            }])
        );
        let worker = &extracted[0];
        assert!(worker.get("lastReply").is_none());
        assert!(worker.get("messages").is_none());
        assert!(worker.get("patch").is_none());
        assert!(worker.get("pendingInbox").is_none());

        let status_payload = json!({
            "workers": [
                {"workerId": "w-status", "label": "S", "detail": "x".repeat(3000)}
            ]
        });
        let status_item = json!({
            "type": "tool_call",
            "callId": "call-status-1",
            "name": "MCP Tool aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "output": serde_json::to_string(&status_payload).unwrap()
            }
        });
        assert!(extract_brief_orch_workers(&status_item).is_empty());

        let peer_item = json!({
            "type": "tool_call",
            "callId": "call-peer-1",
            "name": "aries_orch.aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "input": {"action": "send", "workerId": "conv-peer"},
                "output": {"workerId": "conv-peer", "peer": true, "delivery": "dispatched"}
            }
        });
        assert!(extract_brief_orch_workers(&peer_item).is_empty());
    }

    #[test]
    fn brief_extracts_compact_orch_workers_from_long_cli_wait_and_delegate_text() {
        let padding = "verbose worker output line\n".repeat(120);
        let cli_wait_output = format!(
            "[completed] Fix parser (codex) · w-cli-1\n{padding}\n[failed] Check lint (claude) · w-cli-2\n[idle] Settled task (codex) · w-cli-idle\n[note] Not a phase (codex) · w-fake\nlint failed\n[waiting_human] Approve deploy (w-cli-3) needs approval: shell\n[running] Update docs (w-cli-4)\n\n[Aries Inbox · 1 completed result(s) waiting for you]\n[completed] Ignored inbox (codex) · w-inbox\n"
        );

        let wait_item = json!({
            "type": "tool_call",
            "callId": "call-cli-wait",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "ARIES_AGENT_TOKEN=tok /opt/aries/bin/aries worker wait --group wave-1",
                "output": cli_wait_output
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&wait_item)),
            json!([
                {"workerId": "w-cli-1", "label": "Fix parser", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true},
                {"workerId": "w-cli-2", "label": "Check lint", "provider": "claude", "phase": "failed", "sourceAction": "wait", "hasOutcome": true},
                {"workerId": "w-cli-idle", "label": "Settled task", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true},
                {"workerId": "w-cli-3", "label": "Approve deploy", "status": "waiting", "phase": "waiting_human", "sourceAction": "wait", "hasOutcome": false},
                {"workerId": "w-cli-4", "label": "Update docs", "status": "running", "phase": "running", "sourceAction": "wait", "hasOutcome": false}
            ])
        );

        let cli_delegate_output = format!(
            "Delegated worker w-del-1 (codex / gpt-5.4, isolation=worktree, remainingDepth=1)\nNext: wait\n{padding}"
        );
        let delegate_item = json!({
            "type": "tool_call",
            "callId": "call-cli-del",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries delegate --to codex \"fix bug\"",
                "output": cli_delegate_output
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&delegate_item)),
            json!([{
                "workerId": "w-del-1",
                "provider": "codex",
                "model": "gpt-5.4",
                "isolation": "worktree",
                "sourceAction": "delegate",
                "hasOutcome": false
            }])
        );

        let non_orch_shell = json!({
            "type": "tool_call",
            "callId": "call-rg",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "rg \"aries worker wait\" crates/",
                "output": cli_delegate_output
            }
        });
        assert!(extract_brief_orch_workers(&non_orch_shell).is_empty());

        let cli_send_item = json!({
            "type": "tool_call",
            "callId": "call-cli-send",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries-service worker send w-send-1 \"follow up\"",
                "output": format!("Sent to worker w-send-1 (dispatched)\nNext: wait\n{padding}")
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&cli_send_item)),
            json!([{"workerId": "w-send-1", "sourceAction": "send", "hasOutcome": false}])
        );

        let cli_apply_item = json!({
            "type": "tool_call",
            "callId": "call-cli-apply",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker apply w-apply-1",
                "output": format!("Applied worker w-apply-1\n{padding}")
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&cli_apply_item)),
            json!([{"workerId": "w-apply-1", "sourceAction": "apply", "hasOutcome": false}])
        );

        let cli_read_item = json!({
            "type": "tool_call",
            "callId": "call-cli-read",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker read w-read-cli --full",
                "output": format!(
                    "Worker w-read-cli (codex / gpt-5.4) [error]\n\n[assistant] summary\n[failed] Fake (codex) · w-fake-2\n{padding}"
                )
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&cli_read_item)),
            json!([{
                "workerId": "w-read-cli",
                "provider": "codex",
                "model": "gpt-5.4",
                "status": "error",
                "sourceAction": "read",
                "hasOutcome": true
            }])
        );

        let cli_read_idle_item = json!({
            "type": "tool_call",
            "callId": "call-cli-read-idle",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker read w-read-idle",
                "output": "Worker w-read-idle (claude / default) [idle]\n[failed] Fake (codex) · w-fake-3\n"
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&cli_read_idle_item)),
            json!([{
                "workerId": "w-read-idle",
                "provider": "claude",
                "status": "idle",
                "sourceAction": "read",
                "hasOutcome": false
            }])
        );

        let nested_agent_output = serde_json::to_string(&json!({
            "agent": {
                "id": "w-nested",
                "provider": "codex",
                "model": "gpt-5.4",
                "status": "running",
                "title": "Nested title",
                "lineage": {
                    "label": "Nested label",
                    "role": "implementer",
                    "wakeGroupId": "grp-1",
                    "isolation": "worktree"
                }
            },
            "next": padding
        }))
        .unwrap();
        let nested_item = json!({
            "type": "tool_call",
            "callId": "call-mcp-slash",
            "name": "aries_orch/aries_orch",
            "status": "completed",
            "detail": {
                "type": "unknown",
                "output": nested_agent_output
            }
        });
        assert_eq!(
            Value::Array(extract_brief_orch_workers(&nested_item)),
            json!([{
                "workerId": "w-nested",
                "label": "Nested label",
                "provider": "codex",
                "model": "gpt-5.4",
                "role": "implementer",
                "status": "running",
                "group": "grp-1",
                "isolation": "worktree",
                "sourceAction": "delegate",
                "hasOutcome": false
            }])
        );
    }

    #[test]
    fn brief_shell_parser_handles_wrappers_pipes_continuations_flags_and_redirects() {
        let wait_out = "[completed] Done (codex) · w1\n";
        let del_out = "Delegated worker w2 (claude / claude-opus-4-6, isolation=worktree)\n";
        let run = |cmd: &str, out: &str| {
            extract_brief_orch_workers(&json!({
                "type": "tool_call",
                "callId": "c1",
                "name": "shell",
                "status": "completed",
                "detail": {"type": "shell", "command": cmd, "output": out}
            }))
        };

        assert_eq!(
            run(r#"/bin/zsh -lc "aries worker wait w1""#, wait_out)[0]["workerId"],
            "w1"
        );
        assert_eq!(
            run(
                "cat <<'EOF' | aries delegate --to codex\nreview parser\nEOF",
                del_out
            )[0]["workerId"],
            "w2"
        );
        assert_eq!(
            run("aries worker \\\n wait w1", wait_out)[0]["workerId"],
            "w1"
        );
        assert!(run("aries delegate --list", del_out).is_empty());
        assert_eq!(
            run("aries worker status && aries worker wait w1", wait_out)[0]["workerId"],
            "w1"
        );
        assert_eq!(
            run(
                r#"aries delegate --exclude codex --to claude "hi""#,
                del_out
            )[0]["workerId"],
            "w2"
        );
        assert_eq!(
            run("aries worker wait w1 1> /dev/null", wait_out)[0]["workerId"],
            "w1"
        );
    }

    #[test]
    fn brief_omits_orch_workers_for_failed_calls_and_is_error_outputs() {
        let valid_wait = json!({
            "completed": [{"workerId": "w1", "phase": "completed"}]
        });
        assert!(
            extract_brief_orch_workers(&json!({
                "type": "tool_call",
                "callId": "c-fail",
                "name": "aries_orch.aries_orch",
                "status": "failed",
                "detail": {"type": "unknown", "input": {"action": "wait"}, "output": valid_wait}
            }))
            .is_empty()
        );

        let mcp_err = json!({
            "isError": true,
            "content": [{"type": "text", "text": "Applied worker w1"}]
        });
        assert!(is_error_output(&mcp_err));
        assert!(
            extract_brief_orch_workers(&json!({
                "type": "tool_call",
                "callId": "c-err",
                "name": "aries_orch.aries_orch",
                "status": "completed",
                "detail": {"type": "unknown", "input": {"action": "apply"}, "output": mcp_err}
            }))
            .is_empty()
        );

        let wrapped_err = json!({
            "content": [{"type": "text", "text": serde_json::to_string(&json!({"isError": true, "message": "denied"})).unwrap()}]
        });
        assert!(is_error_output(&wrapped_err));

        let clipped_err = crate::provider::tool(
            "c-err-60k",
            "aries_orch.aries_orch",
            "completed",
            json!({
                "type": "unknown",
                "input": {"action": "wait"},
                "output": {
                    "isError": true,
                    "content": [{"type": "text", "text": "x".repeat(diff::KEPT + 5000)}]
                }
            }),
            None,
        );
        assert_eq!(clipped_err["detail"]["outputIsError"], json!(true));
        assert!(clipped_err["detail"].get("orchWorkers").is_none());

        let clipped_peer = crate::provider::tool(
            "c-peer-60k",
            "aries_orch.aries_orch",
            "completed",
            json!({
                "type": "unknown",
                "input": {"action": "send", "workerId": "peer-1"},
                "output": {
                    "content": [{
                        "type": "text",
                        "text": serde_json::to_string(&json!({
                            "workerId": "peer-1",
                            "peer": true,
                            "pendingInbox": [{"summary": "p".repeat(diff::KEPT + 5000)}]
                        })).unwrap()
                    }]
                }
            }),
            None,
        );
        assert_eq!(clipped_peer["detail"]["peer"], json!(true));
        assert!(clipped_peer["detail"].get("orchWorkers").is_none());
    }

    #[test]
    fn brief_cli_scoping_handles_chained_reads_mixed_send_wait_and_quoted_fakes() {
        let chained_reads = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-chained-read",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker read w1 && aries worker read w2",
                "output": "Worker w1 (codex / gpt-5.4) [idle]\n[assistant] review:\n[failed] Fake (codex) · w3\nWorker w9 (codex / gpt-5.4) [error]\nWorker w1 (codex / gpt-5.4) [bogus]\nWorker w2 (claude / claude-opus-4-6) [error]\n[assistant] done\n"
            }
        }));
        assert_eq!(
            Value::Array(chained_reads),
            json!([
                {"workerId": "w1", "provider": "codex", "model": "gpt-5.4", "status": "idle", "sourceAction": "read", "hasOutcome": false},
                {"workerId": "w2", "provider": "claude", "model": "claude-opus-4-6", "status": "error", "sourceAction": "read", "hasOutcome": true}
            ])
        );

        let targeted_wait = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-targeted-wait",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker wait w1",
                "output": "[completed] Real task (codex) · w1\nQuoted example in reply:\n[failed] Fake (codex) · w2\n[completed] Bad provider (codex extra) · w1\n[waiting_human] Fake wait (w3) needs approval: shell\n"
            }
        }));
        assert_eq!(
            Value::Array(targeted_wait),
            json!([
                {"workerId": "w1", "label": "Real task", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true}
            ])
        );

        let mixed_send_wait = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-mixed-send-wait",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker send peer-1 \"hi\" && aries worker wait w2",
                "output": "Sent to worker peer-1 (dispatched)\nNext: wait\n[completed] Fix tests (codex) · w2\nAll green\n"
            }
        }));
        assert_eq!(
            Value::Array(mixed_send_wait),
            json!([
                {"workerId": "peer-1", "sourceAction": "send", "hasOutcome": false},
                {"workerId": "w2", "label": "Fix tests", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true}
            ])
        );

        let same_worker_send_then_wait = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-send-wait-same",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker send w1 \"Continue\" && aries worker wait w1",
                "output": "Sent to worker w1 (dispatched)\n[failed] Build (codex) · w1\ncompile error\n"
            }
        }));
        assert_eq!(
            Value::Array(same_worker_send_then_wait),
            json!([
                {"workerId": "w1", "label": "Build", "provider": "codex", "phase": "failed", "sourceAction": "wait", "hasOutcome": true}
            ])
        );

        let dynamic_wait_target = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-dynamic-wait",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker wait \"$wid\"",
                "output": "[completed] Build (codex) · w-actual\nok\n"
            }
        }));
        assert_eq!(
            Value::Array(dynamic_wait_target),
            json!([
                {"workerId": "w-actual", "label": "Build", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true}
            ])
        );

        let dynamic_read_target = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-dynamic-read",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker read \"${WID}\"",
                "output": "Worker w-actual (claude / claude-opus-4-6) [idle]\n"
            }
        }));
        assert_eq!(
            Value::Array(dynamic_read_target),
            json!([
                {"workerId": "w-actual", "provider": "claude", "model": "claude-opus-4-6", "status": "idle", "sourceAction": "read", "hasOutcome": false}
            ])
        );
    }

    #[test]
    fn brief_extracts_mixed_text_and_json_and_consecutive_json_outputs() {
        let mixed_output = format!(
            "Sent to worker w1 (dispatched)\nNext: wait\n{}\n",
            serde_json::to_string_pretty(&json!({
                "completed": [
                    {
                        "workerId": "w1",
                        "label": "Build",
                        "provider": "codex",
                        "phase": "failed",
                        "lastFailure": {"detail": "exit 1"}
                    },
                    {
                        "workerId": "w2",
                        "label": "Test",
                        "provider": "claude",
                        "phase": "completed"
                    }
                ],
                "waitingOnHuman": [],
                "stillRunning": []
            }))
            .unwrap()
        );
        let mixed = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-mixed-json",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker send w1 \"Continue\" && aries worker wait w1 w2 --json",
                "output": mixed_output
            }
        }));
        assert_eq!(
            Value::Array(mixed),
            json!([
                {
                    "workerId": "w1",
                    "label": "Build",
                    "provider": "codex",
                    "phase": "failed",
                    "error": "exit 1",
                    "sourceAction": "wait",
                    "hasOutcome": true
                },
                {
                    "workerId": "w2",
                    "label": "Test",
                    "provider": "claude",
                    "phase": "completed",
                    "sourceAction": "wait",
                    "hasOutcome": true
                }
            ])
        );

        let multi_json_output = format!(
            "{}\n{}\n",
            serde_json::to_string_pretty(&json!({
                "workerId": "w-del-a",
                "isolation": "worktree",
                "agent": {
                    "id": "w-del-a",
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "status": "running",
                    "lineage": {"label": "Track A"}
                }
            }))
            .unwrap(),
            serde_json::to_string_pretty(&json!({
                "workerId": "w-del-b",
                "isolation": "worktree",
                "agent": {
                    "id": "w-del-b",
                    "provider": "claude",
                    "model": "claude-opus-4-6",
                    "status": "running",
                    "lineage": {"label": "Track B"}
                }
            }))
            .unwrap()
        );
        let multi_del = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-multi-del",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries delegate --to codex --json \"A\" && aries delegate --to claude --json \"B\"",
                "output": multi_json_output
            }
        }));
        assert_eq!(
            Value::Array(multi_del),
            json!([
                {
                    "workerId": "w-del-a",
                    "label": "Track A",
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "status": "running",
                    "isolation": "worktree",
                    "sourceAction": "delegate",
                    "hasOutcome": false
                },
                {
                    "workerId": "w-del-b",
                    "label": "Track B",
                    "provider": "claude",
                    "model": "claude-opus-4-6",
                    "status": "running",
                    "isolation": "worktree",
                    "sourceAction": "delegate",
                    "hasOutcome": false
                }
            ])
        );

        let send_and_read = extract_brief_orch_workers(&json!({
            "type": "tool_call",
            "callId": "c-send-read",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "aries worker send w1 \"hi\" && aries worker read w2",
                "output": format!(
                    "Sent to worker w1 (dispatched)\nNext: wait\nWorker w2 (claude / claude-opus-4-6) [idle]\n\n[assistant] {}\n",
                    "long reply ".repeat(300)
                )
            }
        }));
        assert_eq!(
            Value::Array(send_and_read),
            json!([
                {"workerId": "w1", "sourceAction": "send", "hasOutcome": false},
                {"workerId": "w2", "provider": "claude", "model": "claude-opus-4-6", "status": "idle", "sourceAction": "read", "hasOutcome": false}
            ])
        );
    }
}
