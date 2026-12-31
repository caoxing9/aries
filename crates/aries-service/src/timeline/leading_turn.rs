use super::{
    Row, Timeline, disk::Backing, is_human_user_message, item_at_ms, turn_key_for_human_row,
};
use serde_json::{Value, json};

pub struct LeadingTurn<'a> {
    pub key: String,
    rows: &'a [Row],
    backing: &'a Backing,
}

impl Timeline {
    pub fn leading_turn(&self, epoch: &str, first_row_start: u64) -> Option<LeadingTurn<'_>> {
        let idx = self
            .rows
            .binary_search_by_key(&first_row_start, |row| row.start)
            .ok()?;
        if is_human_user_message(&self.rows[idx].item) {
            return None;
        }
        let before = &self.rows[..idx];
        let rows = before
            .iter()
            .rposition(|row| is_human_user_message(&row.item))
            .map_or(&[][..], |start| &before[start..]);
        Some(LeadingTurn {
            key: rows.first().map_or_else(
                || "head".to_owned(),
                |row| turn_key_for_human_row(row, epoch),
            ),
            rows,
            backing: &self.backing,
        })
    }
}

impl LeadingTurn<'_> {
    pub fn prefix(&self) -> Option<Value> {
        let (prompt, body) = self.rows.split_first()?;
        let mut steps = 0;
        let mut docked_steps = 0;
        let mut blocked = false;
        let mut running_call_ids = Vec::new();
        let mut last_tool_failed = false;
        let mut latest_ms = None;
        for row in body {
            if let Some(tool) = self.backing.tools.get(&row.start) {
                steps += 1;
                latest_ms = latest_ms.max(tool.at_ms);
                last_tool_failed = tool.output_is_error;
                continue;
            }
            let item = &row.item;
            let kind = item["type"].as_str();
            if matches!(
                kind,
                Some("user_message" | "assistant_message" | "tool_call" | "handoff")
            ) {
                latest_ms = latest_ms.max(item_at_ms(item));
            }
            match kind {
                Some("error") => blocked = true,
                Some("tool_call") => {
                    steps += 1;
                    let status = item["status"].as_str();
                    let detail = &item["detail"];
                    let failed = status == Some("failed")
                        || detail["outputIsError"] == true
                        || detail["orch"]["isError"] == true;
                    if detail["type"] == "sub_agent"
                        || (!failed && detail["orch"]["docked"] == true)
                    {
                        docked_steps += 1;
                    }
                    blocked |= matches!(status, Some("canceled" | "running"));
                    if status == Some("running")
                        && let Some(id) = item["callId"].as_str().filter(|id| !id.is_empty())
                    {
                        running_call_ids.push(id);
                    }
                    if failed || !item["error"].is_null() {
                        last_tool_failed = true;
                    } else if status == Some("completed") {
                        last_tool_failed = false;
                    }
                }
                _ => {}
            }
        }
        Some(json!({
            "startedAt": prompt.item["at"].as_str(),
            "latestMs": latest_ms,
            "steps": steps,
            "dockedSteps": docked_steps,
            "blocked": blocked,
            "runningCallIds": running_call_ids,
            "lastToolFailed": last_tool_failed,
        }))
    }
}
