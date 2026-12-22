//! A turn the plan's usage limit stopped goes on by itself once the limit
//! is lifted, as Claude Code's does in a terminal left open.
//!
//! The provider says when the limit lifts (`FailureKind::UsageLimit`); the
//! agent's record keeps when to go on (`continueAt`), so a service started
//! again meanwhile, or a computer that slept, still does. Then the
//! conversation is told to go on, as if its owner had pressed Continue.
//! Not once its owner says something, turns it off (that conversation's, or
//! `continueAfterLimit` in `config.json`), rewinds, archives or hands it
//! over; nor for what others wait on: a worker that reports to its parent
//! has reported its failure, an automation's run has ended.

use crate::host::Shared;
use crate::provider::{FailureKind, Outcome};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};

/// The `source` of the message that goes on (`user_message`): said by Aries,
/// not by the owner.
pub const SOURCE: &str = "limit";
/// What the conversation shows as said; a client from before `source`
/// `limit` shows it as the owner's message.
const SAID: &str = "Continue";
const PROMPT: &str = "The usage limit that stopped your last turn has been lifted. Continue from where you left off, without repeating work you already completed.";

/// Waited past when the limit is said to lift: clocks differ.
const MARGIN: i64 = 15;
/// Waited at least (doubled each time it was for nothing); the tests wait
/// less (`ARIES_LIMIT_WAIT_SECS`).
const LEAST: i64 = 60;
/// A limit that lifts later than this is not waited for (a week's, mostly):
/// by then the owner has moved on. Claude Code's own limit on it.
const HORIZON: i64 = 24 * 60 * 60;
/// Missed by more than this (the computer asleep or off), it stays stopped.
const STALE: i64 = 12 * 60 * 60;
/// Goes on at most this many times in a row without getting anything done.
const TRIES: u64 = 3;

/// On unless turned off (Settings › Chat).
pub fn enabled(config: &Value) -> bool {
    config["continueAfterLimit"] != false
}

/// When to go on after a limit that lifts at `lifts`, having gone on `tries`
/// times already for nothing (all Unix seconds); never, if not worth it.
fn when(lifts: i64, now: i64, tries: u64) -> Option<i64> {
    if tries >= TRIES || lifts - now > HORIZON {
        return None;
    }
    let least = std::env::var("ARIES_LIMIT_WAIT_SECS")
        .ok()
        .and_then(|secs| secs.parse().ok())
        .unwrap_or(LEAST);
    // One said to have lifted already, and yet not: a little later each time.
    Some((lifts + MARGIN).max(now + (least << tries)))
}

/// The agent's turn ended so, after some work (`progressed`) or none: what
/// its record says of going on.
pub fn ended(record: &mut Value, outcome: &Outcome, progressed: bool, on: bool, now: i64) {
    let tries = if progressed {
        0
    } else {
        record["limitTries"].as_u64().unwrap_or(0)
    };
    forget(record);
    let Outcome::Failed {
        kind: FailureKind::UsageLimit { lifts },
        ..
    } = outcome
    else {
        return;
    };
    if !on || !waits(record) {
        return;
    }
    if let Some(at) = when(*lifts, now, tries).and_then(|at| DateTime::from_timestamp(at, 0)) {
        record["continueAt"] = json!(at.to_rfc3339());
        record["limitTries"] = json!(tries + 1);
    }
}

/// Whether a conversation may wait for a limit at all.
fn waits(record: &Value) -> bool {
    !crate::orchestration::is_notifying_worker(record)
        && record
            .pointer("/labels/aries.schedule-id")
            .is_none_or(Value::is_null)
}

/// Not going on by itself any more. Whether it was to.
pub fn forget(record: &mut Value) -> bool {
    let Some(fields) = record.as_object_mut() else {
        return false;
    };
    fields.remove("limitTries");
    fields.remove("continueAt").is_some()
}

/// A turn begins, said by `source`: nothing to go on with. One that went on
/// keeps its count, for the next limit it may meet at once.
pub fn began(record: &mut Value, source: Option<&str>) {
    let tries = record["limitTries"].clone();
    forget(record);
    if source == Some(SOURCE) && !tries.is_null() {
        record["limitTries"] = tries;
    }
}

/// The conversations whose time has come, and those it has passed by.
fn due<'a>(
    agents: impl Iterator<Item = (&'a String, &'a Value)>,
    now: i64,
) -> (Vec<String>, Vec<String>) {
    let (mut go, mut missed) = (Vec::new(), Vec::new());
    for (id, record) in agents {
        let Some(at) = record["continueAt"].as_str() else {
            continue;
        };
        let at = DateTime::parse_from_rfc3339(at).map_or(0, |at| at.timestamp());
        if at > now {
            continue;
        }
        let free = record["archivedAt"].is_null()
            && !matches!(record["status"].as_str(), Some("running" | "initializing"));
        if free && now - at <= STALE {
            &mut go
        } else {
            &mut missed
        }
        .push(id.clone());
    }
    (go, missed)
}

