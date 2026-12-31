use super::*;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EnqueueOutcome {
    Enqueued,
    DuplicateIgnored,
}

#[derive(Debug, PartialEq)]
pub(crate) enum BatchClaim {
    Empty,
    Blocked,
    PeerSingle {
        peer: Value,
        remaining: Vec<Value>,
    },
    WorkerBatch {
        ready: Vec<Value>,
        remaining: Vec<Value>,
    },
}

pub(crate) fn is_duplicate_delivery(queue: &[Value], delivery: &Value) -> bool {
    let op_id = delivery["operationId"].as_str().filter(|s| !s.is_empty());
    queue.iter().any(|queued| {
        if let Some(oid) = op_id
            && queued["operationId"].as_str() == Some(oid)
        {
            return true;
        }
        queued["kind"] != "peer"
            && delivery["kind"] != "peer"
            && queued["workerId"] == delivery["workerId"]
            && !delivery["execution"]["attempt"].is_null()
            && queued["execution"]["attempt"] == delivery["execution"]["attempt"]
    })
}

pub(crate) fn enqueue_delivery(
    queue: &mut Vec<Value>,
    delivery: Value,
    max_items: usize,
) -> EnqueueOutcome {
    if is_duplicate_delivery(queue, &delivery) {
        return EnqueueOutcome::DuplicateIgnored;
    }
    queue.push(delivery);
    if queue.len() > max_items {
        let excess = queue.len() - max_items;
        queue.drain(0..excess);
    }
    EnqueueOutcome::Enqueued
}

pub(super) fn report_undispatched(state: &mut State, worker_id: &str, operation_id: &str) {
    let Some(op) = state.operations.get(operation_id) else {
        return;
    };
    let Some(worker) = state.agents.get(worker_id) else {
        return;
    };
    let lineage = &worker["lineage"];
    let Some(parent_id) = lineage["parentAgentId"].as_str() else {
        return;
    };
    if op["notifyParent"] != true
        || op["targetAgentId"] != worker_id
        || !matches!(op["phase"].as_str(), Some("canceled" | "failed"))
        || !worker["archivedAt"].is_null()
        || lineage["visibility"] == "promoted"
        || !state
            .agents
            .get(parent_id)
            .is_some_and(|p| p["archivedAt"].is_null())
        || tree::is_collaboration_stopped(state, parent_id)
    {
        return;
    }
    let delivery = json!({
        "id": id(),
        "kind": "worker",
        "workerId": worker_id,
        "operationId": operation_id,
        "delivery": "queued",
        "provider": worker["provider"],
        "model": worker["model"],
        "role": lineage["role"],
        "label": lineage["label"].as_str().or_else(||worker["title"].as_str()),
        "isolation": lineage["isolation"],
        "wakeGroupId": op["wakeGroupId"].as_str().or_else(||lineage["wakeGroupId"].as_str()),
        "status": op["phase"],
        "failure": op["failure"],
        "error": op["failure"]["detail"],
        "reply": "",
        "at": op["completedAt"],
    });
    let queue = state.inbox.entry(parent_id.to_owned()).or_default();
    enqueue_delivery(queue, delivery, MAX_INBOX_PER_PARENT);
}

pub(crate) fn consume_read_deliveries(
    queue: &mut Vec<Value>,
    worker_id: &str,
    operation_id: Option<&str>,
) -> usize {
    let before = queue.len();
    queue.retain(|entry| {
        if entry["kind"] == "peer" {
            return true;
        }
        if entry["workerId"].as_str() != Some(worker_id) {
            return true;
        }
        if let Some(wanted_op) = operation_id {
            return entry["operationId"].as_str() != Some(wanted_op);
        }
        false
    });
    before.saturating_sub(queue.len())
}

pub(crate) fn pending_inbox_preview(queue: &[Value]) -> Vec<Value> {
    queue
        .iter()
        .map(|item| {
            if item["kind"] == "peer" {
                json!({
                    "kind": "peer",
                    "from": item["from"],
                    "at": item["at"],
                })
            } else {
                let mut entry = json!({
                    "kind": "worker",
                    "workerId": item["workerId"],
                    "label": item["label"],
                    "provider": item["provider"],
                    "status": item["status"],
                    "at": item["at"],
                });
                if let Some(op_id) = item["operationId"].as_str().filter(|s| !s.is_empty()) {
                    entry["operationId"] = json!(op_id);
                }
                if let Some(reason) = item
                    .pointer("/failure/reason")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    entry["failureReason"] = json!(reason);
                }
                entry
            }
        })
        .collect()
}

