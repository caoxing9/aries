use super::{Emit, Event, Outcome};
use serde_json::{Value, json};
use std::collections::VecDeque;

pub fn manual() -> Value {
    json!({"type":"compaction","status":"loading","trigger":"manual"})
}

pub fn claude_boundary(event: &Value) -> Value {
    let metadata = event
        .get("compact_metadata")
        .unwrap_or(&event["compactMetadata"]);
    let id = event["uuid"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(crate::state::id);
    json!({
        "type":"compaction",
        "compactionId":id,
        "status":"completed",
        "trigger":metadata["trigger"],
        "beforeTokens":metadata.get("pre_tokens").unwrap_or(&metadata["preTokens"]),
        "afterTokens":metadata.get("post_tokens").unwrap_or(&metadata["postTokens"])
    })
}

#[derive(Default)]
pub struct AcpCommands {
    available: Vec<String>,
    pending: Option<String>,
}

impl AcpCommands {
    pub fn reset(&mut self, emit: &mut Emit) {
        *self = Self::default();
        emit(Event::SessionCommands(None));
    }

    pub fn set(&mut self, commands: &Value) {
        self.available = commands
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|command| command["name"].as_str())
            .filter(|name| matches!(*name, "compact" | "compress"))
            .map(str::to_owned)
            .collect();
    }

    pub fn requested(&mut self, prompt: &Value) -> bool {
        self.pending = prompt[0]["text"]
            .as_str()
            .and_then(|text| text.split_whitespace().next())
            .and_then(|word| word.strip_prefix('/'))
            .filter(|name| matches!(*name, "compact" | "compress"))
            .map(str::to_owned);
        self.pending
            .as_ref()
            .is_some_and(|name| self.available.contains(name))
    }

    pub fn update(&mut self, update: &Value) -> Option<Value> {
        let mut item = acp_update(update)?;
        if self
            .pending
            .take()
            .is_some_and(|name| self.available.contains(&name))
        {
            item["trigger"] = json!("manual");
        }
        Some(item)
    }
}

pub fn acp_update(update: &Value) -> Option<Value> {
    let id = update["compactionId"]
        .as_str()
        .filter(|id| !id.is_empty())?;
    let status = match update["sessionUpdate"].as_str()? {
        "compaction_summary_chunk" => "loading",
        "compaction_update" => match update["status"].as_str()? {
            "in_progress" => "loading",
            "completed" => "completed",
            "cancelled" | "canceled" => "canceled",
            "failed" => "failed",
            _ => return None,
        },
        _ => return None,
    };
    let mut item = json!({"type":"compaction","compactionId":id,"status":status});
    if let Some(error) = update.get("error") {
        item["error"] = error.clone();
    }
    Some(item)
}

struct Entry {
    native_id: Option<String>,
    pending: bool,
    item: Value,
}

#[derive(Default)]
struct Tracker {
    busy: bool,
    used: Option<u64>,
    window: Option<u64>,
    entries: Vec<Entry>,
    recent: VecDeque<Entry>,
}

impl Tracker {
    fn update(&mut self, patch: &Value) -> Option<Value> {
        let native_id = patch["compactionId"].as_str().filter(|id| !id.is_empty());
        let loading = patch["status"] == "loading";
        if let Some(id) = native_id
            && let Some(entry) = self
                .recent
                .iter_mut()
                .rev()
                .find(|entry| entry.native_id.as_deref() == Some(id))
        {
            let item = &mut entry.item;
            if loading || item["status"] != "unconfirmed" {
                return None;
            }
            item["status"] = patch["status"].clone();
            if let Some(error) = patch.get("error") {
                item["error"] = error.clone();
            }
            return Some(item.clone());
        }
        if !self.busy {
            return None;
        }
        let previous = native_id
            .and_then(|id| {
                self.entries
                    .iter()
                    .rposition(|entry| entry.native_id.as_deref() == Some(id))
            })
            .or_else(|| {
                let last = self.entries.last()?;
                (last.native_id.is_none()
                    && (last.item["status"] == "loading"
                        || (native_id.is_some()
                            && patch["status"] == "completed"
                            && last.item["status"] == "completed")))
                    .then(|| self.entries.len() - 1)
            });
        let fresh = previous.is_none();
        let entry = match previous {
            Some(index) => &mut self.entries[index],
            None => {
                let mut item = json!({
                    "type":"compaction", "compactionId":crate::state::id(),
                    "trigger":"auto", "status":"loading"
                });
                if let Some(before) = self.used {
                    item["beforeTokens"] = json!(before);
                }
                if let Some(window) = self.window {
                    item["windowTokens"] = json!(window);
                }
                self.entries.push(Entry {
                    native_id: None,
                    pending: loading && native_id.is_none() && patch["trigger"] == "manual",
                    item,
                });
                self.entries.last_mut().unwrap()
            }
        };
        if loading && entry.item["status"] != "loading" {
            return None;
        }
        if !fresh && entry.pending {
            entry.pending = false;
            if loading {
                entry.item["beforeTokens"] = json!(self.used);
                entry.item["windowTokens"] = json!(self.window);
            }
        }
        if entry.native_id.is_none() {
            entry.native_id = native_id.map(str::to_owned);
        }
        let item = &mut entry.item;
        let mut changed = fresh;
        for key in ["trigger", "status", "beforeTokens", "afterTokens", "error"] {
            if let Some(value) = patch.get(key)
                && (!value.is_null() || key == "error")
                && *value != item[key]
            {
                item[key] = value.clone();
                changed = true;
            }
        }
        if item["status"] == "completed"
            && let Some(after) = item["afterTokens"].as_u64()
        {
            self.used = Some(after);
        }
        changed.then(|| item.clone())
    }

