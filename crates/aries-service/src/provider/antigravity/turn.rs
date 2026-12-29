use super::super::{Emit, Event, FailureKind, Outcome};
use super::catalog::Choice;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;

pub(super) struct TurnState {
    pub(super) busy: bool,
    pub(super) detached: bool,
    pub(super) detached_idle: Option<Instant>,
    pub(super) stopping: bool,
    pub(super) stop_by: Option<Instant>,
    pub(super) outcome: Outcome,
    pub(super) prompts: usize,
    pub(super) last_todo: Option<Value>,
    pub(super) pending_warning: Option<String>,
    pub(super) message: Option<String>,
    pub(super) spoke: bool,
    pub(super) fresh: bool,
}

impl TurnState {
    pub(super) fn new() -> Self {
        Self {
            busy: false,
            detached: false,
            detached_idle: None,
            stopping: false,
            stop_by: None,
            outcome: Outcome::Completed,
            prompts: 0,
            last_todo: None,
            pending_warning: None,
            message: None,
            spoke: false,
            fresh: false,
        }
    }

    pub(super) fn item(&self, emit: &mut Emit, item: Value) {
        emit(Event::Item(item));
    }

    pub(super) fn todo(&mut self, emit: &mut Emit, items: Vec<Value>) {
        let items = Value::Array(items);
        if self.last_todo.as_ref() == Some(&items) {
            return;
        }
        self.last_todo = Some(items.clone());
        self.item(emit, json!({"type":"todo","items":items,"tasks":true}));
    }

    pub(super) fn reply(&mut self, emit: &mut Emit, text: &str) {
        if self.fresh && self.spoke {
            self.item(emit, json!({"type":"assistant_message","text":"\n\n"}));
        }
        self.fresh = false;
        self.spoke = true;
        self.item(emit, json!({"type":"assistant_message","text":text}));
    }

    pub(super) fn flush_pending_warning(&mut self, emit: &mut Emit) {
        if let Some(text) = self.pending_warning.take() {
            self.reply(emit, &text);
        }
    }

    pub(super) fn resolve_pending_warning(&mut self, emit: &mut Emit) {
        let Some(text) = self.pending_warning.take() else {
            return;
        };
        if !self.stopping
            && matches!(self.outcome, Outcome::Completed)
            && let Some(err) = super::super::synthetic_network_warning(&text)
        {
            self.outcome = Outcome::failed_with(FailureKind::TransientNetwork, err);
            return;
        }
        self.reply(emit, &text);
    }

    pub(super) fn wake_if_detached(&mut self, ready: bool, emit: &mut Emit) {
        if ready && !self.busy && self.prompts == 0 {
            self.begin(emit);
            self.detached = true;
        }
    }

    pub(super) fn schedule_detached_idle(
        &mut self,
        asks_empty: bool,
        has_foreground_call: bool,
        wait: Duration,
    ) {
        if !self.detached || !self.busy || self.prompts > 0 {
            return;
        }
        if !asks_empty || has_foreground_call {
            self.detached_idle = None;
        } else {
            self.detached_idle = Some(Instant::now() + wait);
        }
    }

    pub(super) fn begin(&mut self, emit: &mut Emit) {
        self.busy = true;
        self.detached = false;
        self.detached_idle = None;
        self.stopping = false;
        self.outcome = Outcome::Completed;
        self.message = None;
        self.last_todo = None;
        self.pending_warning = None;
        emit(Event::Busy);
    }

    pub(super) fn reset_on_close(&mut self) {
        self.detached = false;
        self.detached_idle = None;
        self.last_todo = None;
        self.pending_warning = None;
        self.prompts = 0;
        self.stop_by = None;
    }
}

pub(super) struct SessionChoices {
    pub(super) ready: bool,
    pub(super) choices_pending: bool,
    pub(super) modes: Vec<String>,
    pub(super) model: Option<Choice>,
    pub(super) thinking: Option<Choice>,
    pub(super) mode: Option<Choice>,
    pub(super) agent_mode: String,
    pub(super) pending_context_prefix: Option<String>,
}

impl SessionChoices {
    pub(super) fn new() -> Self {
        Self {
            ready: false,
            choices_pending: false,
            modes: Vec::new(),
            model: None,
            thinking: None,
            mode: None,
            agent_mode: String::new(),
            pending_context_prefix: None,
        }
    }

    pub(super) fn reset_on_close(&mut self) {
        self.ready = false;
        self.choices_pending = false;
        self.model = None;
        self.thinking = None;
    }
}

pub(super) fn agent_mode(mode: &str, offered: &[String]) -> String {
    let has = |id: &str| offered.iter().any(|offered| offered == id);
    match mode {
        "plan" if has("plan") => "plan".to_owned(),
        "plan" if has("architect") => "architect".to_owned(),
        "auto" if has("auto") => "auto".to_owned(),
        _ => "default".to_owned(),
    }
}

pub(super) fn host_mode_for_agent_update(
    current_host_mode: &str,
    new_agent_mode: &str,
    offered: &[String],
) -> Option<String> {
    if agent_mode(current_host_mode, offered) == new_agent_mode {
        return None;
    }
    let mapped = match new_agent_mode {
        "plan" | "architect" => "plan",
        "auto" => "auto",
        "default" => "default",
        "acceptEdits" => "acceptEdits",
        "bypassPermissions" => "bypassPermissions",
        _ => return None,
    };
    (mapped != current_host_mode).then(|| mapped.to_owned())
}

pub(super) fn session_open_params(
    mut params: Value,
    append_prompt: Option<&str>,
    additional_directories: &[String],
) -> Value {
    if let Some(text) = append_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        params["_meta"]["antigravity"]["systemPrompt"]["append"] = json!(text);
    }
    let dirs: Vec<&str> = additional_directories
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if !dirs.is_empty() {
        params["additionalDirectories"] = json!(dirs);
    }
    params
}

pub(super) fn fallback_prompt_prefix(
    supports_append_prompt: bool,
    append_system_prompt: Option<&str>,
    fallback_context: Option<&str>,
) -> Option<String> {
    if supports_append_prompt {
        None
    } else {
        super::super::join_instructions(append_system_prompt, fallback_context)
    }
}

pub(super) fn resume_fallback_prompt_prefix(
    supports_append_prompt: bool,
    append_system_prompt: Option<&str>,
    earlier: Option<&str>,
) -> Option<String> {
    if supports_append_prompt {
        earlier.map(str::to_owned)
    } else {
        super::super::join_instructions(append_system_prompt, earlier)
    }
}

#[cfg(test)]
pub(super) fn answered(
    mode: &str,
    call: &Value,
    cwd: &str,
    additional_directories: &[String],
) -> bool {
    let orchestration = crate::policy::OrchestrationPolicy::default();
    let ctx = crate::policy::PolicyContext {
        cwd,
        additional_directories,
        mode_rank: super::super::mode_rank("antigravity", mode),
        access_policy: &crate::policy::AccessPolicy::Standard,
        orchestration: &orchestration,
        is_acp: true,
    };
    let shown = super::super::acp::row("", call);
    let req = super::super::acp::tool_request(call, &shown, false);
    matches!(
        crate::policy::evaluate(&ctx, &req),
        crate::policy::Decision::Allow
    )
}
