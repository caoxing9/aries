use super::{Host, envelope};
use crate::state::State;
use serde_json::Value;
use std::sync::Arc;
use tokio_tungstenite::tungstenite::Utf8Bytes;

pub struct EventFrame {
    pub kind: String,
    pub agent_id: Option<String>,
    pub is_timeline: bool,
    pub lent_place: Option<String>,
    pub has_non_completed_compaction: bool,
    pub text: Utf8Bytes,
}

impl EventFrame {
    pub fn new(state: &State, kind: &str, payload: Value) -> Arc<Self> {
        let is_timeline = kind == "agent_stream"
            && payload.pointer("/event/type").and_then(Value::as_str) == Some("timeline");
        let agent_id = payload["agentId"].as_str().map(str::to_owned);
        let lent_place = crate::lens::place(state, &payload);
        let has_non_completed_compaction = kind == "agent_stream"
            && payload.pointer("/event/item/type").and_then(Value::as_str) == Some("compaction")
            && payload
                .pointer("/event/item/status")
                .and_then(Value::as_str)
                != Some("completed");
        let text = Utf8Bytes::from(envelope(kind, payload).to_string());
        Arc::new(Self {
            kind: kind.to_owned(),
            agent_id,
            is_timeline,
            lent_place,
            has_non_completed_compaction,
            text,
        })
    }
}

impl Host {
    pub(crate) fn publish(&self, kind: &str, payload: Value) {
        if self.events.receiver_count() == 0 {
            return;
        }
        let _ = self
            .events
            .send(EventFrame::new(&self.state, kind, payload));
    }
}
