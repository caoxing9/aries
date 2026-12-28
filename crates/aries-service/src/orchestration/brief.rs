use crate::provider::policy;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const VALUE_FLAGS: &str = "--to --route --context --attach --role --isolation --group --label --effort --timeout --mode --prompt-file --parent --path --tail --offset --home --title --kind --summary --file --fallback --require --exclude";
const ORCH_KEYS: &str = "workerId agent completed waitingOnHuman stillRunning workers summary providers boardId isError peer";
const ACTIONS: &str = "delegate wait send read apply status targets route diff artifacts cleanup cancel board board_list board_read board_publish board_update board_delete";
const CLI_STATUSES: &str = "idle running initializing error failed interrupted canceled completed";

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerBucket {
    Completed,
    WaitingOnHuman,
    StillRunning,
    Single,
}

enum TargetScope {
    Unrestricted,
    Only(HashSet<String>),
}

enum StreamPiece {
    Json(Value),
    TextLine(String),
}

#[derive(Default)]
struct OrchCallScope {
    is_mcp: bool,
    restrict_to_actions: bool,
    actions: Vec<&'static str>,
    targets: HashMap<&'static str, TargetScope>,
    fallback_ids: Vec<(&'static str, String)>,
    delegate_meta: HashMap<&'static str, String>,
    display_extra: HashMap<&'static str, String>,
    meta_ids: Vec<String>,
    meta_multi: bool,
}

impl OrchCallScope {
    fn push_action(&mut self, action: &'static str) {
        if !self.actions.contains(&action) {
            self.actions.push(action);
        }
    }

    fn note_meta_id(&mut self, id: &str) {
        if !self.meta_ids.iter().any(|x| x == id) {
            self.meta_ids.push(id.into());
            if self.meta_ids.len() > 1 {
                self.meta_multi = true;
            }
        }
    }

    fn add_target(&mut self, action: &'static str, ids: Vec<String>, unrestricted: bool) {
        self.push_action(action);
        if unrestricted {
            self.targets.insert(action, TargetScope::Unrestricted);
        } else if let Some(TargetScope::Only(set)) = self.targets.get_mut(action) {
            set.extend(ids);
        } else if !self.targets.contains_key(action) {
            self.targets
                .insert(action, TargetScope::Only(ids.into_iter().collect()));
        }
    }

    fn set_meta(&mut self, key: &'static str, value: Option<&str>) {
        if let Some(v) = value.map(str::trim).filter(|s| !s.is_empty()) {
            self.delegate_meta.entry(key).or_insert_with(|| v.into());
        }
    }

    fn set_extra(&mut self, key: &'static str, value: Option<&str>) {
        if let Some(v) = value.map(str::trim).filter(|s| !s.is_empty()) {
            self.display_extra.entry(key).or_insert_with(|| v.into());
        }
    }

    fn shell_display_meta(&self) -> Option<Value> {
        if self.is_mcp {
            return None;
        }
        let mut out = Map::new();
        if self.actions.len() == 1 {
            for k in ["provider", "label", "role"] {
                if let Some(v) = self.delegate_meta.get(k) {
                    out.insert(k.into(), json!(v));
                }
            }
        }
        for (&k, v) in &self.display_extra {
            out.insert(k.into(), json!(v));
        }
        if !self.meta_multi && self.meta_ids.len() == 1 {
            out.insert("workerId".into(), json!(self.meta_ids[0]));
        }
        (!out.is_empty()).then_some(Value::Object(out))
    }

    fn single_evidence(&self) -> Option<&'static str> {
        let mut iter = self.actions.iter().copied().filter(|a| is_evidence(a));
        let first = iter.next()?;
        iter.next().is_none().then_some(first)
    }

    fn allows(&self, action: &str, id: Option<&str>) -> bool {
        if !self.restrict_to_actions {
            return true;
        }
        match self.targets.get(action) {
            Some(TargetScope::Unrestricted) => true,
            Some(TargetScope::Only(set)) => id.is_none_or(|w| set.is_empty() || set.contains(w)),
            None => false,
        }
    }

    fn allows_any_evidence(&self, id: &str) -> Option<&'static str> {
        if !self.restrict_to_actions {
            return self.single_evidence();
        }
        self.actions
            .iter()
            .copied()
            .find(|a| is_evidence(a) && self.allows(a, Some(id)))
    }
}

pub(crate) fn enrich_tool_detail(name: &str, status: &str, detail: &mut Value) {
    if detail.is_object() {
        let raw = detail.get("output").cloned().unwrap_or(Value::Null);
        enrich_tool_detail_with_raw(name, status, detail, &raw);
    }
}

pub(crate) fn re_enrich_tool_detail_with_raw(
    name: &str,
    status: &str,
    detail: &mut Value,
    raw_output: &Value,
) {
    if let Some(obj) = detail.as_object_mut() {
        for k in [
            "orchActions",
            "orchWorkers",
            "orchMeta",
            "outputIsError",
            "peer",
        ] {
            obj.remove(k);
        }
    }
    enrich_tool_detail_with_raw(name, status, detail, raw_output);
}

pub(crate) fn enrich_tool_detail_with_raw(
    name: &str,
    status: &str,
    detail: &mut Value,
    raw_output: &Value,
) {
    if !needs_enrich(name, detail, raw_output) {
        return;
    }
    let has_payload = detail.get("orchWorkers").is_some()
        || detail.get("outputIsError").is_some()
        || detail.get("peer").is_some();
    let is_mcp = is_orch_mcp_shape(name, detail);
    let is_err = !has_payload
        && ((raw_output.is_object() && raw_output["isError"] == true)
            || (is_mcp && extract_first_json(raw_output).is_some_and(|o| o["isError"] == true)));
    if is_err {
        detail["outputIsError"] = json!(true);
    }
    let Some(scope) = build_orch_scope(detail, raw_output, is_mcp) else {
        return;
    };
    if !scope.actions.is_empty() {
        detail["orchActions"] = json!(scope.actions);
    }
    if is_err {
        return;
    }
    if !has_payload && is_peer_output_for(&scope, raw_output) {
        detail["peer"] = json!(true);
        return;
    }
    if detail["peer"] != true
        && let Some(meta) = scope.shell_display_meta()
    {
        detail["orchMeta"] = meta;
    }
    if has_payload
        || status == "failed"
        || (scope.restrict_to_actions && !scope.actions.iter().any(|a| is_evidence(a)))
    {
        return;
    }
    let workers = extract_workers(&scope, status, raw_output);
    if !workers.is_empty() {
        detail["orchWorkers"] = Value::Array(workers);
    }
}

pub(crate) fn enrich_item(item: &Value) -> Value {
    let detail = &item["detail"];
    let name = item["name"].as_str().unwrap_or_default();
    if item["type"] != "tool_call" || !needs_enrich(name, detail, &detail["output"]) {
        return item.clone();
    }
    let mut out = item.clone();
    enrich_tool_detail(
        name,
        item["status"].as_str().unwrap_or_default(),
        &mut out["detail"],
    );
    out
}

fn is_orch_candidate(name: &str, detail: &Value) -> bool {
    match detail["type"].as_str().unwrap_or_default() {
        "shell" => {
            detail["command"]
                .as_str()
                .is_some_and(|c| c.contains("aries"))
                || is_legacy_mcp_shell_name(name)
        }
        "" | "unknown" | "mcp" => is_orch_mcp_name(name),
        _ => false,
    }
}

fn needs_enrich(name: &str, detail: &Value, raw_output: &Value) -> bool {
    let Some(obj) = detail.as_object() else {
        return false;
    };
    if obj.contains_key("orchActions") {
        return false;
    }
    if is_orch_candidate(name, detail) {
        return true;
    }
    !obj.contains_key("outputIsError") && raw_output.is_object() && raw_output["isError"] == true
}