    fn usage(&mut self, usage: &Value) -> Option<Value> {
        let used = usage["contextWindowUsedTokens"].as_u64();
        let window = usage["contextWindowMaxTokens"]
            .as_u64()
            .filter(|size| *size > 0);
        if window.is_some() && self.window.is_some() && window != self.window {
            self.used = None;
        }
        self.used = used.or(self.used);
        self.window = window.or(self.window);
        let entry = self.entries.last_mut()?;
        if entry.pending {
            return None;
        }
        let item = &mut entry.item;
        if !matches!(item["status"].as_str(), Some("loading" | "completed")) {
            return None;
        }
        let mut changed = false;
        if let Some(size) = window {
            if let Some(before) = item["windowTokens"].as_u64() {
                if before != size {
                    return None;
                }
            } else {
                item["windowTokens"] = json!(size);
                changed = true;
            }
        }
        if item["afterTokens"].is_null()
            && let Some(after) = used
            && after > 0
            && item["beforeTokens"]
                .as_u64()
                .is_some_and(|before| after < before)
        {
            item["afterTokens"] = json!(after);
            changed = true;
        }
        (changed && item["status"] == "completed").then(|| item.clone())
    }

    fn reset_context(&mut self, emit: &mut Emit) {
        self.used = None;
        self.window = None;
        self.recent.clear();
        self.entries.retain_mut(|entry| {
            if entry.pending {
                entry.item["beforeTokens"] = Value::Null;
                entry.item["windowTokens"] = Value::Null;
                return true;
            }
            if entry.item["status"] == "loading" {
                entry.item["status"] = json!("unconfirmed");
                emit(Event::Item(entry.item.clone()));
            }
            false
        });
    }
}

