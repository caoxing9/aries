use super::super::acp::wire::pick_permission_option;
use super::super::elicitation::form::safe_url;
pub(super) use super::super::elicitation::form::{
    ElicitationField, form_content as elicitation_content, form_questions as elicitation_form,
};
use super::super::{Emit, Event, auto_resolve_at};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) enum Ask {
    Permission {
        request: Value,
        options: Value,
    },
    Elicitation {
        request: Value,
        fields: Vec<ElicitationField>,
    },
    UrlElicitation {
        request: Value,
    },
    PromptQuestion {
        questions: Vec<(String, String, String)>,
    },
}

pub(super) struct PendingAsks {
    pub(super) map: HashMap<String, Ask>,
}

impl PendingAsks {
    pub(super) fn new() -> Self {
        Self {
            map: HashMap::new(),
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub(super) fn insert(&mut self, id: String, ask: Ask) {
        self.map.insert(id, ask);
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<Ask> {
        self.map.remove(id)
    }

    pub(super) fn take_all(&mut self) -> HashMap<String, Ask> {
        std::mem::take(&mut self.map)
    }

    pub(super) fn settle_all(&mut self, emit: &mut Emit) {
        for id in std::mem::take(&mut self.map).into_keys() {
            emit(Event::Settled(id));
        }
    }

    pub(super) fn settle_prompt_questions(&mut self, emit: &mut Emit) {
        self.map.retain(|id, ask| {
            if matches!(ask, Ask::PromptQuestion { .. }) {
                emit(Event::Settled(id.clone()));
                false
            } else {
                true
            }
        });
    }
}

pub(super) fn is_ask_question(call: &Value) -> bool {
    let title = call["title"].as_str().unwrap_or_default();
    let named = title == "ask_question" || title.ends_with("ask_question");
    named
        && call["rawInput"]["questions"]
            .as_array()
            .is_some_and(|list| !list.is_empty())
}

pub(super) fn ask_question_items(call: &Value) -> (Value, Vec<(String, String, String)>) {
    let mut out = Vec::new();
    let mut meta = Vec::new();
    for (i, q) in call["rawInput"]["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let text = q["question"].as_str().unwrap_or_default().trim().to_owned();
        if text.is_empty() {
            continue;
        }
        let id = q["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("q{}", i + 1));
        let header = q["header"].as_str().unwrap_or_default().trim().to_owned();
        let answer_key = if header.is_empty() {
            text.clone()
        } else {
            header.clone()
        };
        let options: Vec<Value> = q["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|opt| {
                if let Some(label) = opt.as_str() {
                    let label = label.trim();
                    (!label.is_empty()).then(|| json!({"label": label, "description": ""}))
                } else {
                    let label = opt["label"].as_str().or_else(|| opt["title"].as_str())?;
                    Some(json!({
                        "label": label,
                        "description": opt["description"].as_str().unwrap_or_default(),
                    }))
                }
            })
            .collect();
        let multi = q["is_multi_select"]
            .as_bool()
            .or_else(|| q["multiSelect"].as_bool())
            .unwrap_or(false);
        out.push(json!({
            "id": id,
            "header": header,
            "question": text,
            "options": options,
            "multiSelect": multi,
            "required": true,
            "allowOther": true,
        }));
        meta.push((id, answer_key, text));
    }
    (Value::Array(out), meta)
}

pub(super) fn format_question_reply(
    questions: &[(String, String, String)],
    response: &Value,
) -> String {
    let values = response["updatedInput"]["values"].as_object();
    let answers = response["updatedInput"]["answers"].as_object();
    let answer_of = |(id, answer_key, text): &(String, String, String)| -> String {
        let raw = values
            .and_then(|v| {
                v.get(id)
                    .or_else(|| v.get(answer_key))
                    .or_else(|| v.get(text))
            })
            .or_else(|| {
                answers.and_then(|a| {
                    a.get(answer_key)
                        .or_else(|| a.get(text))
                        .or_else(|| a.get(id))
                })
            });
        match raw {
            Some(Value::Array(list)) => list
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", "),
            Some(Value::String(s)) => s.trim().to_owned(),
            _ => String::new(),
        }
    };
    if questions.len() == 1 {
        return answer_of(&questions[0]);
    }
    questions
        .iter()
        .enumerate()
        .map(|(i, q)| format!("{}. {}: {}", i + 1, q.2, answer_of(q)))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn build_permission_response(options: &Value, response: &Value) -> Value {
    let allowed = response["behavior"] == "allow";
    let picked = response["selectedActionId"].as_str();
    let outcome = if allowed
        && let Some(option) = picked.filter(|picked| {
            options
                .as_array()
                .into_iter()
                .flatten()
                .any(|option| option["optionId"].as_str() == Some(*picked))
        }) {
        json!({"outcome": "selected", "optionId": option})
    } else {
        pick_permission_option(options, allowed, picked)
    };
    json!({"outcome": outcome})
}

pub(super) fn build_cancel_payload(ask: &Ask) -> Option<(Value, Value)> {
    match ask {
        Ask::Permission { request, .. } => Some((
            request.clone(),
            json!({"outcome": {"outcome": "cancelled"}}),
        )),
        Ask::Elicitation { request, .. } | Ask::UrlElicitation { request } => {
            Some((request.clone(), json!({"action": "cancel"})))
        }
        Ask::PromptQuestion { .. } => None,
    }
}

pub(super) fn build_elicitation_card(
    request: &Value,
    params: &Value,
    start_mode: &str,
) -> Result<(String, Value, Ask), &'static str> {
    match params["mode"].as_str() {
        Some("form") => {
            let (title, questions, fields) = elicitation_form(params);
            let asked = crate::state::id();
            let mut payload = json!({
                "id": asked,
                "provider": "antigravity",
                "name": "ask_question",
                "kind": "question",
                "title": title,
                "input": {"questions": questions},
                "detail": Value::Null,
                "actions": []
            });
            if start_mode != "plan" {
                payload["autoResolveAt"] = json!(auto_resolve_at());
            }
            Ok((
                asked,
                payload,
                Ask::Elicitation {
                    request: request.clone(),
                    fields,
                },
            ))
        }
        Some("url") => {
            let Some(url) = safe_url(params) else {
                return Err("URL elicitation requires an http or https URL");
            };
            let message = params["message"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Complete this step in your browser, then continue.");
            let title = params["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Authorization required");
            let asked = crate::state::id();
            let payload = json!({
                "id": asked,
                "provider": "antigravity",
                "name": "elicitation_url",
                "kind": "url",
                "title": title,
                "description": message,
                "input": {
                    "url": url,
                    "message": message,
                    "elicitationId": params["elicitationId"],
                },
                "detail": {"type": "fetch", "url": url},
                "actions": [
                    {"id": "accept", "label": "I've completed it", "behavior": "allow"},
                    {"id": "decline", "label": "Decline", "behavior": "deny"}
                ]
            });
            Ok((
                asked,
                payload,
                Ask::UrlElicitation {
                    request: request.clone(),
                },
            ))
        }
        _ => Err("Only form and url elicitation are supported"),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Ask, PendingAsks, build_cancel_payload, build_elicitation_card, build_permission_response,
    };
    use crate::provider::{Emit, Event};
    use serde_json::json;
    use std::cell::RefCell;
    use std::rc::Rc;

    #[test]
    fn permission_response_preserves_interaction_option_id_and_kind_fallback() {
        let interaction = json!([
            {"optionId": "opt_a", "name": "Proceed"},
            {"optionId": "opt_b", "name": "Skip"}
        ]);
        assert_eq!(
            build_permission_response(
                &interaction,
                &json!({"behavior": "allow", "selectedActionId": "opt_b"})
            ),
            json!({"outcome": {"outcome": "selected", "optionId": "opt_b"}})
        );
        assert_eq!(
            build_permission_response(&interaction, &json!({"behavior": "deny"})),
            json!({"outcome": {"outcome": "cancelled"}})
        );

        let tool_options = json!([
            {"optionId": "once_id", "kind": "allow_once"},
            {"optionId": "always_id", "kind": "allow_always"},
            {"optionId": "reject_id", "kind": "reject_once"}
        ]);
        assert_eq!(
            build_permission_response(
                &tool_options,
                &json!({"behavior": "allow", "selectedActionId": "allow"})
            ),
            json!({"outcome": {"outcome": "selected", "optionId": "once_id"}})
        );
        assert_eq!(
            build_permission_response(
                &tool_options,
                &json!({"behavior": "allow", "selectedActionId": "allow_always"})
            ),
            json!({"outcome": {"outcome": "selected", "optionId": "always_id"}})
        );
        assert_eq!(
            build_permission_response(
                &tool_options,
                &json!({"behavior": "deny", "selectedActionId": "deny"})
            ),
            json!({"outcome": {"outcome": "selected", "optionId": "reject_id"}})
        );
    }

    #[test]
    fn cancel_payload_matches_each_ask_variant() {
        assert_eq!(
            build_cancel_payload(&Ask::Permission {
                request: json!(1),
                options: json!([]),
            }),
            Some((json!(1), json!({"outcome": {"outcome": "cancelled"}})))
        );
        assert_eq!(
            build_cancel_payload(&Ask::Elicitation {
                request: json!(2),
                fields: Vec::new(),
            }),
            Some((json!(2), json!({"action": "cancel"})))
        );
        assert_eq!(
            build_cancel_payload(&Ask::UrlElicitation { request: json!(3) }),
            Some((json!(3), json!({"action": "cancel"})))
        );
        assert_eq!(
            build_cancel_payload(&Ask::PromptQuestion {
                questions: Vec::new(),
            }),
            None
        );
    }

    #[test]
    fn elicitation_card_handles_form_url_and_invalid_modes() {
        let form_params = json!({
            "mode": "form",
            "message": "Need input",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "title": "Name"}
                }
            }
        });
        let (id, payload, ask) =
            build_elicitation_card(&json!(7), &form_params, "default").unwrap();
        assert_eq!(payload["id"], id);
        assert_eq!(payload["kind"], "question");
        assert!(payload["autoResolveAt"].is_i64());
        assert!(matches!(ask, Ask::Elicitation { .. }));

        let (_, plan_payload, _) = build_elicitation_card(&json!(8), &form_params, "plan").unwrap();
        assert!(plan_payload.get("autoResolveAt").is_none());

        let url_params = json!({
            "mode": "url",
            "url": "https://example.com/oauth",
            "elicitationId": "el_1"
        });
        let (url_id, url_payload, url_ask) =
            build_elicitation_card(&json!(9), &url_params, "default").unwrap();
        assert_eq!(url_payload["id"], url_id);
        assert_eq!(url_payload["kind"], "url");
        assert_eq!(url_payload["title"], "Authorization required");
        assert_eq!(
            url_payload["description"],
            "Complete this step in your browser, then continue."
        );
        assert_eq!(url_payload["input"]["elicitationId"], "el_1");
        assert!(matches!(url_ask, Ask::UrlElicitation { .. }));

        assert_eq!(
            build_elicitation_card(
                &json!(10),
                &json!({"mode": "url", "url": "ftp://example.com"}),
                "default"
            )
            .err(),
            Some("URL elicitation requires an http or https URL")
        );
        assert_eq!(
            build_elicitation_card(&json!(11), &json!({"mode": "other"}), "default").err(),
            Some("Only form and url elicitation are supported")
        );
    }

    #[test]
    fn pending_asks_settles_prompt_questions_and_all() {
        let settled = Rc::new(RefCell::new(Vec::new()));
        let sink = settled.clone();
        let mut emit: Emit = Box::new(move |event| {
            if let Event::Settled(id) = event {
                sink.borrow_mut().push(id);
            }
        });
        let mut pending = PendingAsks::new();
        pending.insert(
            "p1".to_owned(),
            Ask::PromptQuestion {
                questions: Vec::new(),
            },
        );
        pending.insert("u1".to_owned(), Ask::UrlElicitation { request: json!(1) });

        pending.settle_prompt_questions(&mut emit);
        assert_eq!(*settled.borrow(), vec!["p1".to_owned()]);
        assert!(!pending.is_empty());

        pending.settle_all(&mut emit);
        assert_eq!(*settled.borrow(), vec!["p1".to_owned(), "u1".to_owned()]);
        assert!(pending.is_empty());
    }
}
