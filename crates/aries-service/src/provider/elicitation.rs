//! An MCP server's elicitation (`elicitation/create`), as Codex
//! (`mcpServer/elicitation/request`) and Claude Code (`control_request`
//! `elicitation`) pass it on: shown as a permission card whose answers are
//! the choices the request offers (once, for this session, always), and
//! the card's answer turned back into the MCP response. Servers such as
//! Codex's app approvals and computer use ask on every call and expect the
//! client to say how long a yes lasts (`_meta.persist`). Modeled on T3
//! Code's `CodexMcpElicitation`.
//!
//! The card collects consent only: it cannot fill in a form, so a request
//! whose required fields an approval does not answer is cancelled, and a
//! URL request (sign in somewhere) is cancelled rather than declined, which
//! some servers would keep as the user's refusal.

use serde_json::{Value, json};

/// How long a yes lasts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grant {
    Once,
    Session,
    Always,
}

impl Grant {
    fn persist(self) -> Option<&'static str> {
        match self {
            Grant::Once => None,
            Grant::Session => Some("session"),
            Grant::Always => Some("always"),
        }
    }
}

/// The lasting yes a word names (`"session"`, `"Always allow Safari"`).
fn lasting(word: &str) -> Option<Grant> {
    let word = word.to_lowercase();
    if word.contains("session") {
        Some(Grant::Session)
    } else if ["always", "permanent", "forever", "persistent"]
        .iter()
        .any(|w| word.contains(w))
    {
        Some(Grant::Always)
    } else {
        None
    }
}

/// The form's fields, for a form request.
fn fields(params: &Value) -> Option<&serde_json::Map<String, Value>> {
    if params["mode"] == "url" {
        return None;
    }
    params["requestedSchema"]["properties"].as_object()
}

/// A field's choices: `(value, label)`.
fn choices(field: &Value) -> Vec<(String, Option<String>)> {
    if let Some(one_of) = field["oneOf"].as_array() {
        return one_of
            .iter()
            .filter_map(|o| {
                Some((
                    o["const"].as_str()?.to_owned(),
                    o["title"].as_str().map(str::to_owned),
                ))
            })
            .collect();
    }
    let names = field["enumNames"].as_array();
    field["enum"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(i, v)| {
            Some((
                v.as_str()?.to_owned(),
                names
                    .and_then(|n| n.get(i))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            ))
        })
        .collect()
}

/// Whether a boolean field asks to remember the answer.
fn remembers(key: &str, field: &Value) -> bool {
    lasting(key).is_some()
        || key.eq_ignore_ascii_case("persist")
        || field["title"].as_str().and_then(lasting).is_some()
        || field["description"].as_str().and_then(lasting).is_some()
}