pub fn track(initial_usage: &Value, mut emit: Emit) -> Emit {
    let mut tracker = Tracker::default();
    tracker.usage(initial_usage);
    Box::new(move |event| {
        match &event {
            Event::Busy => tracker.busy = true,
            Event::Session(_) | Event::Rewound(Ok(())) => tracker.reset_context(&mut emit),
            Event::Item(item) if item["type"] == "compaction" => {
                if let Some(item) = tracker.update(item) {
                    emit(Event::Item(item));
                } else if tracker.busy && item["status"] == "loading" {
                    emit(Event::Activity);
                }
                return;
            }
            Event::Usage(usage) => {
                if let Some(item) = tracker.usage(usage) {
                    emit(Event::Item(item));
                }
            }
            Event::Idle(outcome) => {
                tracker.busy = false;
                for mut entry in tracker.entries.drain(..) {
                    if entry.item["status"] == "loading" {
                        entry.item["status"] = json!(match outcome {
                            Outcome::Failed { .. } => "failed",
                            Outcome::Canceled => "canceled",
                            Outcome::Completed => "unconfirmed",
                        });
                        emit(Event::Item(entry.item.clone()));
                    }
                    if entry.native_id.is_some() {
                        tracker.recent.push_back(entry);
                        if tracker.recent.len() > 16 {
                            tracker.recent.pop_front();
                        }
                    }
                }
            }
            _ => {}
        }
        emit(event);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, rc::Rc};

    fn compactions(events: Vec<Event>) -> Vec<Value> {
        let items = Rc::new(RefCell::new(Vec::new()));
        let sink = items.clone();
        let mut emit = track(
            &json!({"contextWindowUsedTokens":172000,"contextWindowMaxTokens":200000}),
            Box::new(move |event| {
                if let Event::Item(item) = event {
                    sink.borrow_mut().push(item);
                }
            }),
        );
        emit(Event::Busy);
        for event in events {
            emit(event);
        }
        items.take()
    }

    fn status(id: &str, status: &str) -> Event {
        Event::Item(json!({"type":"compaction","compactionId":id,"status":status}))
    }

    fn usage(used: u64, window: u64) -> Event {
        Event::Usage(json!({"contextWindowUsedTokens":used,"contextWindowMaxTokens":window}))
    }

    #[test]
    fn manual_uses_the_reading_at_native_start() {
        let rows = compactions(vec![
            Event::Item(manual()),
            usage(160000, 200000),
            status("one", "loading"),
            usage(40000, 200000),
            status("one", "completed"),
        ]);
        let done = rows.last().unwrap();
        assert_eq!(done["compactionId"], rows[0]["compactionId"]);
        assert_eq!(done["beforeTokens"], 160000);
        assert_eq!(done["afterTokens"], 40000);
    }

    #[test]
    fn late_result_replaces_only_the_matching_unconfirmed_row() {
        let rows = compactions(vec![
            Event::Item(manual()),
            status("one", "loading"),
            Event::Idle(Outcome::Completed),
            usage(90000, 200000),
            status("one", "completed"),
            status("one", "completed"),
            status("unknown", "loading"),
            Event::Busy,
            status("two", "loading"),
            usage(25000, 200000),
            status("two", "completed"),
        ]);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[1]["status"], "unconfirmed");
        assert_eq!(rows[2]["compactionId"], rows[0]["compactionId"]);
        assert_eq!(rows[2]["status"], "completed");
        assert_eq!(rows[2]["trigger"], "manual");
        assert!(rows[2]["afterTokens"].is_null());
        assert_ne!(rows[4]["compactionId"], rows[0]["compactionId"]);
        assert_eq!(rows[4]["beforeTokens"], 90000);
        assert_eq!(rows[4]["afterTokens"], 25000);
    }

    #[test]
    fn previous_turn_summary_cannot_claim_a_new_manual_request() {
        let summary = acp_update(&json!({
            "sessionUpdate":"compaction_summary_chunk","compactionId":"one"
        }))
        .unwrap();
        let rows = compactions(vec![
            status("one", "loading"),
            Event::Idle(Outcome::Completed),
            Event::Busy,
            Event::Item(manual()),
            Event::Item(summary),
            status("one", "loading"),
            status("one", "completed"),
            status("two", "loading"),
            status("two", "completed"),
        ]);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0]["compactionId"], rows[3]["compactionId"]);
        assert_eq!(rows[3]["trigger"], "auto");
        assert_eq!(rows[2]["compactionId"], rows[4]["compactionId"]);
        assert_eq!(rows[4]["trigger"], "manual");
        assert_eq!(rows[4]["status"], "completed");
    }

    #[test]
    fn replacement_and_rewind_clear_usage_without_losing_a_pending_request() {
        for reset in [Event::Session("new".into()), Event::Rewound(Ok(()))] {
            let rows = compactions(vec![
                Event::Item(manual()),
                reset,
                status("one", "loading"),
                usage(35000, 100000),
                status("one", "completed"),
            ]);
            let done = rows.last().unwrap();
            assert_eq!(done["compactionId"], rows[0]["compactionId"]);
            assert_eq!(done["trigger"], "manual");
            assert!(done["beforeTokens"].is_null());
            assert!(done["afterTokens"].is_null());
            assert_eq!(done["windowTokens"], 100000);
        }
    }

    #[test]
    fn claude_success_and_boundary_join_but_distinct_boundaries_do_not() {
        let first = claude_boundary(&json!({
            "uuid":"first","compact_metadata":{"pre_tokens":160000,"post_tokens":40000}
        }));
        let rows = compactions(vec![
            Event::Item(manual()),
            Event::Item(json!({"type":"compaction","status":"completed"})),
            Event::Item(first.clone()),
            Event::Item(first),
            Event::Item(claude_boundary(&json!({
                "compact_metadata":{"pre_tokens":180000}
            }))),
        ]);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["compactionId"], rows[2]["compactionId"]);
        assert_eq!(rows[2]["afterTokens"], 40000);
        assert_ne!(rows[2]["compactionId"], rows[3]["compactionId"]);
        assert_eq!(rows[3]["trigger"], "auto");
        assert_eq!(rows[3]["beforeTokens"], 180000);
        assert!(rows[3]["afterTokens"].is_null());
    }

    #[test]
    fn readings_need_a_compaction_and_cannot_cross_turns_or_windows() {
        assert!(compactions(vec![usage(30000, 200000)]).is_empty());
        let rows = compactions(vec![
            status("a", "loading"),
            status("a", "completed"),
            usage(30000, 100000),
            Event::Idle(Outcome::Completed),
            usage(10000, 200000),
        ]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["trigger"], "auto");
        assert!(rows[1]["afterTokens"].is_null());
    }

    #[test]
    fn manual_request_and_native_progress_share_one_row_with_late_usage() {
        let rows = compactions(vec![
            Event::Item(manual()),
            status("one", "loading"),
            status("one", "loading"),
            status("one", "completed"),
            usage(46000, 200000),
            usage(42000, 200000),
            status("one", "loading"),
            status("two", "loading"),
            usage(21000, 200000),
            status("two", "completed"),
        ]);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0]["compactionId"], rows[2]["compactionId"]);
        assert_eq!(rows[2]["trigger"], "manual");
        assert_eq!(rows[2]["beforeTokens"], 172000);
        assert_eq!(rows[2]["afterTokens"], 46000);
        assert_ne!(rows[2]["compactionId"], rows[4]["compactionId"]);
        assert_eq!(rows[4]["trigger"], "auto");
        assert_eq!(rows[4]["beforeTokens"], 42000);
        assert_eq!(rows[4]["afterTokens"], 21000);
    }

    #[test]
    fn closing_a_turn_never_guesses_compaction_success() {
        for (outcome, expected) in [
            (Outcome::Completed, "unconfirmed"),
            (Outcome::Canceled, "canceled"),
            (Outcome::failed("failure"), "failed"),
        ] {
            let rows = compactions(vec![Event::Item(manual()), Event::Idle(outcome)]);
            assert_eq!(rows[0]["compactionId"], rows[1]["compactionId"]);
            assert_eq!(rows[1]["status"], expected);
        }
    }

    #[test]
    fn claude_metadata_overrides_snapshots_and_preserves_trigger() {
        let rows = compactions(vec![
            Event::Item(json!({"type":"compaction","status":"loading"})),
            Event::Item(claude_boundary(&json!({
                "compact_metadata":{"trigger":"manual","pre_tokens":165000,"post_tokens":40000}
            }))),
            usage(39000, 200000),
        ]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["trigger"], "manual");
        assert_eq!(rows[1]["beforeTokens"], 165000);
        assert_eq!(rows[1]["afterTokens"], 40000);
    }

    #[test]
    fn acp_needs_advertised_commands_and_ignores_summary_content() {
        let mut commands = AcpCommands::default();
        let prompt = json!([{"type":"text","text":"/compress"}]);
        assert!(!commands.requested(&prompt));
        let progress =
            json!({"sessionUpdate":"compaction_update","compactionId":"a","status":"in_progress"});
        assert!(commands.update(&progress).unwrap().get("trigger").is_none());
        assert!(!commands.requested(&prompt));
        commands.set(&json!([{"name":"compress"}]));
        assert_eq!(commands.update(&progress).unwrap()["trigger"], "manual");
        assert!(commands.requested(&prompt));
        let chunk = commands.update(&json!({
            "sessionUpdate":"compaction_summary_chunk","compactionId":"x","content":{"type":"text","text":"summary"}
        })).unwrap();
        assert_eq!(chunk["trigger"], "manual");
        assert_eq!(chunk["status"], "loading");
        assert!(chunk.get("content").is_none());
        assert!(commands.update(&progress).unwrap().get("trigger").is_none());
        let canceled = acp_update(&json!({
            "sessionUpdate":"compaction_update","compactionId":"x","status":"cancelled"
        }))
        .unwrap();
        assert_eq!(canceled["status"], "canceled");
        assert!(!commands.requested(&json!([{"text":"/compress-other"}])));
    }
}