pub(crate) fn format_mid_turn_inbox_note(pending: &[Value]) -> Option<String> {
    if pending.is_empty() {
        return None;
    }
    let mut lines = vec![format!(
        "[Aries Inbox · {} completed result(s) waiting for you]",
        pending.len()
    )];
    for item in pending.iter().take(8) {
        if item["kind"] == "peer" {
            let from = item["from"].as_str().unwrap_or("peer");
            lines.push(format!("- peer reply from `{from}`"));
        } else {
            let wid = item["workerId"].as_str().unwrap_or_default();
            let label = item["label"].as_str().unwrap_or(wid);
            let status = item["status"].as_str().unwrap_or("completed");
            let reason = item["failureReason"]
                .as_str()
                .map(|r| format!(" ({r})"))
                .unwrap_or_default();
            lines.push(format!("- `{wid}` {label}: {status}{reason}"));
        }
    }
    lines.push(
        "End your turn to receive them automatically, or call `orch_read` on a workerId now."
            .to_owned(),
    );
    Some(lines.join("\n"))
}

pub(crate) fn active_blocking_groups(
    state: &State,
    parent_id: &str,
) -> (HashSet<String>, Vec<Value>) {
    let mut active_groups: HashSet<String> = HashSet::new();
    let mut waiting_human_siblings: Vec<Value> = Vec::new();
    for (child_id, child) in &state.agents {
        if !child["archivedAt"].is_null()
            || child
                .pointer("/lineage/parentAgentId")
                .and_then(Value::as_str)
                != Some(parent_id)
            || child.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted")
            || !super::tree::has_notifying_task(state, child_id, child)
        {
            continue;
        }
        let Some(group) = child
            .pointer("/lineage/wakeGroupId")
            .and_then(Value::as_str)
            .filter(|g| !g.is_empty())
        else {
            continue;
        };
        let waiting_tools: Vec<String> = child["pendingPermissions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| {
                p["name"]
                    .as_str()
                    .or_else(|| p["tool"].as_str())
                    .unwrap_or("approval")
                    .to_owned()
            })
            .collect();
        let is_running_or_settling =
            matches!(child["status"].as_str(), Some("running" | "initializing"))
                || child.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true);
        if is_running_or_settling && !waiting_tools.is_empty() {
            waiting_human_siblings.push(json!({
                "workerId": child_id,
                "group": group,
                "label": child.pointer("/lineage/label").and_then(Value::as_str).unwrap_or_else(|| child["title"].as_str().unwrap_or(child_id)),
                "provider": child["provider"],
                "tools": waiting_tools,
            }));
            continue;
        }
        let mut visited = HashSet::new();
        visited.insert(parent_id.to_owned());
        let busy = is_running_or_settling
            || super::tree::is_notifying_worker_busy(state, child_id, &mut visited);
        if busy {
            active_groups.insert(group.to_owned());
        }
    }
    (active_groups, waiting_human_siblings)
}

