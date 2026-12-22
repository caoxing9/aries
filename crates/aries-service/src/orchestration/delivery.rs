//! Deliverable and settlement state transitions.
//!
//! Worktree and isolated-directory metadata remains on `lineage` for wire
//! compatibility. All mutations go through this module so apply, cleanup,
//! reconciliation, and restart recovery share the same transition semantics.

use super::*;

fn lineage(agent: &mut Value) -> &mut serde_json::Map<String, Value> {
    if !agent["lineage"].is_object() {
        agent["lineage"] = json!({});
    }
    agent["lineage"].as_object_mut().expect("lineage object")
}

pub(crate) fn set_diff_stat(agent: &mut Value, diff: Value) {
    lineage(agent).insert("diffStat".into(), diff);
}

pub(crate) fn set_artifacts(agent: &mut Value, artifacts: Value) {
    lineage(agent).insert("artifacts".into(), artifacts);
}

pub(crate) fn set_applied_paths(agent: &mut Value, paths: Value) {
    lineage(agent).insert("appliedPaths".into(), paths);
}

pub(crate) fn clear_cleaning(agent: &mut Value) {
    lineage(agent).remove("cleaning");
}

pub(crate) fn mark_applied(
    agent: &mut Value,
    applied_paths: Value,
    diff_stat: Option<Value>,
    removed: bool,
) {
    let lineage = lineage(agent);
    lineage.insert("appliedPaths".into(), applied_paths);
    if let Some(diff) = diff_stat {
        lineage.insert("diffStat".into(), diff);
    }
    let timestamp = now();
    lineage.insert("appliedAt".into(), timestamp.clone());
    lineage.insert("settledAt".into(), timestamp);
    lineage.insert("settledReason".into(), json!("applied"));
    if removed {
        lineage.insert("worktreeRemoved".into(), json!(true));
    }
}

pub(crate) fn mark_settled(agent: &mut Value, reason: &str, removed: bool) {
    let lineage = lineage(agent);
    lineage.insert("settledAt".into(), now());
    lineage.insert("settledReason".into(), json!(reason));
    if removed {
        lineage.insert("worktreeRemoved".into(), json!(true));
    }
}

pub(crate) fn mark_removed(agent: &mut Value, reason: &str) {
    let lineage = lineage(agent);
    lineage.remove("cleaning");
    lineage.remove("settling");
    lineage.insert("worktreeRemoved".into(), json!(true));
    if lineage.get("settledAt").is_none_or(Value::is_null) {
        lineage.insert("settledAt".into(), now());
    }
    if lineage.get("settledReason").is_none_or(Value::is_null) {
        lineage.insert("settledReason".into(), json!(reason));
    }
}

pub(crate) fn undo_settlement(agent: &mut Value) {
    let lineage = lineage(agent);
    lineage.remove("appliedAt");
    lineage.remove("settledAt");
    lineage.remove("settledReason");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settlement_transitions_share_one_compatibility_projection() {
        let mut worker = json!({"lineage": {}});
        mark_applied(&mut worker, json!(["src/lib.rs"]), None, false);
        assert_eq!(worker["lineage"]["appliedPaths"], json!(["src/lib.rs"]));
        assert_eq!(worker["lineage"]["settledReason"], "applied");
        assert!(worker["lineage"]["settledAt"].is_string());

        undo_settlement(&mut worker);
        assert!(worker["lineage"]["settledAt"].is_null());
        assert!(worker["lineage"]["settledReason"].is_null());

        mark_removed(&mut worker, "cleaned");
        assert_eq!(worker["lineage"]["worktreeRemoved"], true);
        assert_eq!(worker["lineage"]["settledReason"], "cleaned");
    }
}
