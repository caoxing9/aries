use super::super::{Emit, Event};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) struct ToolTracker {
    pub(super) calls: HashMap<String, Value>,
    pub(super) child_calls: HashMap<String, Value>,
    pub(super) call_order: Vec<String>,
    pub(super) background: Vec<String>,
    pub(super) background_sent: Value,
    pub(super) pending_question_call: Option<String>,
}

impl ToolTracker {
    pub(super) fn new() -> Self {
        Self {
            calls: HashMap::new(),
            child_calls: HashMap::new(),
            call_order: Vec::new(),
            background: Vec::new(),
            background_sent: json!([]),
            pending_question_call: None,
        }
    }

    pub(super) fn clear_on_close(&mut self, emit: &mut Emit) {
        self.calls.clear();
        self.child_calls.clear();
        self.call_order.clear();
        self.clear_background(emit);
        self.pending_question_call = None;
    }

    pub(super) fn emit_background(&mut self, emit: &mut Emit) {
        let list = Value::Array(
            self.background
                .iter()
                .filter_map(|id| self.calls.get(id).map(|call| background_entry(id, call)))
                .collect(),
        );
        if list == self.background_sent {
            return;
        }
        self.background_sent = list.clone();
        emit(Event::Background(list));
    }

    pub(super) fn track_background(&mut self, id: &str, emit: &mut Emit) {
        if !self.background.iter().any(|existing| existing == id) {
            self.background.push(id.to_owned());
        }
        self.emit_background(emit);
    }

    pub(super) fn untrack_background(&mut self, id: &str, emit: &mut Emit) {
        let before = self.background.len();
        self.background.retain(|existing| existing != id);
        if self.background.len() != before {
            self.emit_background(emit);
        }
    }

    pub(super) fn clear_background(&mut self, emit: &mut Emit) {
        self.background.clear();
        self.emit_background(emit);
    }

    pub(super) fn promote_running_background(&mut self, include_pending: bool, emit: &mut Emit) {
        let mut added = false;
        for id in &self.call_order {
            if self.background.iter().any(|existing| existing == id) {
                continue;
            }
            let Some(call) = self.calls.get(id) else {
                continue;
            };
            if !is_background_candidate(call) {
                continue;
            }
            let status = call["status"].as_str();
            let active = if include_pending {
                !is_terminal_call_status(status)
            } else {
                status == Some("in_progress")
            };
            if active {
                self.background.push(id.clone());
                added = true;
            }
        }
        if added {
            self.emit_background(emit);
        }
    }

    pub(super) fn has_foreground_active_call(&self) -> bool {
        self.call_order.iter().any(|id| {
            if self.background.iter().any(|bg| bg == id) {
                return false;
            }
            self.calls
                .get(id)
                .is_some_and(|call| !is_terminal_call_status(call["status"].as_str()))
        })
    }

    pub(super) fn has_background(&self) -> bool {
        !self.background.is_empty()
    }

    pub(super) fn clear_call_order(&mut self) {
        self.call_order.clear();
    }
}

pub(super) fn todo_item(text: &Value, status: Option<&str>) -> Value {
    let completed = matches!(status, Some("done" | "completed"));
    let status = match status {
        Some("done" | "completed") => "completed",
        Some("in_progress" | "inProgress") => "in_progress",
        Some(other) => other,
        None => "pending",
    };
    json!({"text": text, "completed": completed, "status": status})
}

pub(super) fn is_terminal_call_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("completed" | "failed" | "cancelled" | "canceled")
    )
}

pub(super) fn is_schedule_call(call: &Value) -> bool {
    let title = call["title"].as_str().unwrap_or_default().trim();
    matches!(title, "Run schedule" | "Running schedule" | "schedule")
        || title.ends_with(":schedule")
}

pub(super) fn is_daemon_execute(call: &Value) -> bool {
    call["kind"] == "execute"
        && (call["rawInput"]["IsDaemon"] == true
            || call["rawInput"]["is_daemon"] == true
            || call["rawInput"]["isDaemon"] == true)
}

pub(super) fn is_background_candidate(call: &Value) -> bool {
    call["kind"] == "execute" || is_schedule_call(call)
}

pub(super) fn call_mentions_background_task(call: &Value) -> bool {
    call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["content"]["text"].as_str())
        .any(|text| text.contains("Tool is running as a background task"))
}

pub(super) fn background_entry(id: &str, call: &Value) -> Value {
    let input = &call["rawInput"];
    let title = call["title"].as_str().unwrap_or_default().trim();
    if is_schedule_call(call) {
        let prompt = input["Prompt"]
            .as_str()
            .or_else(|| input["prompt"].as_str())
            .map(|s| s.lines().next().unwrap_or_default().trim())
            .filter(|s| !s.is_empty());
        let description = prompt.unwrap_or(if title.is_empty() { "Schedule" } else { title });
        return json!({
            "id": id,
            "kind": "schedule",
            "description": description,
            "canStop": false,
        });
    }
    let command = input["command"]
        .as_str()
        .or_else(|| input["CommandLine"].as_str())
        .or_else(|| input["command_line"].as_str())
        .or_else(|| input["commandLine"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| (!title.is_empty()).then_some(title));
    let summary = input["toolSummary"]
        .as_str()
        .or_else(|| input["description"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let description = summary.or(command).unwrap_or("Command");
    let mut item = json!({
        "id": id,
        "kind": "local_bash",
        "description": description,
        "canStop": false,
    });
    if let Some(cmd) = command {
        item["command"] = json!(cmd);
    }
    item
}

pub(super) fn handle_run_workflow(id: &str, call: &Value) -> Value {
    let input = &call["rawInput"];
    let status = call_status(call);
    let output = call_output_text(call);
    let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
    let description = input["Description"]
        .as_str()
        .or_else(|| input["description"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            call["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.ends_with("run_workflow"))
        })
        .unwrap_or("Workflow");
    let script_path = input["ScriptPath"]
        .as_str()
        .or_else(|| input["scriptPath"].as_str())
        .or_else(|| input["script_path"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cwd = input["Cwd"]
        .as_str()
        .or_else(|| input["cwd"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut detail = json!({
        "type": "workflow",
        "description": description,
    });
    if let Some(path) = script_path {
        detail["scriptPath"] = json!(path);
    }
    if let Some(dir) = cwd {
        detail["cwd"] = json!(dir);
    }
    if !output.is_empty() {
        detail["output"] = json!(output);
    }
    super::super::tool(id, "Workflow", status, detail, err)
}

pub(super) fn call_output_text(call: &Value) -> String {
    let mut parts: Vec<String> = call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["content"]["text"].as_str().map(str::to_owned))
        .collect();
    if parts.is_empty() {
        match &call["rawOutput"] {
            Value::String(s) if !s.is_empty() => parts.push(s.clone()),
            other if !other.is_null() => parts.push(other.to_string()),
            _ => {}
        }
    }
    parts.join("\n")
}

pub(super) fn call_status(call: &Value) -> &'static str {
    match call["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled" | "canceled") => "canceled",
        _ => "running",
    }
}

pub(super) fn first_line_trimmed(s: &str, max_chars: usize) -> String {
    let line = s
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or_default()
        .trim();
    if line.chars().count() <= max_chars {
        line.to_owned()
    } else {
        let mut out: String = line.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}
