use serde_json::{Value, json};

pub(super) fn legacy_compactions(frame: &mut Value) {
    fn adapt(item: &mut Value) {
        if item["type"] != "compaction" {
            return;
        }
        let message = match item["status"].as_str() {
            Some("completed") => return,
            Some("loading") => "Context compaction started",
            Some("failed") => "Context compaction failed",
            Some("canceled") => "Context compaction canceled",
            _ => "Context compaction unconfirmed",
        };
        *item = json!({"type":"notification","message":message});
    }

    let rows = match frame["message"]["type"].as_str() {
        Some("agent_stream") => {
            if let Some(item) = frame.pointer_mut("/message/payload/event/item") {
                adapt(item);
            }
            return;
        }
        Some("fetch_agent_timeline_response") => "entries",
        Some("agent.provider_subagents.timeline.get.response") => "rows",
        _ => return,
    };
    if let Some(entries) = frame["message"]["payload"][rows].as_array_mut() {
        for entry in entries {
            if let Some(item) = entry.get_mut("item") {
                adapt(item);
            }
        }
    }
}