fn non_empty(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn is_cli_worker_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_evidence(a: &str) -> bool {
    matches!(a, "delegate" | "wait" | "send" | "read" | "apply")
}

fn canonical_action(raw: &str, op: Option<&str>) -> Option<&'static str> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "board"
        && let Some(sub) = op.map(|s| format!("board_{}", s.trim().to_ascii_lowercase()))
        && let Some(found) = ACTIONS.split(' ').find(|a| *a == sub)
    {
        return Some(found);
    }
    let mapped = match lower.as_str() {
        "spawn" => "delegate",
        "list" => "status",
        other => other,
    };
    ACTIONS.split(' ').find(|a| *a == mapped)
}

fn is_orch_mcp_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    let norm = lower
        .strip_prefix("mcp tool ")
        .map_or(lower.as_str(), str::trim_start);
    if norm.is_empty() || norm.bytes().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    norm.strip_suffix("aries_orch")
        .or_else(|| norm.strip_suffix("aries-orch"))
        .is_some_and(|p| p.is_empty() || p.ends_with("__") || p.ends_with(['.', '/', ':']))
}

fn is_legacy_mcp_shell_name(name: &str) -> bool {
    let t = name.trim();
    t.as_bytes()
        .get(..9)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"mcp tool "))
        && is_orch_mcp_name(t)
}

fn is_orch_mcp_shape(name: &str, detail: &Value) -> bool {
    is_orch_mcp_name(name)
        && match detail["type"].as_str().unwrap_or_default() {
            "shell" => is_legacy_mcp_shell_name(name),
            "" | "unknown" | "mcp" => true,
            _ => false,
        }
}

fn as_json_object(v: &Value) -> Option<Value> {
    match v {
        Value::Object(_) => Some(v.clone()),
        Value::String(s) => {
            let t = s.trim();
            t.starts_with('{')
                .then(|| serde_json::from_str::<Value>(t).ok())
                .flatten()
                .filter(Value::is_object)
        }
        _ => None,
    }
}

fn extract_mcp_input(detail: &Value) -> Option<Value> {
    let obj = as_json_object(&detail["input"]).or_else(|| as_json_object(&detail["arguments"]))?;
    let wrapped = (obj.get("ServerName").is_some() || obj.get("server_name").is_some())
        && (obj.get("ToolName").is_some() || obj.get("tool_name").is_some());
    Some(if wrapped {
        obj.get("Arguments")
            .or_else(|| obj.get("arguments"))
            .and_then(as_json_object)
            .unwrap_or(obj)
    } else {
        obj
    })
}

fn infer_json_action(obj: &Value) -> Option<&'static str> {
    if obj["applied"] == true {
        Some("apply")
    } else if obj["cleaned"] == true {
        Some("cleanup")
    } else if obj["canceled"] == true {
        Some("cancel")
    } else if obj["providers"].is_array() {
        Some("targets")
    } else if obj["completed"].is_array()
        || obj["waitingOnHuman"].is_array()
        || obj["stillRunning"].is_array()
    {
        Some("wait")
    } else if obj["workers"].is_array() || obj["summary"].is_array() {
        Some("status")
    } else if obj["candidates"].is_array() && obj["provider"].is_string() {
        Some("route")
    } else if obj["boardId"].is_string() {
        Some(if obj["items"].is_array() {
            "board_list"
        } else if obj["deletedIds"].is_array() || obj["deletedCount"].is_number() {
            "board_delete"
        } else if obj["item"].is_object() && obj["content"].is_string() {
            "board_read"
        } else if obj["item"].is_object() {
            "board_publish"
        } else {
            "board"
        })
    } else if obj["workerId"].is_string() || obj["agent"].is_object() {
        if obj["messages"].is_array() {
            Some("read")
        } else if obj["patch"].is_string()
            || (obj["baseSha"].is_string() && obj["files"].is_array())
        {
            Some("diff")
        } else if obj["runDir"].is_string() && obj["artifacts"].is_array() {
            Some("artifacts")
        } else if obj["isolation"].is_string() || obj["agent"].is_object() {
            Some("delegate")
        } else if obj["delivery"].is_string() {
            Some("send")
        } else {
            None
        }
    } else {
        None
    }
}

