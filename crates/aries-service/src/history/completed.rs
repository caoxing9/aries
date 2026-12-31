use super::{Items, codex_words, tool};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Event<T> {
    r#type: String,
    #[serde(default)]
    timestamp: Value,
    payload: Completion<T>,
}

#[derive(Deserialize)]
struct Completion<T> {
    r#type: String,
    item: T,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Item {
    r#type: String,
    id: Value,
    status: Value,
    content: Value,
    summary_text: Value,
    command: Value,
    cwd: Value,
    aggregated_output: Value,
    exit_code: Value,
    server: Value,
    tool: Value,
    arguments: Value,
    result: Value,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Kind {
    r#type: String,
    content: Value,
    summary_text: Value,
}

fn completed<T: serde::de::DeserializeOwned>(line: &str) -> Option<Event<T>> {
    if !line.contains("\"item_completed\"") {
        return None;
    }
    let event: Event<T> = serde_json::from_str(line).ok()?;
    (event.r#type == "event_msg" && event.payload.r#type == "item_completed").then_some(event)
}

pub(super) fn codex_line_kind(line: &str) -> Option<&'static str> {
    let item = completed::<Kind>(line)?.payload.item;
    match item.r#type.as_str() {
        "CommandExecution" | "McpToolCall" => Some("tool_call"),
        "ContextCompaction" => Some("compaction"),
        "UserMessage" if !codex_words(&item.content).trim().is_empty() => Some("user_message"),
        "AgentMessage" if !codex_words(&item.content).trim().is_empty() => {
            Some("assistant_message")
        }
        "Reasoning" if !codex_words(&item.summary_text).trim().is_empty() => Some("reasoning"),
        _ => None,
    }
}

pub(super) fn parse_codex_line(items: &mut Items, line: &str) {
    let Some(event) = completed::<Item>(line) else {
        return;
    };
    let item = event.payload.item;
    let id = item.id.as_str().unwrap_or_default();
    let status = if item
        .status
        .as_str()
        .is_some_and(|s| s.to_lowercase().contains("fail"))
    {
        "failed"
    } else {
        "completed"
    };
    match item.r#type.as_str() {
        "UserMessage" => {
            let text = codex_words(&item.content);
            if !text.trim().is_empty() {
                let mut said = json!({"type":"user_message","text":text,"messageId":id});
                if !event.timestamp.is_null() {
                    said["at"] = event.timestamp;
                }
                items.push(said);
            }
        }
        "AgentMessage" => items.text_at(
            "assistant_message",
            &codex_words(&item.content),
            &event.timestamp,
        ),
        "Reasoning" => items.text("reasoning", &codex_words(&item.summary_text)),
        "ContextCompaction" => {
            items.push(json!({"type":"compaction","status":status,"compactionId":item.id}))
        }
        "CommandExecution" => {
            let command = match item.command {
                Value::Array(parts) => parts
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" "),
                Value::String(command) => command,
                _ => String::new(),
            };
            let mut detail = json!({"type":"shell","command":null,"cwd":item.cwd,"output":null,"exitCode":item.exit_code});
            detail["command"] = Value::String(command);
            detail["output"] = item.aggregated_output;
            items.push(tool(id, "shell", status, detail, None));
        }
        "McpToolCall" => {
            let mut detail = json!({"type":"unknown","input":null,"output":null});
            detail["input"] = item.arguments;
            detail["output"] = item.result;
            let name = format!(
                "{}.{}",
                item.server.as_str().unwrap_or_default(),
                item.tool.as_str().unwrap_or_default()
            );
            items.push(tool(id, &name, status, detail, None));
        }
        _ => {}
    }
}
