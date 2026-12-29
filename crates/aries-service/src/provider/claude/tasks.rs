use super::super::{Emit, Event};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) struct Task {
    id: Option<String>,
    call: String,
    subject: String,
    active: Option<String>,
    status: String,
}

pub(super) struct TaskTracker {
    tasks: Vec<Task>,
    agents: HashSet<String>,
    background: HashSet<String>,
    working: bool,
    commands: HashMap<String, String>,
    listed: Vec<Value>,
}

impl TaskTracker {
    pub(super) fn new() -> Self {
        Self {
            tasks: Vec::new(),
            agents: HashSet::new(),
            background: HashSet::new(),
            working: false,
            commands: HashMap::new(),
            listed: Vec::new(),
        }
    }

    pub(super) fn clear_on_close(&mut self, emit: &mut Emit) {
        self.agents.clear();
        self.background.clear();
        self.commands.clear();
        self.listed.clear();
        if std::mem::take(&mut self.working) {
            emit(Event::Background(json!([])));
        }
    }

    pub(super) fn has_background(&self) -> bool {
        self.working || !self.background.is_empty()
    }

    pub(super) fn task_called(&mut self, call: &str, name: &str, input: &Value) -> Option<Value> {
        let text = |k: &str| {
            input[k]
                .as_str()
                .map(str::to_owned)
                .filter(|s| !s.trim().is_empty())
        };
        if name == "TaskCreate" {
            if !self.tasks.is_empty() && self.tasks.iter().all(|t| t.status == "completed") {
                self.tasks.clear();
            }
            self.tasks.push(Task {
                id: None,
                call: call.to_owned(),
                subject: text("subject").unwrap_or_default(),
                active: text("activeForm"),
                status: "pending".to_owned(),
            });
        } else {
            let id = match &input["taskId"] {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => return None,
            };
            let at = self
                .tasks
                .iter()
                .position(|t| t.id.as_deref() == Some(&id))?;
            if let Some(status) = text("status") {
                if status == "deleted" {
                    self.tasks.remove(at);
                } else {
                    self.tasks[at].status = status;
                }
            }
            if let Some(task) = self
                .tasks
                .get_mut(at)
                .filter(|_| input["status"] != "deleted")
            {
                if let Some(subject) = text("subject") {
                    task.subject = subject;
                }
                if let Some(active) = text("activeForm") {
                    task.active = Some(active);
                }
            }
        }
        let items: Vec<_> = self
            .tasks
            .iter()
            .map(|t| {
                json!({
                    "text": t.subject,
                    "status": t.status,
                    "completed": t.status == "completed",
                    "activeForm": t.active,
                })
            })
            .collect();
        Some(json!({"type":"todo","items":items,"tasks":true}))
    }

    pub(super) fn task_created(&mut self, call: &str, text: &str, failed: bool) {
        let Some(at) = self.tasks.iter().position(|t| t.call == call) else {
            return;
        };
        if failed {
            self.tasks.remove(at);
            return;
        }
        self.tasks[at].id = text
            .split_once('#')
            .map(|(_, rest)| {
                rest.chars()
                    .take_while(char::is_ascii_digit)
                    .collect::<String>()
            })
            .filter(|n| !n.is_empty());
    }

    pub(super) fn register_agent(&mut self, id: &str, input: &Value, emit: &mut Emit) {
        self.agents.insert(id.to_owned());
        emit(Event::Subagent(json!({
            "id": id,
            "status": "running",
            "title": input["description"],
            "subtitle": input["subagent_type"],
        })));
    }

    pub(super) fn finish_agent(&self, id: &str, failed: bool, status: &Value, emit: &mut Emit) {
        if self.agents.contains(id) && (failed || !self.background.contains(id)) {
            emit(Event::Subagent(json!({"id": id, "status": status})));
        }
    }

    pub(super) fn handle_task_started(&mut self, event: &Value, emit: &mut Emit) {
        if let Some(id) = event["tool_use_id"]
            .as_str()
            .filter(|id| self.agents.contains(*id))
        {
            let stop = (event["is_backgrounded"] == true).then(|| event["task_id"].clone());
            if stop.is_some() {
                self.background.insert(id.to_owned());
            }
            emit(Event::Subagent(json!({
                "id": id,
                "status": "running",
                "title": event["description"],
                "subtitle": event["subagent_type"],
                "stopToken": stop,
            })));
        }
    }

    pub(super) fn handle_task_notification(&mut self, event: &Value, emit: &mut Emit) {
        if let Some(id) = event["tool_use_id"]
            .as_str()
            .filter(|id| self.agents.contains(*id))
        {
            self.background.remove(id);
            let status = match event["status"].as_str() {
                Some("failed") => "failed",
                Some("stopped" | "killed") => "canceled",
                _ => "completed",
            };
            emit(Event::Subagent(json!({"id": id, "status": status})));
        }
    }

    pub(super) fn set_listed_background(&mut self, tasks: Vec<Value>, emit: &mut Emit) {
        self.listed = tasks;
        self.background_listed(emit);
    }

    pub(super) fn record_background_command(
        &mut self,
        text: &str,
        result: &Value,
        command: &str,
        emit: &mut Emit,
    ) {
        if let Some(id) = Self::background_id(text, result) {
            self.commands.insert(id.clone(), command.to_owned());
            if self
                .listed
                .iter()
                .any(|task| task["task_id"] == id.as_str())
            {
                self.background_listed(emit);
            }
        }
    }

    pub(super) fn background_listed(&mut self, emit: &mut Emit) {
        let tasks: Vec<Value> = self
            .listed
            .iter()
            .filter(|task| task["task_type"] != "local_agent")
            .filter_map(|task| {
                let id = task["task_id"].as_str()?;
                let command = task["command"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| self.commands.get(id).cloned());
                Some(json!({
                    "id": id,
                    "kind": task["task_type"],
                    "description": task["description"],
                    "command": command,
                }))
            })
            .collect();
        self.working = !tasks.is_empty();
        emit(Event::Background(json!(tasks)));
    }

    pub(super) fn background_id(text: &str, result: &Value) -> Option<String> {
        if let Some(id) = result["backgroundTaskId"].as_str() {
            return Some(id.to_owned());
        }
        let after = text.split("with ID: ").nth(1)?;
        let id: String = after
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        (!id.is_empty()).then_some(id)
    }
}