/// Goes on with each conversation whose limit has lifted.
pub fn tick(shared: &Shared) {
    let now = Utc::now().timestamp();
    let mut host = shared.borrow_mut();
    let (go, missed) = due(host.state.agents.iter(), now);
    for id in &missed {
        host.state.agents.get_mut(id).map(forget);
        host.update_agent(id);
    }
    for id in &go {
        let sent = crate::host::send_turn(
            shared,
            &mut host,
            id,
            SAID,
            Some(PROMPT.to_owned()),
            Some(SOURCE),
            &Value::Null,
            &Value::Null,
        );
        if let Err(error) = sent {
            eprintln!("Going on after a usage limit: {error}");
            // Once: its owner has the button.
            host.state.agents.get_mut(id).map(forget);
            host.update_agent(id);
        }
    }
    if (!missed.is_empty() || !go.is_empty())
        && let Err(error) = host.persist()
    {
        eprintln!("Saving a conversation that goes on: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_797_234_000;

    fn limited(lifts: i64) -> Outcome {
        Outcome::failed_with(
            FailureKind::UsageLimit { lifts },
            "You've hit your 5-hour limit · resets 3:10pm",
        )
    }

    fn at(record: &Value) -> Option<i64> {
        record["continueAt"]
            .as_str()
            .map(|at| DateTime::parse_from_rfc3339(at).unwrap().timestamp())
    }

    #[test]
    fn a_limit_is_waited_for_a_little_past_when_it_lifts() {
        let mut record = json!({ "status": "error" });
        ended(&mut record, &limited(NOW + 3600), true, true, NOW);
        assert_eq!(at(&record), Some(NOW + 3600 + MARGIN));
        // A week's is not, nor any when that is turned off, nor a failure of another kind.
        for (outcome, on) in [
            (limited(NOW + 3 * 86_400), true),
            (limited(NOW + 3600), false),
            (Outcome::failed("boom"), true),
            (Outcome::Completed, true),
            (Outcome::Canceled, true),
        ] {
            ended(&mut record, &outcome, true, on, NOW);
            assert_eq!(record, json!({ "status": "error" }), "{outcome:?}");
        }
    }

    #[test]
    fn going_on_for_nothing_ends_after_a_few_times() {
        let mut record = json!({});
        // Said to have lifted, and yet not: later each time, then no more.
        for wait in [60, 120, 240] {
            ended(&mut record, &limited(NOW - 10), false, true, NOW);
            assert_eq!(at(&record), Some(NOW + wait));
            began(&mut record, Some(SOURCE));
            assert!(record["continueAt"].is_null());
        }
        ended(&mut record, &limited(NOW - 10), false, true, NOW);
        assert_eq!(record, json!({}));

        // Work done, or a word of the owner's, starts the count again.
        for (source, progressed) in [(Some(SOURCE), true), (None, false)] {
            let mut record = json!({ "limitTries": 3 });
            began(&mut record, source);
            ended(&mut record, &limited(NOW + 60), progressed, true, NOW);
            assert_eq!(record["limitTries"], 1);
        }
    }

    #[test]
    fn what_others_wait_on_does_not_go_on_by_itself() {
        let lineage = |notify: bool| json!({ "parentAgentId": "p", "visibility": "supervised", "role": "worker", "notifyParent": notify });
        for (mut record, goes_on) in [
            (
                json!({ "parentAgentId": "p", "lineage": lineage(true) }),
                false,
            ),
            (
                json!({ "parentAgentId": "p", "lineage": lineage(false) }),
                true,
            ),
            (json!({ "labels": { "aries.schedule-id": "s" } }), false),
            (json!({ "labels": {} }), true),
        ] {
            ended(&mut record, &limited(NOW + 60), true, true, NOW);
            assert_eq!(at(&record).is_some(), goes_on, "{record}");
        }
    }

    #[test]
    fn its_time_come_a_conversation_goes_on_unless_long_missed_or_put_away() {
        let time = |secs: i64| {
            json!(
                DateTime::from_timestamp(NOW + secs, 0)
                    .unwrap()
                    .to_rfc3339()
            )
        };
        let agents = std::collections::BTreeMap::from([
            (
                "later".to_owned(),
                json!({ "status": "error", "continueAt": time(5) }),
            ),
            (
                "now".to_owned(),
                json!({ "status": "error", "continueAt": time(0) }),
            ),
            (
                "slept".to_owned(),
                json!({ "status": "error", "continueAt": time(-6 * 3600) }),
            ),
            (
                "off".to_owned(),
                json!({ "status": "error", "continueAt": time(-13 * 3600) }),
            ),
            (
                "archived".to_owned(),
                json!({ "status": "idle", "archivedAt": "x", "continueAt": time(0) }),
            ),
            (
                "running".to_owned(),
                json!({ "status": "running", "continueAt": time(0) }),
            ),
            ("none".to_owned(), json!({ "status": "error" })),
        ]);
        let (go, missed) = due(agents.iter(), NOW);
        assert_eq!(go, ["now", "slept"]);
        assert_eq!(missed, ["archived", "off", "running"]);
    }
}
