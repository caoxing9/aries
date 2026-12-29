use super::super::contract::{Emit, Event, Start};
use crate::policy::AccessPolicy;
use serde_json::{Value, json};
use std::path::Path;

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
