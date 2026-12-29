//! Host preferences for experiments. Only the two provider-backed experiments
//! need resolving per family. Product settings can live alongside them.
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};

#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) struct Experiments {
    pub suggestions: bool,
    pub background_compaction: Option<bool>,
}

/// Shared by the host and its CLI runner. The host decides synchronously
/// during Event::Idle whether the user is expected to reply to this turn.
#[derive(Default)]
pub(crate) struct SessionExperiments {
    pub settings: Cell<Experiments>,
    pub awaiting_user: Cell<bool>,
}

pub(crate) type LiveExperiments = Rc<SessionExperiments>;

impl SessionExperiments {
    pub fn should_predict(&self) -> bool {
        self.awaiting_user.get() && self.settings.get().suggestions
    }
}

impl Experiments {
    pub fn for_agent(config: &Value, agent: &Value, family: &str) -> Self {
        let settings = &config["experiments"];
        let interactive = !agent["parentAgentId"].is_string()
            && !agent["lineage"]["parentAgentId"].is_string()
            && !agent["labels"]["aries.schedule-id"].is_string();
        Self {
            suggestions: interactive
                && settings["promptSuggestions"][family]
                    .as_bool()
                    .unwrap_or_else(|| {
                        crate::provider::experiment_support(family)
                            .is_some_and(|support| support.default_prompt_suggestions)
                    }),
            background_compaction: settings["backgroundCompaction"][family].as_bool(),
        }
    }
}

/// The phone can read and change a single preference without receiving the
/// rest of config.json (which can contain provider credentials).
pub(crate) fn patch(request: &Value) -> Result<Value, String> {
    let name = request["experiment"].as_str().unwrap_or_default();
    let Some(value) = request.get("value") else {
        return Err("Missing experimental setting".into());
    };
    if name == "habitSuggestions" {
        let field = request["field"].as_str().unwrap_or_default();
        return match field {
            "enabled" if value.is_boolean() => {
                Ok(json!({"experiments":{"habitSuggestions":{"enabled":value}}}))
            }
            "model" if value.is_null() => Ok(json!({
                "experiments": {
                    "habitSuggestions": {
                        "provider": Value::Null,
                        "model": Value::Null
                    }
                }
            })),
            "model" if value.is_object() => {
                let provider = value["provider"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 80 && !s.contains(char::is_control))
                    .ok_or("Invalid habit suggestions provider")?;
                let model = match value.get("model") {
                    None | Some(Value::Null) => Value::Null,
                    Some(v) => {
                        let s = v
                            .as_str()
                            .map(str::trim)
                            .ok_or("Invalid habit suggestions model")?;
                        if s.is_empty() {
                            Value::Null
                        } else if s.len() <= 120 && !s.contains(char::is_control) {
                            json!(s)
                        } else {
                            return Err("Invalid habit suggestions model".into());
                        }
                    }
                };
                Ok(json!({
                    "experiments": {
                        "habitSuggestions": {
                            "provider": provider,
                            "model": model
                        }
                    }
                }))
            }
            _ => Err("Invalid experimental setting".into()),
        };
    }
    let family = request["family"].as_str().unwrap_or_default();
    let support = crate::provider::experiment_support(family);
    match name {
        "promptSuggestions"
            if value.is_boolean() && support.is_some_and(|s| s.supports_prompt_suggestions) => {}
        "backgroundCompaction"
            if (value.is_boolean() || value.is_null())
                && support.is_some_and(|s| s.supports_background_compaction) => {}
        _ => return Err("Invalid experimental setting".into()),
    }
    Ok(json!({"experiments":{(name):{(family):value}}}))
}

/// A prediction is a short draft. Don't offer a slash command or model
/// routing directive as the user's next message.
pub(crate) fn draft(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty()
        && !text.starts_with(['/', '@'])
        && !text.eq_ignore_ascii_case("NONE")
        && !text.contains(char::is_control)
        && text.chars().count() <= 240)
        .then(|| text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_preserve_claude_and_never_opt_in_other_families() {
        for family in ["claude", "codex", "grok", "gemini", "antigravity"] {
            let flags = Experiments::for_agent(&Value::Null, &json!({}), family);
            assert_eq!(flags.suggestions, family == "claude");
            assert_eq!(flags.background_compaction, None);
        }
        let config = json!({"experiments":{"promptSuggestions":{"codex":true}}});
        for agent in [
            json!({"parentAgentId":"parent"}),
            json!({"labels":{"aries.schedule-id":"job"}}),
        ] {
            assert!(!Experiments::for_agent(&config, &agent, "codex").suggestions);
        }
    }

    #[test]
    fn only_a_single_supported_preference_is_updated() {
        assert!(patch(&json!({"experiment":"promptSuggestions","family":"codex"})).is_err());
        assert!(
            patch(&json!({"experiment":"promptSuggestions","family":"codex","value":"false"}))
                .is_err()
        );
        assert!(
            patch(&json!({"experiment":"backgroundCompaction","family":"claude","value":true}))
                .is_err()
        );
        assert_eq!(
            patch(&json!({"experiment":"backgroundCompaction","family":"grok","value":null}))
                .unwrap(),
            json!({"experiments":{"backgroundCompaction":{"grok":null}}})
        );
        assert_eq!(
            patch(&json!({"experiment":"habitSuggestions","field":"enabled","value":true}))
                .unwrap(),
            json!({"experiments":{"habitSuggestions":{"enabled":true}}})
        );
        assert_eq!(
            patch(&json!({
                "experiment":"habitSuggestions",
                "field":"model",
                "value":{"provider":"claude","model":"claude-haiku-4-5"}
            }))
            .unwrap(),
            json!({"experiments":{"habitSuggestions":{"provider":"claude","model":"claude-haiku-4-5"}}})
        );
        assert_eq!(
            patch(&json!({"experiment":"habitSuggestions","field":"model","value":null})).unwrap(),
            json!({"experiments":{"habitSuggestions":{"provider":null,"model":null}}})
        );
        assert!(
            patch(
                &json!({"experiment":"habitSuggestions","field":"model","value":{"provider":""}})
            )
            .is_err()
        );
        assert!(
            patch(&json!({"experiment":"habitSuggestions","field":"enabled","value":"true"}))
                .is_err()
        );
    }

    #[test]
    fn suggestions_only_offer_plain_text() {
        for invalid in [
            "",
            " NONE ",
            "@gpt run this",
            "/clear",
            "a\nb",
            &"a".repeat(241),
        ] {
            assert!(draft(&json!(invalid)).is_none());
        }
        assert_eq!(draft(&json!("  运行测试  ")).as_deref(), Some("运行测试"));
    }
}
