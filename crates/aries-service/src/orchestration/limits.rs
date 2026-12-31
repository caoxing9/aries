use super::{DEFAULT_MAX_CONSECUTIVE_FAILURES, DEFAULT_MAX_DEPTH, DEFAULT_MAX_WORKERS_PER_GROUP};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub depth: u8,
    pub group: usize,
    pub failures: u64,
}

impl Limits {
    pub fn from_config(config: &Value) -> Self {
        let read = |key: &str, max| {
            config["orchestration"][key]
                .as_u64()
                .filter(|n| (1..=max).contains(n))
        };
        Self {
            depth: read("maxDepth", u8::MAX.into()).map_or(DEFAULT_MAX_DEPTH, |n| n as u8),
            group: read("maxWorkersPerGroup", i32::MAX as u64)
                .map_or(DEFAULT_MAX_WORKERS_PER_GROUP, |n| n as usize),
            failures: read("maxConsecutiveFailures", i32::MAX as u64)
                .unwrap_or(DEFAULT_MAX_CONSECUTIVE_FAILURES),
        }
    }

    pub fn at(home: Option<&Path>) -> Self {
        Self::from_config(
            &home
                .and_then(|path| crate::config::read(path).ok())
                .unwrap_or_default(),
        )
    }

    pub fn validate(changes: &Value) -> Result<(), String> {
        for (key, max) in [
            ("maxDepth", u8::MAX as u64),
            ("maxWorkersPerGroup", i32::MAX as u64),
            ("maxConsecutiveFailures", i32::MAX as u64),
        ] {
            let value = &changes["orchestration"][key];
            if !value.is_null() && !value.as_u64().is_some_and(|n| (1..=max).contains(&n)) {
                return Err(format!(
                    "orchestration.{key} must be an integer between 1 and {max}"
                ));
            }
        }
        Ok(())
    }

    pub fn sync_failure_limit(self, agent: &mut Value) -> bool {
        if agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) == 0
            || agent["workerFailureLimit"] == self.failures
        {
            return false;
        }
        agent["workerFailureLimit"] = json!(self.failures);
        true
    }
}

pub(crate) fn paused_after_failures(agent: &Value) -> bool {
    agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
        >= agent["workerFailureLimit"]
            .as_u64()
            .unwrap_or(DEFAULT_MAX_CONSECUTIVE_FAILURES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config,
        orchestration::{tree::can_auto_wake_from_workers, wiring::can_orchestrate_in},
        state::State,
    };

    #[test]
    fn configurable_limits_follow_settings_and_ignore_display_role() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut state = State::default();
        state.agents.insert(
            "agent".into(),
            json!({"id":"agent","consecutiveWorkerFailures":3,
            "lineage":{"role":"reviewer","depth":4,"isolation":"shared-rw"}}),
        );
        assert!(!can_orchestrate_in(Some(home), &state, "agent"));
        assert!(!can_auto_wake_from_workers(&state, "agent"));
        let cfg = config::update(home,&json!({"orchestration":{"maxDepth":6,"maxWorkersPerGroup":7,"maxConsecutiveFailures":5}})).unwrap();
        let limits = Limits::from_config(&cfg);
        assert_eq!((limits.depth, limits.group, limits.failures), (6, 7, 5));
        assert!(limits.sync_failure_limit(state.agents.get_mut("agent").unwrap()));
        assert!(can_orchestrate_in(Some(home), &state, "agent"));
        assert!(can_auto_wake_from_workers(&state, "agent"));
        state.agents.get_mut("agent").unwrap()["lineage"]["isolation"] = json!("shared-readonly");
        assert!(!can_orchestrate_in(Some(home), &state, "agent"));
        for (key, value) in [
            ("maxDepth", json!(256)),
            ("maxDepth", json!(0)),
            ("maxWorkersPerGroup", json!(-1)),
            ("maxConsecutiveFailures", json!(0.5)),
        ] {
            assert!(config::update(home, &json!({"orchestration":{(key):value}})).is_err());
            assert_eq!(config::read(home).unwrap(), cfg);
        }
    }
}