pub(crate) fn claim_ready_batch(queued: &[Value], active_groups: &HashSet<String>) -> BatchClaim {
    if queued.is_empty() {
        return BatchClaim::Empty;
    }
    let has_worker = queued.iter().any(|item| item["kind"] != "peer");
    if !has_worker {
        if let Some(pos) = queued
            .iter()
            .position(|item| super::followup::peer_delivery(item).is_some())
        {
            let peer = queued[pos].clone();
            let mut remaining = queued.to_vec();
            remaining.remove(pos);
            return BatchClaim::PeerSingle { peer, remaining };
        }
        return BatchClaim::Empty;
    }

    let mut ready = Vec::new();
    let mut remaining = Vec::new();
    for item in queued.iter().cloned() {
        if super::followup::peer_delivery(&item).is_some() {
            remaining.push(item);
            continue;
        }
        let blocked = item["wakeGroupId"]
            .as_str()
            .filter(|g| !g.is_empty())
            .is_some_and(|g| active_groups.contains(g));
        if blocked {
            remaining.push(item);
        } else {
            ready.push(item);
        }
    }
    if ready.is_empty() {
        BatchClaim::Blocked
    } else {
        BatchClaim::WorkerBatch { ready, remaining }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enqueue_deduplicates_by_operation_id_and_worker_attempt() {
        let mut queue = Vec::new();
        let d1 = json!({
            "kind": "worker",
            "operationId": "op-1",
            "workerId": "w1",
            "execution": {"attempt": 1},
            "status": "completed",
        });
        assert_eq!(
            enqueue_delivery(&mut queue, d1.clone(), 64),
            EnqueueOutcome::Enqueued
        );
        assert_eq!(
            enqueue_delivery(&mut queue, d1, 64),
            EnqueueOutcome::DuplicateIgnored
        );

        let d2 = json!({
            "kind": "worker",
            "operationId": "op-2",
            "workerId": "w1",
            "execution": {"attempt": 2},
            "status": "completed",
        });
        assert_eq!(
            enqueue_delivery(&mut queue, d2, 64),
            EnqueueOutcome::Enqueued
        );
        assert_eq!(queue.len(), 2);
    }

    #[test]
    fn cohort_barrier_does_not_deadlock_when_only_waiting_human_sibling_remains() {
        let mut state = State::default();
        state
            .agents
            .insert("parent".into(), json!({"id": "parent", "status": "idle"}));
        state.agents.insert(
            "w-done".into(),
            json!({
                "id": "w-done",
                "status": "idle",
                "lineage": {
                    "parentAgentId": "parent",
                    "wakeGroupId": "g1",
                    "notifyParent": true,
                    "visibility": "supervised"
                }
            }),
        );
        state.agents.insert(
            "w-stuck".into(),
            json!({
                "id": "w-stuck",
                "status": "running",
                "pendingPermissions": [{"id": "p1", "name": "Bash"}],
                "lineage": {
                    "parentAgentId": "parent",
                    "wakeGroupId": "g1",
                    "notifyParent": true,
                    "visibility": "supervised"
                }
            }),
        );
        let (active_groups, waiting) = active_blocking_groups(&state, "parent");
        assert!(!active_groups.contains("g1"));
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0]["workerId"], "w-stuck");
        assert_eq!(waiting[0]["tools"], json!(["Bash"]));

        let claim = claim_ready_batch(
            &[json!({
                "kind": "worker",
                "workerId": "w-done",
                "wakeGroupId": "g1",
                "status": "completed"
            })],
            &active_groups,
        );
        assert!(matches!(claim, BatchClaim::WorkerBatch { ready, .. } if ready.len() == 1));
    }

    #[test]
    fn read_receipt_consumption_removes_matching_worker_only() {
        let mut queue = vec![
            json!({"kind": "worker", "workerId": "w1", "operationId": "op-1"}),
            json!({"kind": "worker", "workerId": "w2", "operationId": "op-2"}),
            json!({"kind": "peer", "from": "peer-1", "text": "hello"}),
        ];
        let removed = consume_read_deliveries(&mut queue, "w1", Some("op-1"));
        assert_eq!(removed, 1);
        assert_eq!(queue.len(), 2);
        assert_eq!(queue[0]["workerId"], "w2");
        assert_eq!(queue[1]["kind"], "peer");
    }

    #[test]
    fn non_notifying_sibling_does_not_block_cohort_group() {
        let mut state = State::default();
        state
            .agents
            .insert("parent".into(), json!({"id": "parent", "status": "idle"}));
        state.agents.insert(
            "w-notify".into(),
            json!({
                "id": "w-notify",
                "status": "idle",
                "lineage": {
                    "parentAgentId": "parent",
                    "wakeGroupId": "g1",
                    "notifyParent": true,
                    "visibility": "supervised"
                }
            }),
        );
        state.agents.insert(
            "w-silent".into(),
            json!({
                "id": "w-silent",
                "status": "running",
                "lineage": {
                    "parentAgentId": "parent",
                    "wakeGroupId": "g1",
                    "notifyParent": false,
                    "visibility": "supervised"
                }
            }),
        );
        let (active_groups, waiting) = active_blocking_groups(&state, "parent");
        assert!(!active_groups.contains("g1"));
        assert!(waiting.is_empty());

        let claim = claim_ready_batch(
            &[json!({
                "kind": "worker",
                "workerId": "w-notify",
                "wakeGroupId": "g1",
                "status": "completed"
            })],
            &active_groups,
        );
        assert!(matches!(claim, BatchClaim::WorkerBatch { ready, .. } if ready.len() == 1));
    }
}