fn build_mcp_scope(detail: &Value, raw_output: &Value) -> OrchCallScope {
    let mut scope = OrchCallScope {
        is_mcp: true,
        ..OrchCallScope::default()
    };
    let input = extract_mcp_input(detail);
    let partial = ["input", "arguments"].into_iter().find_map(|k| {
        let val = detail[k]
            .as_str()?
            .split_once("\"action\"")?
            .1
            .trim_start()
            .strip_prefix(':')?
            .trim_start()
            .strip_prefix('"')?
            .split('"')
            .next()?;
        canonical_action(val, None)
    });
    let action = input
        .as_ref()
        .and_then(|o| canonical_action(non_empty(&o["action"])?, non_empty(&o["op"])))
        .or(partial)
        .or_else(|| {
            extract_first_json(raw_output)
                .as_ref()
                .and_then(infer_json_action)
        });
    if let Some(act) = action {
        scope.restrict_to_actions = true;
        if is_evidence(act) {
            scope.add_target(act, Vec::new(), true);
        } else {
            scope.push_action(act);
        }
    }
    if let Some(obj) = input {
        scope.set_meta(
            "provider",
            non_empty(&obj["to"]).and_then(|t| t.split(':').next()),
        );
        scope.set_meta("label", non_empty(&obj["label"]));
        scope.set_meta("role", non_empty(&obj["role"]));
        scope.set_meta(
            "group",
            non_empty(&obj["group"]).or_else(|| non_empty(&obj["wakeGroupId"])),
        );
        if let Some(act) = action.filter(|a| is_evidence(a)) {
            let extra = obj["workerIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(non_empty);
            for id in non_empty(&obj["workerId"])
                .into_iter()
                .chain(extra)
                .filter(|id| is_cli_worker_id(id))
            {
                scope.fallback_ids.push((act, id.into()));
            }
        }
    }
    scope
}

fn parse_shell_segment(argv: &[String], scope: &mut OrchCallScope) {
    let Some(bin) = argv
        .first()
        .map(|s| s.rsplit('/').next().unwrap_or(s.as_str()))
    else {
        return;
    };
    if !matches!(bin, "aries" | "aries-service") {
        return;
    }
    let mut words: Vec<&str> = Vec::new();
    let (mut help, mut list, mut all_or_group, mut after_dd, mut i) =
        (false, false, false, false, 1);
    while i < argv.len() {
        let tok = argv[i].as_str();
        if after_dd {
            words.push(tok);
        } else {
            match tok {
                "--" => after_dd = true,
                "--help" | "-h" => help = true,
                "--list" => list = true,
                "--all" => all_or_group = true,
                _ if tok.starts_with("--") => {
                    let (flag, val) = match tok.split_once('=') {
                        Some((f, v)) => (f, Some(v)),
                        None if VALUE_FLAGS.split(' ').any(|f| f == tok) => {
                            i += 1;
                            (tok, argv.get(i).map(String::as_str))
                        }
                        None => (tok, None),
                    };
                    match flag {
                        "--group" => {
                            all_or_group = true;
                            scope.set_meta("group", val);
                        }
                        "--to" => scope.set_meta("provider", val.and_then(|v| v.split(':').next())),
                        "--label" => scope.set_meta("label", val),
                        "--role" => scope.set_meta("role", val),
                        "--title" => scope.set_extra("title", val),
                        _ => {}
                    }
                }
                _ if tok.starts_with('-') && tok.len() > 1 => {}
                _ => words.push(tok),
            }
        }
        i += 1;
    }
    if help {
        if matches!(
            words.first().copied(),
            Some("delegate" | "worker" | "board")
        ) {
            scope.push_action("help");
        }
        return;
    }
    match words.as_slice() {
        ["delegate", ..] if list => scope.push_action("targets"),
        ["delegate", ..] => scope.add_target("delegate", Vec::new(), true),
        ["worker", "wait", rest @ ..] => {
            let (mut ids, mut unres) = (Vec::new(), all_or_group || rest.is_empty());
            if unres {
                scope.meta_multi = true;
            }
            for &t in rest {
                if is_cli_worker_id(t) {
                    ids.push(t.into());
                    scope.fallback_ids.push(("wait", t.into()));
                    scope.note_meta_id(t);
                } else {
                    unres = true;
                    scope.meta_multi = true;
                }
            }
            scope.add_target("wait", ids, unres);
        }
        ["worker", sub @ ("send" | "read" | "apply"), rest @ ..] => {
            let act = canonical_action(sub, None).unwrap();
            match rest.first().copied().filter(|id| is_cli_worker_id(id)) {
                Some(id) => {
                    scope.fallback_ids.push((act, id.into()));
                    scope.note_meta_id(id);
                    scope.add_target(act, vec![id.into()], false);
                }
                None => scope.add_target(act, Vec::new(), true),
            }
        }
        ["worker", sub, rest @ ..] => {
            if let Some(a) = canonical_action(sub, None) {
                scope.push_action(a);
                if matches!(a, "diff" | "cancel" | "artifacts")
                    && let Some(id) = rest.first().copied().filter(|id| is_cli_worker_id(id))
                {
                    scope.note_meta_id(id);
                }
            }
        }
        ["board", sub, ..] => {
            if let Some(a) = canonical_action("board", Some(sub)) {
                scope.push_action(a);
                scope.set_extra("op", Some(sub));
            }
        }
        ["board"] => scope.push_action("board"),
        _ => {}
    }
}

fn build_orch_scope(detail: &Value, raw_output: &Value, is_mcp: bool) -> Option<OrchCallScope> {
    if is_mcp {
        return Some(build_mcp_scope(detail, raw_output));
    }
    let stmts = (detail["type"] == "shell")
        .then(|| detail["command"].as_str())
        .flatten()
        .and_then(policy::parse_shell_statements)?;
    let mut scope = OrchCallScope {
        restrict_to_actions: true,
        ..OrchCallScope::default()
    };
    for seg in stmts.iter().flat_map(|s| &s.pipeline) {
        parse_shell_segment(&seg.argv, &mut scope);
    }
    (!scope.actions.is_empty()).then_some(scope)
}

fn is_direct_json_obj(output: &Value) -> bool {
    output.as_object().is_some_and(|o| {
        !o.get("content").is_some_and(Value::is_array)
            && (ORCH_KEYS.split(' ').any(|k| o.contains_key(k))
                || !o.get("text").is_some_and(Value::is_string))
    })
}

fn extract_text_output(output: &Value) -> String {
    match output {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| {
                (p.is_object() && (p["type"].is_null() || p["type"] == "text"))
                    .then(|| p["text"].as_str())
                    .flatten()
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(obj) => obj
            .get("content")
            .filter(|c| c.is_array())
            .map(extract_text_output)
            .unwrap_or_else(|| obj.get("text").and_then(Value::as_str).unwrap_or("").into()),
        _ => String::new(),
    }
}

fn extract_first_json(output: &Value) -> Option<Value> {
    if is_direct_json_obj(output) {
        return Some(output.clone());
    }
    split_stream_pieces(&extract_text_output(output))
        .0
        .into_iter()
        .find_map(|p| match p {
            StreamPiece::Json(v) => Some(v),
            StreamPiece::TextLine(_) => None,
        })
}

fn is_peer_output_for(scope: &OrchCallScope, output: &Value) -> bool {
    if scope.is_mcp {
        return output["peer"] == true
            || extract_first_json(output).is_some_and(|o| o["peer"] == true);
    }
    if scope.actions != ["send"] {
        return false;
    }
    let mut pieces = split_stream_pieces(&extract_text_output(output))
        .0
        .into_iter()
        .filter(|p| match p {
            StreamPiece::Json(_) => true,
            StreamPiece::TextLine(l) => !l.trim().is_empty(),
        });
    matches!((pieces.next(), pieces.next()), (Some(StreamPiece::Json(o)), None) if o["peer"] == true)
}

fn find_balanced_json_end(bytes: &[u8], start: usize, limit: usize) -> Option<usize> {
    let (mut depth, mut in_str, mut esc, mut k) = (0usize, false, false, start);
    while k < limit {
        match (in_str, esc, bytes[k]) {
            (true, true, _) => esc = false,
            (true, false, b'\\') => esc = true,
            (true, false, b'"') => in_str = false,
            (false, _, b'"') => in_str = true,
            (false, _, b'{') => depth += 1,
            (false, _, b'}') => {
                depth -= 1;
                if depth == 0 {
                    return Some(k);
                }
            }
            _ => {}
        }
        k += 1;
    }
    None
}

fn looks_like_json_object_start(bytes: &[u8], brace_at: usize) -> bool {
    bytes
        .get(brace_at + 1..)
        .and_then(|rest| rest.iter().find(|b| !b.is_ascii_whitespace()))
        .is_some_and(|&b| b == b'"')
}

fn split_stream_pieces(raw: &str) -> (Vec<StreamPiece>, bool) {
    let body = raw.find("\n\n[Aries Inbox").map_or(raw, |i| &raw[..i]);
    let bytes = body.as_bytes();
    let (mut pieces, mut i, mut unclosed) = (Vec::new(), 0, false);
    let mut unclosed_json_indent: Option<usize> = None;
    let mut fail_scan_budget = bytes.len().saturating_mul(2).max(65_536);
    while i < bytes.len() {
        let line_end = body[i..].find('\n').map_or(bytes.len(), |at| i + at);
        let j = i + bytes[i..line_end]
            .iter()
            .take_while(|b| matches!(b, b' ' | b'\t'))
            .count();
        let indent = j - i;
        if bytes.get(j) == Some(&b'{') && unclosed_json_indent.is_none_or(|min| indent <= min) {
            let scan_limit = if fail_scan_budget > 0 {
                bytes.len()
            } else {
                line_end
            };
            if let Some(end) = find_balanced_json_end(bytes, j, scan_limit) {
                let after = end
                    + 1
                    + bytes[end + 1..]
                        .iter()
                        .take_while(|b| matches!(b, b' ' | b'\t'))
                        .count();
                if (after == bytes.len() || matches!(bytes[after], b'\n' | b'\r' | b'{'))
                    && let Ok(val) = serde_json::from_str::<Value>(&body[j..=end])
                    && val.is_object()
                {
                    pieces.push(StreamPiece::Json(val));
                    i = after + usize::from(bytes.get(after) == Some(&b'\r'));
                    i += usize::from(bytes.get(i) == Some(&b'\n'));
                    continue;
                }
                if end > line_end {
                    fail_scan_budget = fail_scan_budget.saturating_sub(end + 1 - j);
                }
            } else {
                unclosed = true;
                if looks_like_json_object_start(bytes, j) {
                    unclosed_json_indent =
                        Some(unclosed_json_indent.map_or(indent, |prev| prev.min(indent)));
                }
                if scan_limit > line_end {
                    fail_scan_budget = fail_scan_budget.saturating_sub(scan_limit - j);
                }
            }
        }
        pieces.push(StreamPiece::TextLine(
            body[i..line_end].trim_end_matches('\r').into(),
        ));
        i = (line_end + 1).min(bytes.len());
    }
    (pieces, unclosed)
}

fn strip_pending_inbox_array(raw: &str) -> String {
    let mut text = raw.to_owned();
    let mut from = 0usize;
    while let Some(rel) = text[from..].find("\"pendingInbox\"") {
        let at = from + rel;
        let bytes = text.as_bytes();
        let mut p = at + "\"pendingInbox\"".len();
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if bytes.get(p) != Some(&b':') {
            from = p;
            continue;
        }
        p += 1;
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if bytes.get(p) != Some(&b'[') {
            from = p;
            continue;
        }
        let (mut depth, mut in_str, mut esc, mut end) = (0usize, false, false, bytes.len());
        while p < bytes.len() {
            match (in_str, esc, bytes[p]) {
                (true, true, _) => esc = false,
                (true, false, b'\\') => esc = true,
                (true, false, b'"') => in_str = false,
                (false, _, b'"') => in_str = true,
                (false, _, b'[') => depth += 1,
                (false, _, b']') => {
                    depth -= 1;
                    if depth == 0 {
                        end = p + 1;
                        break;
                    }
                }
                _ => {}
            }
            p += 1;
        }
        text.replace_range(at..end, "");
        from = at;
    }
    text
}

fn extract_truncated_json_workers(raw: &str, scope: &OrchCallScope) -> Vec<Value> {
    let body = raw.find("\n\n[Aries Inbox").map_or(raw, |i| &raw[..i]);
    let cleaned = strip_pending_inbox_array(body);
    let bytes = cleaned.as_bytes();
    let (mut out, mut by_id, mut from) = (Vec::new(), HashMap::new(), 0usize);
    while let Some(rel) = cleaned[from..].find("\"workerId\"") {
        let mut p = from + rel + "\"workerId\"".len();
        from = p;
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if bytes.get(p) != Some(&b':') {
            continue;
        }
        p += 1;
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if bytes.get(p) != Some(&b'"') {
            continue;
        }
        p += 1;
        let id_start = p;
        while p < bytes.len() && bytes[p] != b'"' {
            p += 1;
        }
        if bytes.get(p) != Some(&b'"') {
            continue;
        }
        let wid = &cleaned[id_start..p];
        from = p + 1;
        if is_cli_worker_id(wid)
            && let Some(act) = scope.allows_any_evidence(wid)
        {
            push_or_merge(
                &mut out,
                &mut by_id,
                json!({"workerId": wid, "sourceAction": act, "hasOutcome": false}),
            );
        }
    }
    out
}

fn compact_diff_stat(v: &Value) -> Option<Value> {
    let obj = v.as_object()?;
    let add = obj.get("additions").and_then(Value::as_u64).unwrap_or(0);
    let del = obj.get("deletions").and_then(Value::as_u64).unwrap_or(0);
    let files: Vec<Value> = obj
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(non_empty)
        .map(|s| json!(s))
        .collect();
    (add > 0 || del > 0 || !files.is_empty())
        .then(|| json!({"additions": add, "deletions": del, "files": files}))
}

fn is_terminal_phase(p: &str) -> bool {
    matches!(p, "completed" | "failed" | "interrupted" | "canceled")
}

fn is_terminal_status(s: &str) -> bool {
    matches!(
        s,
        "completed" | "error" | "failed" | "interrupted" | "canceled" | "removed"
    )
}

fn normalize_bucket_state(
    bucket: WorkerBucket,
    raw_phase: Option<&str>,
    raw_status: Option<&str>,
) -> (Option<String>, Option<String>, bool) {
    let pl = raw_phase.map(str::to_ascii_lowercase);
    let sl = raw_status.map(str::to_ascii_lowercase);
    match bucket {
        WorkerBucket::Completed => {
            let phase = match pl.as_deref() {
                Some(p) if is_terminal_phase(p) => pl,
                Some("error") => Some("failed".into()),
                _ => Some(
                    match sl.as_deref() {
                        Some("error" | "failed") => "failed",
                        Some("interrupted") => "interrupted",
                        Some("canceled" | "removed") => "canceled",
                        _ => "completed",
                    }
                    .into(),
                ),
            };
            (phase, raw_status.map(str::to_owned), true)
        }
        WorkerBucket::WaitingOnHuman => {
            (Some("waiting_human".into()), Some("waiting".into()), false)
        }
        WorkerBucket::StillRunning => {
            let p = match pl.as_deref() {
                None | Some("idle") => Some("running".into()),
                Some(p) if is_terminal_phase(p) => Some("running".into()),
                _ => raw_phase.map(str::to_owned),
            };
            let s = match sl.as_deref() {
                None | Some("idle") => Some("running".into()),
                Some(s) if is_terminal_status(s) => Some("running".into()),
                _ => raw_status.map(str::to_owned),
            };
            (p, s, false)
        }
        WorkerBucket::Single => {
            let non_term = pl.as_deref().is_some_and(|p| {
                matches!(
                    p,
                    "waiting_human"
                        | "waiting"
                        | "running"
                        | "queued"
                        | "starting"
                        | "recovering"
                        | "settling"
                )
            });
            let done = pl.as_deref().is_some_and(is_terminal_phase)
                || (!non_term && sl.as_deref().is_some_and(is_terminal_status));
            (
                raw_phase.map(str::to_owned),
                raw_status.map(str::to_owned),
                done,
            )
        }
    }
}

fn compact_worker_from_json(
    e: &Value,
    bucket: WorkerBucket,
    source_action: Option<&str>,
) -> Option<Value> {
    if !e.is_object() {
        return None;
    }
    let a = e.get("agent").filter(|v| v.is_object());
    let l = a
        .and_then(|v| v.get("lineage"))
        .filter(|v| v.is_object())
        .or_else(|| e.get("lineage").filter(|v| v.is_object()));
    let str_at = |k: &str| {
        non_empty(&e[k])
            .or_else(|| a.and_then(|v| non_empty(&v[k])))
            .or_else(|| l.and_then(|v| non_empty(&v[k])))
    };
    let wid = non_empty(&e["workerId"]).or_else(|| a.and_then(|v| non_empty(&v["id"])))?;
    let raw_phase = non_empty(&e["phase"])
        .or_else(|| non_empty(&e["execution"]["phase"]))
        .or_else(|| a.and_then(|v| non_empty(&v["execution"]["phase"])));
    let (phase, status, has_outcome) = normalize_bucket_state(bucket, raw_phase, str_at("status"));
    let err = non_empty(&e["error"])
        .or_else(|| non_empty(&e["lastFailure"]["detail"]))
        .or_else(|| non_empty(&e["lastFailure"]["reason"]))
        .map(|s| super::truncate_chars(s, 512));
    let mut out = Map::new();
    out.insert("workerId".into(), json!(wid));
    for (k, v) in [
        ("label", str_at("label").or_else(|| str_at("title"))),
        ("provider", str_at("provider")),
        ("model", str_at("model")),
        ("role", str_at("role")),
        ("status", status.as_deref()),
        ("phase", phase.as_deref()),
        ("group", str_at("group").or_else(|| str_at("wakeGroupId"))),
        ("isolation", str_at("isolation")),
        ("error", err.as_deref()),
        (
            "sourceAction",
            source_action.or_else(|| non_empty(&e["sourceAction"])),
        ),
    ] {
        if let Some(s) = v {
            out.insert(k.into(), json!(s));
        }
    }
    if let Some(ds) = compact_diff_stat(&e["diffStat"])
        .or_else(|| l.and_then(|v| compact_diff_stat(&v["diffStat"])))
    {
        out.insert("diffStat".into(), ds);
    }
    out.insert("hasOutcome".into(), json!(has_outcome));
    Some(Value::Object(out))
}

fn extract_workers_from_json(obj: &Value, scope: &OrchCallScope) -> Vec<Value> {
    if obj["isError"] == true || obj["peer"] == true {
        return Vec::new();
    }
    let (mut out, mut by_id) = (Vec::new(), HashMap::new());
    if obj["completed"].is_array()
        || obj["waitingOnHuman"].is_array()
        || obj["stillRunning"].is_array()
    {
        for (key, bucket) in [
            ("completed", WorkerBucket::Completed),
            ("waitingOnHuman", WorkerBucket::WaitingOnHuman),
            ("stillRunning", WorkerBucket::StillRunning),
        ] {
            for entry in obj[key].as_array().into_iter().flatten() {
                if let Some(w) = compact_worker_from_json(entry, bucket, Some("wait"))
                    && scope.allows("wait", w["workerId"].as_str())
                {
                    push_or_merge(&mut out, &mut by_id, w);
                }
            }
        }
        return out;
    }
    let inferred = infer_json_action(obj);
    if inferred.is_some_and(|a| !is_evidence(a)) {
        return out;
    }
    let action = inferred.or_else(|| scope.single_evidence());
    if let Some(w) = compact_worker_from_json(obj, WorkerBucket::Single, action)
        && (!scope.restrict_to_actions
            || action.is_some_and(|a| scope.allows(a, w["workerId"].as_str())))
    {
        push_or_merge(&mut out, &mut by_id, w);
    }
    out
}

fn insert_prov_model(out: &mut Value, pm: &str) -> Option<()> {
    let (p, m) = pm.split_once('/')?;
    if !p.trim().is_empty() {
        out["provider"] = json!(p.trim());
    }
    if !m.trim().is_empty() && m.trim() != "default" {
        out["model"] = json!(m.trim());
    }
    Some(())
}

fn parse_active_wait(
    rest: &str,
    status: &str,
    phase: &str,
    scope: &OrchCallScope,
) -> Option<Value> {
    let before = rest
        .split_once(") needs approval:")
        .map(|(b, _)| b)
        .or_else(|| rest.trim_end().strip_suffix(')'))?;
    let (label, wid) = before.rsplit_once(" (")?;
    let (label, wid) = (label.trim(), wid.trim());
    (!label.is_empty() && is_cli_worker_id(wid) && scope.allows("wait", Some(wid))).then(|| {
        json!({"workerId": wid, "label": label, "status": status, "phase": phase, "sourceAction": "wait", "hasOutcome": false})
    })
}

fn parse_cli_line(line: &str, scope: &OrchCallScope) -> Option<Value> {
    if let Some(rest) = line.strip_prefix("Delegated worker ")
        && scope.allows("delegate", None)
    {
        let (wid, tail) = rest.split_once(" (")?;
        let wid = wid.trim();
        let mut parts = tail.split(')').next().unwrap_or(tail).split(',');
        let mut out = json!({"workerId": wid, "sourceAction": "delegate", "hasOutcome": false});
        if !is_cli_worker_id(wid) || insert_prov_model(&mut out, parts.next()?).is_none() {
            return None;
        }
        if let Some(iso) = parts
            .map(str::trim)
            .find_map(|p| p.strip_prefix("isolation="))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out["isolation"] = json!(iso);
        }
        return Some(out);
    }
    if let Some(rest) = line.strip_prefix("Sent to worker ") {
        let wid = rest.split_once(" (")?.0.trim();
        return (is_cli_worker_id(wid) && scope.allows("send", Some(wid)))
            .then(|| json!({"workerId": wid, "sourceAction": "send", "hasOutcome": false}));
    }
    if let Some(rest) = line.strip_prefix("Applied worker ") {
        let wid = rest.trim().split_whitespace().next()?;
        return (is_cli_worker_id(wid) && scope.allows("apply", Some(wid)))
            .then(|| json!({"workerId": wid, "sourceAction": "apply", "hasOutcome": false}));
    }
    if let Some(rest) = line.strip_prefix("Worker ") {
        let (wid, tail) = rest.split_once(" (")?;
        let wid = wid.trim();
        let (pm, st) = tail.split_once(") [")?;
        let status = st.strip_suffix(']')?.trim();
        let sl = status.to_ascii_lowercase();
        if !CLI_STATUSES.split(' ').any(|s| s == sl)
            || !is_cli_worker_id(wid)
            || !scope.allows("read", Some(wid))
        {
            return None;
        }
        let mut out = json!({"workerId": wid, "status": status, "sourceAction": "read", "hasOutcome": is_terminal_status(&sl)});
        insert_prov_model(&mut out, pm)?;
        return Some(out);
    }
    if let Some(rest) = line.strip_prefix("[waiting_human] ") {
        return parse_active_wait(rest, "waiting", "waiting_human", scope);
    }
    if let Some(rest) = line.strip_prefix("[running] ") {
        return parse_active_wait(rest, "running", "running", scope);
    }
    let (phase, after) = line.strip_prefix('[')?.split_once(']')?;
    let norm_phase = match phase.trim().to_ascii_lowercase().as_str() {
        "completed" | "idle" => "completed",
        "failed" | "error" => "failed",
        "interrupted" => "interrupted",
        "canceled" => "canceled",
        _ => return None,
    };
    let (left, wid) = after.strip_prefix(' ')?.trim().rsplit_once(" · ")?;
    let wid = wid.trim();
    let (label, provider) = left.trim().strip_suffix(')')?.rsplit_once(" (")?;
    let (label, provider) = (label.trim(), provider.trim());
    if label.is_empty()
        || !is_cli_worker_id(wid)
        || !scope.allows("wait", Some(wid))
        || provider.contains(['(', ')'])
        || provider.bytes().any(|b| b.is_ascii_whitespace())
    {
        return None;
    }
    let mut out = json!({"workerId": wid, "label": label, "phase": norm_phase, "sourceAction": "wait", "hasOutcome": true});
    if !provider.is_empty() {
        out["provider"] = json!(provider);
    }
    Some(out)
}

fn merge_worker(prev: &mut Map<String, Value>, next: &Map<String, Value>) {
    for k in "label provider model role group isolation diffStat".split(' ') {
        if let Some(v) = next.get(k) {
            prev.insert(k.into(), v.clone());
        }
    }
    let next_outcome = next.get("hasOutcome") == Some(&Value::Bool(true));
    if next_outcome || prev.get("sourceAction").and_then(Value::as_str) == Some("send") {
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
    if next_outcome {
        let next_is_err = matches!(
            next.get("phase").and_then(Value::as_str),
            Some("failed" | "error" | "interrupted")
        ) || matches!(
            next.get("status").and_then(Value::as_str),
            Some("failed" | "error" | "interrupted")
        );
        for k in ["status", "phase"] {
            if let Some(v) = next.get(k) {
                prev.insert(k.into(), v.clone());
            } else {
                prev.remove(k);
            }
        }
        if let Some(v) = next.get("error") {
            prev.insert("error".into(), v.clone());
        } else if !next_is_err {
            prev.remove("error");
        }
        prev.insert("hasOutcome".into(), json!(true));
    } else {
        if let Some(v) = next.get("error") {
            prev.insert("error".into(), v.clone());
        }
        for k in ["status", "phase"] {
            if !prev.contains_key(k)
                && let Some(v) = next.get(k)
            {
                prev.insert(k.into(), v.clone());
            }
        }
    }
}

fn push_or_merge(out: &mut Vec<Value>, by_id: &mut HashMap<String, usize>, worker: Value) {
    let Some(id) = worker["workerId"].as_str().map(str::to_owned) else {
        return;
    };
    if let Some(&idx) = by_id.get(&id) {
        if let (Some(prev), Some(next)) = (out[idx].as_object_mut(), worker.as_object()) {
            merge_worker(prev, next);
        }
    } else {
        by_id.insert(id, out.len());
        out.push(worker);
    }
}

fn apply_meta(worker: &mut Value, meta: &HashMap<&'static str, String>) {
    if let Some(obj) = worker.as_object_mut() {
        for (&k, v) in meta {
            obj.entry(k).or_insert_with(|| json!(v));
        }
    }
}

fn note_json_markers(obj: &Value, peer_ids: &mut HashSet<String>, saw_wait_buckets: &mut bool) {
    if obj["peer"] == true
        && let Some(id) = non_empty(&obj["workerId"]).or_else(|| non_empty(&obj["agent"]["id"]))
    {
        peer_ids.insert(id.into());
    }
    if obj["completed"].is_array()
        || obj["waitingOnHuman"].is_array()
        || obj["stillRunning"].is_array()
    {
        *saw_wait_buckets = true;
    }
}

fn extract_workers(scope: &OrchCallScope, status: &str, raw_output: &Value) -> Vec<Value> {
    let mut peer_ids = HashSet::new();
    let mut saw_wait_buckets = false;
    let mut out = if is_direct_json_obj(raw_output) {
        note_json_markers(raw_output, &mut peer_ids, &mut saw_wait_buckets);
        extract_workers_from_json(raw_output, scope)
    } else {
        let text = extract_text_output(raw_output);
        let (pieces, saw_unclosed) = split_stream_pieces(&text);
        let (mut acc, mut by_id) = (Vec::new(), HashMap::new());
        for piece in pieces {
            match piece {
                StreamPiece::Json(obj) => {
                    note_json_markers(&obj, &mut peer_ids, &mut saw_wait_buckets);
                    for w in extract_workers_from_json(&obj, scope) {
                        push_or_merge(&mut acc, &mut by_id, w);
                    }
                }
                StreamPiece::TextLine(line) => {
                    if let Some(w) = parse_cli_line(&line, scope) {
                        push_or_merge(&mut acc, &mut by_id, w);
                    }
                }
            }
        }
        if acc.is_empty() && saw_unclosed {
            acc = extract_truncated_json_workers(&text, scope);
        }
        acc
    };
    if out.len() == 1 && out[0]["sourceAction"] == "delegate" {
        apply_meta(&mut out[0], &scope.delegate_meta);
    }
    let allow_fallback =
        !saw_wait_buckets && !matches!(status, "canceled" | "cancelled" | "interrupted");
    if allow_fallback && out.is_empty() && !scope.fallback_ids.is_empty() {
        let mut by_id = HashMap::new();
        for (action, wid) in &scope.fallback_ids {
            if peer_ids.contains(wid) {
                continue;
            }
            let mut w = json!({"workerId": wid, "sourceAction": action, "hasOutcome": false});
            if scope.actions.len() == 1 {
                apply_meta(&mut w, &scope.delegate_meta);
            }
            push_or_merge(&mut out, &mut by_id, w);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::diff;

    fn mcp(name: &str, status: &str, input: Value, output: Value) -> Value {
        json!({"type":"tool_call","callId":"c1","name":name,"status":status,"detail":{"type":"unknown","input":input,"output":output}})
    }

    fn sh(status: &str, cmd: &str, output: Value) -> Value {
        json!({"type":"tool_call","callId":"c1","name":"shell","status":status,"detail":{"type":"shell","command":cmd,"output":output}})
    }

    #[test]
    fn enriches_all_sizes_fallbacks_non_evidence_errors_and_peer() {
        let running = enrich_item(&mcp(
            "aries_orch",
            "running",
            json!({"action":"wait","workerIds":["w1","$bad"]}),
            Value::Null,
        ));
        assert_eq!(running["detail"]["orchActions"], json!(["wait"]));
        assert_eq!(
            running["detail"]["orchWorkers"],
            json!([{"workerId":"w1","sourceAction":"wait","hasOutcome":false}])
        );

        let short_del = enrich_item(&mcp(
            "MCP Tool aries_orch",
            "completed",
            json!({"action":"spawn","to":"codex:gpt-5.4","label":"Fix","role":"reviewer","group":"g1"}),
            json!({"workerId":"w-s","isolation":"worktree"}),
        ));
        assert_eq!(short_del["detail"]["orchActions"], json!(["delegate"]));
        assert_eq!(
            short_del["detail"]["orchWorkers"],
            json!([{"workerId":"w-s","label":"Fix","provider":"codex","role":"reviewer","group":"g1","isolation":"worktree","sourceAction":"delegate","hasOutcome":false}])
        );

        for (item, want_actions) in [
            (
                mcp(
                    "aries_orch/aries_orch",
                    "completed",
                    json!({}),
                    json!({"workers":[{"workerId":"w"}]}),
                ),
                json!(["status"]),
            ),
            (
                mcp(
                    "mcp__aries_orch__aries_orch",
                    "completed",
                    json!({"action":"board","op":"list"}),
                    json!({"boardId":"b1","items":[]}),
                ),
                json!(["board_list"]),
            ),
            (
                mcp(
                    "aries_orch.aries_orch",
                    "failed",
                    json!({"action":"wait","workerId":"w1"}),
                    json!({"completed":[{"workerId":"w1","phase":"completed"}]}),
                ),
                json!(["wait"]),
            ),
        ] {
            let got = enrich_item(&item);
            assert_eq!(got["detail"]["orchActions"], want_actions);
            assert!(got["detail"].get("orchWorkers").is_none());
        }

        let err = enrich_item(&mcp(
            "aries_orch.aries_orch",
            "completed",
            json!({"action":"apply"}),
            json!({"isError":true,"content":[{"type":"text","text":"Applied worker w1"}]}),
        ));
        assert_eq!(
            (
                err["detail"]["orchActions"].clone(),
                err["detail"]["outputIsError"].clone()
            ),
            (json!(["apply"]), json!(true))
        );
        assert!(err["detail"].get("orchWorkers").is_none());

        let peer = enrich_item(&mcp(
            "aries_orch.aries_orch",
            "completed",
            json!({"action":"send","workerId":"p1"}),
            json!({"workerId":"p1","peer":true,"delivery":"dispatched"}),
        ));
        assert_eq!(
            (
                peer["detail"]["orchActions"].clone(),
                peer["detail"]["peer"].clone()
            ),
            (json!(["send"]), json!(true))
        );
        assert!(peer["detail"].get("orchWorkers").is_none());

        let cat = sh(
            "completed",
            "cat fixture.json",
            json!(json!({"isError":true,"peer":true}).to_string()),
        );
        assert_eq!(enrich_item(&cat), cat);
    }

    #[test]
    fn normalizes_wait_buckets_read_json_and_ignores_inbox() {
        let wait_text = format!(
            "{}\n\n[Aries Inbox · 1 completed result(s) waiting for you]\n- w-inbox",
            serde_json::to_string_pretty(&json!({
                "completed": [
                    {"workerId":"w-ok","label":"Review","provider":"codex","model":"gpt-5.4","role":"reviewer","status":"idle","phase":"idle","isolation":"worktree","lastReply":"x".repeat(3000),"diffStat":{"additions":9,"deletions":2,"files":["a.rs"]}},
                    {"workerId":"w-fail","provider":"claude","status":"error","phase":"failed","lastFailure":{"detail":"cargo test failed"}},
                    {"workerId":"w-int","provider":"codex","status":"idle","phase":"interrupted","lastFailure":{"reason":"timeout"}}
                ],
                "waitingOnHuman": [{"workerId":"w-wait","label":"Deploy","status":"error","phase":"failed","tools":["shell"]}],
                "stillRunning": [{"workerId":"w-run","label":"Docs","status":"idle","activity":{"toolCallCount":3}}],
                "pendingInbox": [{"workerId":"w-inbox"}]
            })).unwrap()
        );
        let waited = enrich_item(&mcp(
            "aries_orch.aries_orch",
            "completed",
            json!({"action":"wait"}),
            json!({"content":[{"type":"text","text":wait_text}]}),
        ));
        assert_eq!(
            waited["detail"]["orchWorkers"],
            json!([
                {"workerId":"w-ok","label":"Review","provider":"codex","model":"gpt-5.4","role":"reviewer","status":"idle","phase":"completed","isolation":"worktree","diffStat":{"additions":9,"deletions":2,"files":["a.rs"]},"sourceAction":"wait","hasOutcome":true},
                {"workerId":"w-fail","provider":"claude","status":"error","phase":"failed","error":"cargo test failed","sourceAction":"wait","hasOutcome":true},
                {"workerId":"w-int","provider":"codex","status":"idle","phase":"interrupted","error":"timeout","sourceAction":"wait","hasOutcome":true},
                {"workerId":"w-wait","label":"Deploy","status":"waiting","phase":"waiting_human","sourceAction":"wait","hasOutcome":false},
                {"workerId":"w-run","label":"Docs","status":"running","phase":"running","sourceAction":"wait","hasOutcome":false}
            ])
        );

        let read = enrich_item(&mcp(
            "mcp__aries_orch__aries_orch",
            "completed",
            json!({"action":"read","workerId":"w-r"}),
            json!({"workerId":"w-r","provider":"claude","model":"claude-opus-4-6","status":"idle","phase":"completed","lineage":{"label":"Sec","role":"reviewer","wakeGroupId":"g1","isolation":"worktree"},"lastReply":"big","messages":[],"patch":"big"}),
        ));
        assert_eq!(
            read["detail"]["orchWorkers"],
            json!([{"workerId":"w-r","label":"Sec","provider":"claude","model":"claude-opus-4-6","role":"reviewer","status":"idle","phase":"completed","group":"g1","isolation":"worktree","sourceAction":"read","hasOutcome":true}])
        );
    }

    #[test]
    fn parses_shell_wrappers_flags_chained_mixed_streams_and_60kb_preclip() {
        let w_out = "[completed] Done (codex) · w1\n";
        let d_out = "Delegated worker w2 (claude / claude-opus-4-6, isolation=worktree)\n";
        for (cmd, out, acts, wid) in [
            (
                r#"/bin/zsh -lc "aries worker wait w1""#,
                w_out,
                json!(["wait"]),
                Some("w1"),
            ),
            (
                "cat <<'EOF' | aries delegate --to codex --label L\nhi\nEOF",
                d_out,
                json!(["delegate"]),
                Some("w2"),
            ),
            (
                "aries worker \\\n wait w1",
                w_out,
                json!(["wait"]),
                Some("w1"),
            ),
            ("aries delegate --list", d_out, json!(["targets"]), None),
            ("aries delegate --help", d_out, json!(["help"]), None),
            (
                "aries worker status && aries worker wait w1",
                w_out,
                json!(["status", "wait"]),
                Some("w1"),
            ),
            (
                r#"aries delegate --exclude codex --to claude "hi""#,
                d_out,
                json!(["delegate"]),
                Some("w2"),
            ),
            (
                "aries worker wait w1 1> /dev/null",
                w_out,
                json!(["wait"]),
                Some("w1"),
            ),
            (
                "aries worker wait \"$wid\"",
                w_out,
                json!(["wait"]),
                Some("w1"),
            ),
        ] {
            let got = enrich_item(&sh("completed", cmd, json!(out)));
            assert_eq!(got["detail"]["orchActions"], acts, "{cmd}");
            assert_eq!(
                got["detail"]["orchWorkers"][0]["workerId"].as_str(),
                wid,
                "{cmd}"
            );
        }

        let dyn_run = enrich_item(&sh("running", "aries worker wait \"$wid\"", Value::Null));
        assert_eq!(dyn_run["detail"]["orchActions"], json!(["wait"]));
        assert!(dyn_run["detail"].get("orchWorkers").is_none());

        let chained_reads = enrich_item(&sh(
            "completed",
            "aries worker read w1 && aries worker read w2",
            json!(
                "Worker w1 (codex / gpt-5.4) [idle]\n[failed] Fake (codex) · w3\nWorker w9 (codex / gpt-5.4) [error]\nWorker w1 (codex / gpt-5.4) [bogus]\nWorker w2 (claude / default) [error]\n"
            ),
        ));
        assert_eq!(
            chained_reads["detail"]["orchWorkers"],
            json!([
                {"workerId":"w1","provider":"codex","model":"gpt-5.4","status":"idle","sourceAction":"read","hasOutcome":false},
                {"workerId":"w2","provider":"claude","status":"error","sourceAction":"read","hasOutcome":true}
            ])
        );

        let mixed = enrich_item(&sh(
            "completed",
            "aries worker send w1 \"Go\" && aries worker wait w1 w2 --json",
            json!(format!(
                "Sent to worker w1 (dispatched)\nNext: wait\n{}\n",
                json!({"completed":[{"workerId":"w1","label":"Build","provider":"codex","phase":"failed","lastFailure":{"detail":"exit 1"}},{"workerId":"w2","label":"Test","provider":"claude","phase":"completed"}],"waitingOnHuman":[],"stillRunning":[]})
            )),
        ));
        assert_eq!(mixed["detail"]["orchActions"], json!(["send", "wait"]));
        assert_eq!(
            mixed["detail"]["orchWorkers"],
            json!([
                {"workerId":"w1","label":"Build","provider":"codex","phase":"failed","error":"exit 1","sourceAction":"wait","hasOutcome":true},
                {"workerId":"w2","label":"Test","provider":"claude","phase":"completed","sourceAction":"wait","hasOutcome":true}
            ])
        );

        let status_wait = enrich_item(&sh(
            "completed",
            "aries worker status --json && aries worker wait w1",
            json!(
                "{\"workers\":[{\"workerId\":\"w-other\"}]}\n[idle] Settled (codex) · w1\n[completed] Bad (codex extra) · w1\n[failed] Fake (codex) · w2\n"
            ),
        ));
        assert_eq!(
            status_wait["detail"]["orchWorkers"],
            json!([{"workerId":"w1","label":"Settled","provider":"codex","phase":"completed","sourceAction":"wait","hasOutcome":true}])
        );

        let multi_del = enrich_item(&sh(
            "completed",
            "aries delegate --to codex --json \"A\" && aries delegate --to claude --json \"B\"",
            json!(format!(
                "{}\n{}\n",
                json!({"workerId":"w-a","isolation":"worktree"}),
                json!({"workerId":"w-b","isolation":"worktree"})
            )),
        ));
        assert_eq!(
            multi_del["detail"]["orchWorkers"],
            json!([{"workerId":"w-a","isolation":"worktree","sourceAction":"delegate","hasOutcome":false},{"workerId":"w-b","isolation":"worktree","sourceAction":"delegate","hasOutcome":false}])
        );

        let read_send_wait = enrich_item(&sh(
            "completed",
            "aries worker read w1 --json && aries worker send w1 \"hi\" && aries worker wait w1",
            json!(format!(
                "{}\nSent to worker w1 (dispatched)\n[completed] Build (codex) · w1\n",
                json!({"workerId":"w1","provider":"codex","model":"gpt-5.4","status":"error","phase":"failed","lastFailure":{"detail":"old boom"},"messages":[]})
            )),
        ));
        assert_eq!(
            read_send_wait["detail"]["orchActions"],
            json!(["read", "send", "wait"])
        );
        assert_eq!(
            read_send_wait["detail"]["orchWorkers"],
            json!([{"workerId":"w1","label":"Build","provider":"codex","model":"gpt-5.4","phase":"completed","sourceAction":"wait","hasOutcome":true}])
        );

        let chained_running = enrich_item(&sh(
            "running",
            "aries delegate --to codex --label NewTask \"hi\" && aries worker wait w-prev",
            Value::Null,
        ));
        assert_eq!(
            chained_running["detail"]["orchWorkers"],
            json!([{"workerId":"w-prev","sourceAction":"wait","hasOutcome":false}])
        );

        let peer_wait_60k = crate::provider::tool(
            "c-60k-pw",
            "shell",
            "completed",
            json!({"type":"shell","command":"aries worker send peer-1 --json \"hi\" && aries worker wait w1","output":format!("{}\n[completed] Build (codex) · w1\n{}\n", json!({"workerId":"peer-1","peer":true,"delivery":"dispatched"}), "x".repeat(diff::KEPT + 5000))}),
            None,
        );
        assert_eq!(
            peer_wait_60k["detail"]["orchActions"],
            json!(["send", "wait"])
        );
        assert!(peer_wait_60k["detail"].get("peer").is_none());
        assert_eq!(
            peer_wait_60k["detail"]["orchWorkers"],
            json!([{"workerId":"w1","label":"Build","provider":"codex","phase":"completed","sourceAction":"wait","hasOutcome":true}])
        );

        let single_peer_60k = crate::provider::tool(
            "c-60k-peer",
            "shell",
            "completed",
            json!({"type":"shell","command":"aries worker send peer-1 --json \"hi\"","output":format!("{}\n", json!({"workerId":"peer-1","peer":true,"pendingInbox":[{"s":"p".repeat(diff::KEPT + 5000)}]}))}),
            None,
        );
        assert_eq!(
            (
                single_peer_60k["detail"]["orchActions"].clone(),
                single_peer_60k["detail"]["peer"].clone()
            ),
            (json!(["send"]), json!(true))
        );
        assert!(single_peer_60k["detail"].get("orchWorkers").is_none());
    }

    #[test]
    fn handles_utf8_names_backfill_truncated_json_error_merge_and_meta() {
        let utf8_shell = json!({
            "type": "tool_call",
            "callId": "c-zh",
            "name": "echo 中文",
            "status": "completed",
            "detail": {"type": "shell", "command": "echo 中文", "output": "中文"}
        });
        assert_eq!(enrich_item(&utf8_shell), utf8_shell);

        let legacy_pre_actions = json!({
            "type": "tool_call",
            "callId": "c-5783",
            "name": "shell",
            "status": "completed",
            "detail": {
                "type": "shell",
                "command": "/bin/zsh -lc 'aries worker wait w1'",
                "output": "clipped...",
                "orchWorkers": [{"workerId": "w1", "phase": "completed", "hasOutcome": true}]
            }
        });
        let backfilled = enrich_item(&legacy_pre_actions);
        assert_eq!(backfilled["detail"]["orchActions"], json!(["wait"]));
        assert_eq!(
            backfilled["detail"]["orchWorkers"],
            json!([{"workerId": "w1", "phase": "completed", "hasOutcome": true}])
        );

        let truncated_legacy = enrich_item(&mcp(
            "aries_orch",
            "completed",
            json!({"action": "wait"}),
            json!(
                "{\"completed\":[{\"workerId\":\"w-old\",\"phase\":\"failed\",\"lastReply\":\"x\",\"pendingInbox\":[{\"workerId\":\"w-inbox\"}]"
            ),
        ));
        assert_eq!(
            truncated_legacy["detail"]["orchWorkers"],
            json!([{"workerId": "w-old", "sourceAction": "wait", "hasOutcome": false}])
        );

        let keep_err = enrich_item(&sh(
            "completed",
            "aries worker read w1 --json && aries worker wait w1",
            json!(format!(
                "{}\n[failed] Build (codex) · w1\n",
                json!({"workerId":"w1","provider":"codex","status":"error","phase":"failed","lastFailure":{"detail":"cargo test failed"},"messages":[]})
            )),
        ));
        assert_eq!(
            keep_err["detail"]["orchWorkers"],
            json!([{"workerId":"w1","label":"Build","provider":"codex","phase":"failed","error":"cargo test failed","sourceAction":"wait","hasOutcome":true}])
        );

        let diff_meta = enrich_item(&sh(
            "completed",
            "/bin/zsh -lc 'aries worker diff --home /tmp w-55'",
            json!(""),
        ));
        assert_eq!(diff_meta["detail"]["orchActions"], json!(["diff"]));
        assert_eq!(diff_meta["detail"]["orchMeta"], json!({"workerId": "w-55"}));

        let board_meta = enrich_item(&sh(
            "completed",
            "aries board publish --title \"Design\"",
            json!(""),
        ));
        assert_eq!(
            board_meta["detail"]["orchMeta"],
            json!({"op": "publish", "title": "Design"})
        );

        let unclosed_many = format!(
            "{}{{\"workerId\":\"w-tail\",\"phase\":\"completed\"}}",
            "{\n".repeat(4000)
        );
        let linear = enrich_item(&mcp(
            "aries_orch",
            "completed",
            json!({"action": "read"}),
            json!(unclosed_many),
        ));
        assert_eq!(
            linear["detail"]["orchWorkers"][0]["workerId"],
            json!("w-tail")
        );

        let balanced_invalid = format!("{}{}", "{\n".repeat(4000), "}\n".repeat(4000));
        let linear_invalid = enrich_item(&mcp(
            "aries_orch",
            "completed",
            json!({"action": "read"}),
            json!(balanced_invalid),
        ));
        assert!(linear_invalid["detail"].get("orchWorkers").is_none());

        for prefix in ["", "  "] {
            let multiline_truncated = enrich_item(&mcp(
                "aries_orch",
                "completed",
                json!({"action": "wait"}),
                json!(format!(
                    "{prefix}{{\n{prefix}  \"completed\": [\n{prefix}    {{\"workerId\":\"w1\",\"phase\":\"failed\",\"isolation\":\"worktree\"}}\n{prefix}  ],\n{prefix}  \"pendingInbox\": [\n{prefix}    {{\"workerId\":\"w-inbox\",\"status\":\"error\"}}\n{prefix}  ],\n{prefix}  \"stillRunning\": [\n{prefix}    {{\"workerId\":\"w2\",\"label\":\"…"
                )),
            ));
            assert_eq!(
                multiline_truncated["detail"]["orchWorkers"],
                json!([
                    {"workerId": "w1", "sourceAction": "wait", "hasOutcome": false},
                    {"workerId": "w2", "sourceAction": "wait", "hasOutcome": false}
                ])
            );
        }

        let unclosed_reply_then_w2 = enrich_item(&sh(
            "completed",
            "aries worker wait w1 w2",
            json!(
                "[completed] Build (codex) · w1\n{\"example\":\"unfinished\n[failed] Test (claude) · w2\n"
            ),
        ));
        assert_eq!(
            unclosed_reply_then_w2["detail"]["orchWorkers"],
            json!([
                {"workerId": "w1", "label": "Build", "provider": "codex", "phase": "completed", "sourceAction": "wait", "hasOutcome": true},
                {"workerId": "w2", "label": "Test", "provider": "claude", "phase": "failed", "sourceAction": "wait", "hasOutcome": true}
            ])
        );

        let canceled_wait = enrich_item(&sh("canceled", "aries worker wait w1", Value::Null));
        assert_eq!(canceled_wait["detail"]["orchActions"], json!(["wait"]));
        assert!(canceled_wait["detail"].get("orchWorkers").is_none());

        let peer_empty_wait = enrich_item(&sh(
            "completed",
            "aries worker send peer-1 --json \"hi\" && aries worker wait --json",
            json!(format!(
                "{}\n{}\n",
                json!({"workerId":"peer-1","peer":true,"delivery":"dispatched"}),
                json!({"completed":[],"waitingOnHuman":[],"stillRunning":[],"timedOut":true})
            )),
        ));
        assert_eq!(
            peer_empty_wait["detail"]["orchActions"],
            json!(["send", "wait"])
        );
        assert!(peer_empty_wait["detail"].get("orchWorkers").is_none());
    }
}
