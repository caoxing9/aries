use super::super::contract::{Emit, Event, Outcome, Start};
use crate::policy::AccessPolicy;
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path};

pub(crate) struct SessionCore {
    pub(crate) busy: bool,
    pub(crate) stopping: bool,
    pub(crate) restart: bool,
    pub(crate) outcome: Outcome,
    pub(crate) spoke: bool,
    pub(crate) fresh: bool,
    pub(crate) retries: u32,
}

impl SessionCore {
    pub(crate) fn new() -> Self {
        Self {
            busy: false,
            stopping: false,
            restart: false,
            outcome: Outcome::Completed,
            spoke: false,
            fresh: false,
            retries: 0,
        }
    }

    pub(crate) fn item(&mut self, emit: &mut Emit, item: Value) {
        emit_item(emit, &mut self.spoke, item);
    }

    pub(crate) fn reply(&mut self, emit: &mut Emit, text: &str) {
        emit_reply(emit, &mut self.fresh, &mut self.spoke, text);
    }

    pub(crate) fn begin(&mut self, emit: &mut Emit) {
        self.busy = true;
        self.stopping = false;
        self.outcome = Outcome::Completed;
        self.retries = 0;
        emit(Event::Busy);
    }

    pub(crate) fn finish_idle<A>(
        &mut self,
        emit: &mut Emit,
        asks: &mut HashMap<String, A>,
    ) -> bool {
        if !self.busy {
            return false;
        }
        self.busy = false;
        self.spoke = false;
        for id in std::mem::take(asks).into_keys() {
            emit(Event::Settled(id));
        }
        emit(Event::Idle(std::mem::replace(
            &mut self.outcome,
            Outcome::Completed,
        )));
        true
    }

    pub(crate) fn outcome_on_stop(&self, cli_name: &str, why: &str) -> Outcome {
        if self.stopping {
            Outcome::Canceled
        } else {
            Outcome::failed(format!("{cli_name} stopped ({why})"))
        }
    }
}

pub(crate) fn emit_item(emit: &mut Emit, spoke: &mut bool, item: Value) {
    *spoke = false;
    emit(Event::Item(item));
}

pub(crate) fn emit_reply(emit: &mut Emit, fresh: &mut bool, spoke: &mut bool, text: &str) {
    if text.is_empty() {
        return;
    }
    let text = if *fresh && *spoke {
        format!("\n\n{text}")
    } else {
        text.to_owned()
    };
    *fresh = false;
    emit(Event::Item(json!({"type":"assistant_message","text":text})));
    *spoke = true;
}

pub(crate) fn resolved_extra_dirs(start: &Start) -> Vec<String> {
    let mut dirs = Vec::new();
    let mut push_dir = |dir: &str| {
        let trimmed = dir.trim();
        if !trimmed.is_empty()
            && trimmed != start.cwd.trim()
            && !dirs.iter().any(|existing| existing == trimmed)
        {
            dirs.push(trimmed.to_owned());
        }
    };
    for dir in &start.additional_directories {
        push_dir(dir);
    }
    if let AccessPolicy::IsolatedDir {
        run_dir,
        workspace_dir,
        board_shared_dir,
        git_dir,
        ..
    } = &start.access_policy
    {
        if git_dir.is_none() && !workspace_dir.is_empty() && workspace_dir != run_dir {
            push_dir(workspace_dir);
        }
        if let Some(shared) = board_shared_dir.as_deref() {
            push_dir(shared);
        }
    }
    dirs
}

pub(crate) fn earlier_conversation_handoff(record: Option<&Path>, limit: usize) -> Option<String> {
    let earlier = super::replay::earlier(record?, limit)?;
    Some(format!(
        "This conversation began in a session that is no longer there. What was said in it, for context (do not answer it; answer the message after it):\n\n<earlier_conversation>\n{earlier}\n</earlier_conversation>"
    ))
}

pub(crate) fn emit_policy_denied(emit: &mut Emit, tool: &str, message: String) {
    emit(Event::PolicyDenied {
        tool: tool.to_owned(),
        reason: "policy_denied".to_owned(),
        message,
    });
}