/// The app or server a request is about, for the card's title.
pub fn subject(params: &Value) -> String {
    let meta = &params["_meta"];
    [
        &meta["app_name"],
        &meta["appName"],
        &meta["app"],
        &meta["target"]["app"],
        &meta["target"]["name"],
        &meta["tool_params"]["app_name"],
        &meta["tool_params"]["app"],
        &meta["connector_name"],
        &meta["connectorName"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|s| !s.trim().is_empty())
    .map(str::to_owned)
    .unwrap_or_else(|| {
        params["serverName"]
            .as_str()
            .unwrap_or("MCP server")
            .to_owned()
    })
}

/// The card's answers: allow once, the lasting ones the request offers,
/// and deny.
pub fn actions(params: &Value) -> Value {
    let mut lasting_labels: Vec<(Grant, String)> = Vec::new();
    // A label the form gives beats the plain one.
    fn offer(all: &mut Vec<(Grant, String)>, grant: Grant, label: Option<String>) {
        let label = label.filter(|l| !l.trim().is_empty());
        if let Some(had) = all.iter_mut().find(|(g, _)| *g == grant) {
            if let Some(label) = label {
                had.1 = label;
            }
            return;
        }
        let label = label.unwrap_or_else(|| {
            match grant {
                Grant::Session => "Allow for this session",
                _ => "Always allow",
            }
            .to_owned()
        });
        all.push((grant, label));
    }
    let meta = &params["_meta"];
    let persist: Vec<&str> = match &meta["persist"] {
        Value::String(s) => vec![s.as_str()],
        Value::Array(all) => all.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    for word in persist {
        if let Some(grant) = lasting(word) {
            offer(&mut lasting_labels, grant, None);
        }
    }
    if meta["allowPersistentApproval"] == true {
        offer(&mut lasting_labels, Grant::Always, None);
    }
    for (key, field) in fields(params).into_iter().flatten() {
        for (value, label) in choices(field) {
            if let Some(grant) = lasting(&value) {
                offer(&mut lasting_labels, grant, label);
            }
        }
        if field["type"] == "boolean" && remembers(key, field) {
            offer(
                &mut lasting_labels,
                Grant::Always,
                field["title"].as_str().map(str::to_owned),
            );
        }
    }
    lasting_labels.sort_by_key(|(g, _)| *g == Grant::Always);
    let mut out = vec![json!({"id":"allow","label":"Allow","behavior":"allow"})];
    for (grant, label) in lasting_labels {
        if response(params, Some(grant))["action"] == "accept" {
            let id = if grant == Grant::Session {
                "allow_session"
            } else {
                "allow_always"
            };
            out.push(json!({"id":id,"label":label,"behavior":"allow"}));
        }
    }
    out.push(json!({"id":"deny","label":"Deny","behavior":"deny"}));
    Value::Array(out)
}

/// The grant a card's answer gives: `None` for a no.
pub fn grant_of(response: &Value) -> Option<Grant> {
    if response["behavior"] != "allow" {
        return None;
    }
    Some(match response["selectedActionId"].as_str() {
        Some("allow_session") => Grant::Session,
        Some("allow_always") => Grant::Always,
        _ => Grant::Once,
    })
}

/// The MCP response to `params` for a yes that lasts as `grant`, or a no
/// (`None`).
pub fn response(params: &Value, grant: Option<Grant>) -> Value {
    let Some(grant) = grant else {
        return json!({"action":"decline"});
    };
    if params["mode"] == "url" {
        return json!({"action":"cancel"});
    }
    let form = fields(params);
    let mut content = serde_json::Map::new();
    for (key, field) in form.into_iter().flatten() {
        let options = choices(field);
        let chosen = options.iter().find(|(value, _)| match grant.persist() {
            Some(_) => lasting(value) == Some(grant),
            None => is_once(value) && lasting(value).is_none(),
        });
        if let Some((value, _)) = chosen {
            content.insert(key.clone(), json!(value));
        } else if field["type"] == "boolean" && remembers(key, field) {
            content.insert(key.clone(), json!(grant == Grant::Always));
        } else if !field["default"].is_null() {
            content.insert(key.clone(), field["default"].clone());
        }
    }
    let required = params["requestedSchema"]["required"].as_array();
    if required
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|key| !content.contains_key(key))
    {
        return json!({"action":"cancel"});
    }
    let mut out = json!({"action":"accept"});
    if let Some(persist) = grant.persist() {
        out["_meta"] = json!({"persist": persist});
    }
    if form.is_some() {
        out["content"] = Value::Object(content);
    }
    out
}

/// A choice that means "yes, this once".
fn is_once(value: &str) -> bool {
    let v = value.trim().to_lowercase().replace(['_', '-'], " ");
    let words: Vec<&str> = v.split_whitespace().collect();
    match words.as_slice() {
        [first, rest @ ..] if ["once", "accept", "approve", "allow"].contains(first) => {
            matches!(rest, [] | ["once"] | ["once", "only"] | ["this", "time"])
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn safari() -> Value {
        json!({
            "mode": "form",
            "message": "Allow ChatGPT to use Safari?",
            "serverName": "computer-use",
            "threadId": "t1",
            "_meta": {"app_name": "Safari", "persist": ["session", "always"]},
            "requestedSchema": {
                "type": "object",
                "properties": {"approval": {"type": "string", "oneOf": [
                    {"const": "once", "title": "Allow once"},
                    {"const": "session", "title": "Allow for this session"},
                    {"const": "always", "title": "Always allow Safari"}
                ]}},
                "required": ["approval"]
            }
        })
    }

    #[test]
    fn offers_the_lasting_answers_the_request_has() {
        let request = safari();
        assert_eq!(subject(&request), "Safari");
        let ids: Vec<_> = actions(&request)
            .as_array()
            .unwrap()
            .iter()
            .map(|a| (a["id"].clone(), a["label"].clone()))
            .collect();
        assert_eq!(
            ids,
            vec![
                (json!("allow"), json!("Allow")),
                (json!("allow_session"), json!("Allow for this session")),
                (json!("allow_always"), json!("Always allow Safari")),
                (json!("deny"), json!("Deny")),
            ]
        );
    }

    #[test]
    fn answers_with_the_forms_own_choice() {
        let request = safari();
        assert_eq!(
            response(&request, Some(Grant::Once)),
            json!({"action":"accept","content":{"approval":"once"}})
        );
        assert_eq!(
            response(&request, Some(Grant::Session)),
            json!({"action":"accept","_meta":{"persist":"session"},"content":{"approval":"session"}})
        );
        assert_eq!(
            response(&request, Some(Grant::Always)),
            json!({"action":"accept","_meta":{"persist":"always"},"content":{"approval":"always"}})
        );
        assert_eq!(response(&request, None), json!({"action":"decline"}));
    }

    #[test]
    fn a_form_it_cannot_fill_is_cancelled() {
        let mut request = safari();
        request["requestedSchema"] = json!({"type":"object",
            "properties":{"email":{"type":"string","format":"email"}},"required":["email"]});
        assert_eq!(
            response(&request, Some(Grant::Once)),
            json!({"action":"cancel"})
        );
        // And offers no lasting answer it could not give.
        assert_eq!(actions(&request).as_array().unwrap().len(), 2);
    }

    #[test]
    fn a_url_request_is_cancelled_not_refused() {
        let request = json!({"mode":"url","message":"Sign in","serverName":"x",
            "url":"https://example.com","elicitationId":"e1"});
        assert_eq!(
            response(&request, Some(Grant::Once)),
            json!({"action":"cancel"})
        );
        assert_eq!(subject(&request), "x");
    }

    #[test]
    fn an_empty_approval_is_accepted_without_content() {
        let request = json!({"mode":"form","message":"Run tool?","serverName":"cua-driver",
            "_meta":{"persist":"session"}});
        assert_eq!(
            response(&request, Some(Grant::Session)),
            json!({"action":"accept","_meta":{"persist":"session"}})
        );
        assert_eq!(
            grant_of(&json!({"behavior":"allow","selectedActionId":"allow_session"})),
            Some(Grant::Session)
        );
        assert_eq!(grant_of(&json!({"behavior":"deny"})), None);
    }
}
