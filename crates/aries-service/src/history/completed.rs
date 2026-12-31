use super::{Items, codex_words, tool};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Event {
    r#type: String,
    #[serde(default)]
    timestamp: Value,
    payload: Completion,
}

#[derive(Deserialize)]
struct Completion {
    r#type: String,
    item: Item,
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

pub(super) fn parse_codex_line(items: &mut Items, line: &str) {
    if !line.contains("\"item_completed\"") {
        return;
    }
    let Ok(event) = serde_json::from_str::<Event>(line) else {
        return;
    };
    if event.r#type != "event_msg" || event.payload.r#type != "item_completed" {
        return;
    }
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
