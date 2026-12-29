use serde_json::{Value, json};
use std::cmp::Ordering;

pub(crate) struct ElicitationField {
    pub(crate) key: String,
    pub(crate) answer_key: String,
    pub(crate) kind: String,
    pub(crate) choices: Vec<(String, String)>,
}

pub(crate) fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut ab, mut bb) = (a.as_bytes(), b.as_bytes());
    while !ab.is_empty() && !bb.is_empty() {
        if ab[0].is_ascii_digit() && bb[0].is_ascii_digit() {
            let an = ab.iter().take_while(|c| c.is_ascii_digit()).count();
            let bn = bb.iter().take_while(|c| c.is_ascii_digit()).count();
            let a_str = std::str::from_utf8(&ab[..an]).unwrap_or_default();
            let b_str = std::str::from_utf8(&bb[..bn]).unwrap_or_default();
            let a_trim = a_str.trim_start_matches('0');
            let b_trim = b_str.trim_start_matches('0');
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim))
                .then_with(|| an.cmp(&bn));
            if ord != Ordering::Equal {
                return ord;
            }
            ab = &ab[an..];
            bb = &bb[bn..];
        } else {
            let ord = ab[0].cmp(&bb[0]);
            if ord != Ordering::Equal {
                return ord;
            }
            ab = &ab[1..];
            bb = &bb[1..];
        }
    }
    ab.len().cmp(&bb.len())
}

pub(crate) fn safe_url(params: &Value) -> Option<&str> {
    params["url"]
        .as_str()
        .map(str::trim)
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
}

fn push_const_choices(
    list: &[Value],
    choices: &mut Vec<(String, String)>,
    options: &mut Vec<Value>,
) {
    for item in list {
        let Some(val) = item["const"].as_str() else {
            continue;
        };
        let label = item["title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(val);
        let desc = item["description"].as_str().unwrap_or_default();
        choices.push((label.to_owned(), val.to_owned()));
        options.push(json!({"label": label, "description": desc}));
    }
}

fn push_schema_choices(
    field: &Value,
    choices: &mut Vec<(String, String)>,
    options: &mut Vec<Value>,
) {
    if let Some(one_of) = field["oneOf"].as_array() {
        let descriptions: Vec<&str> = one_of
            .iter()
            .filter(|item| item["const"].is_string())
            .map(|item| item["description"].as_str().unwrap_or_default())
            .collect();
        for ((val, title), desc) in super::schema::titled_choices(field)
            .into_iter()
            .zip(descriptions)
        {
            let label = title
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| val.clone());
            options.push(json!({"label": label, "description": desc}));
            choices.push((label, val));
        }
        return;
    }
    for (val, title) in super::schema::titled_choices(field) {
        let label = title
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| val.clone());
        options.push(json!({"label": label, "description": ""}));
        choices.push((label, val));
    }
}

pub(crate) fn form_questions(params: &Value) -> (String, Value, Vec<ElicitationField>) {
    let message = params["message"].as_str().unwrap_or_default().trim();
    let schema = &params["requestedSchema"];
    let required: Vec<String> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let Some(props) = schema["properties"].as_object() else {
        let title = if message.is_empty() {
            "Question"
        } else {
            message
        }
        .to_owned();
        return (title, json!([]), Vec::new());
    };
    let mut keys: Vec<String> = required
        .iter()
        .filter(|k| props.contains_key(*k))
        .cloned()
        .collect();
    let mut rest: Vec<String> = props
        .keys()
        .filter(|k| !keys.contains(k))
        .cloned()
        .collect();
    rest.sort_by(|a, b| natural_cmp(a, b));
    keys.extend(rest);

    let single_field = keys.len() == 1;
    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for key in keys {
        let Some(prop) = props.get(&key) else {
            continue;
        };
        let kind = prop["type"].as_str().unwrap_or("string").to_owned();
        let prop_title = prop["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prop_desc = prop["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (header, question) = match (prop_title, prop_desc) {
            (Some(t), Some(d)) if t != d => (t.to_owned(), d.to_owned()),
            (Some(t), _) => (String::new(), t.to_owned()),
            (None, Some(d)) => (String::new(), d.to_owned()),
            (None, None) => (
                String::new(),
                if single_field && !message.is_empty() {
                    message.to_owned()
                } else {
                    key.clone()
                },
            ),
        };
        let answer_key = if header.is_empty() {
            question.clone()
        } else {
            header.clone()
        };
        let mut choices: Vec<(String, String)> = Vec::new();
        let mut options: Vec<Value> = Vec::new();
        let mut multi = false;
        let mut strict_choices = false;

        if kind == "array" {
            multi = true;
            if let Some(any_of) = prop["items"]["anyOf"].as_array() {
                push_const_choices(any_of, &mut choices, &mut options);
                strict_choices = !options.is_empty();
            } else if prop["items"]["oneOf"].is_array() || prop["items"]["enum"].is_array() {
                push_schema_choices(&prop["items"], &mut choices, &mut options);
                strict_choices = !options.is_empty();
            }
        } else if kind == "boolean" {
            choices.push(("Yes".to_owned(), "true".to_owned()));
            choices.push(("No".to_owned(), "false".to_owned()));
            options.push(json!({"label": "Yes", "description": ""}));
            options.push(json!({"label": "No", "description": ""}));
            strict_choices = true;
        } else if prop["oneOf"].is_array() || prop["enum"].is_array() {
            push_schema_choices(prop, &mut choices, &mut options);
            strict_choices = !options.is_empty();
        }

        let label_for = |raw: &str| -> String {
            choices
                .iter()
                .find(|(_, val)| val == raw)
                .map(|(label, _)| label.clone())
                .unwrap_or_else(|| raw.to_owned())
        };
        let default = match &prop["default"] {
            Value::String(s) => json!(label_for(s)),
            Value::Bool(b) => json!(if *b { "Yes" } else { "No" }),
            Value::Number(n) => json!(n.to_string()),
            Value::Array(arr) => Value::Array(
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| json!(label_for(s)))
                    .collect(),
            ),
            _ => Value::Null,
        };
        let is_required = required.contains(&key);
        let mut q = json!({
            "id": key,
            "header": header,
            "question": question,
            "options": options,
            "multiSelect": multi,
            "required": is_required,
            "allowOther": !strict_choices,
        });
        if !default.is_null() {
            q["default"] = default;
        }
        questions.push(q);
        fields.push(ElicitationField {
            key,
            answer_key,
            kind,
            choices,
        });
    }

    let schema_title = schema["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = if !message.is_empty() {
        message.to_owned()
    } else if let Some(t) = schema_title {
        t.to_owned()
    } else {
        "Question".to_owned()
    };
    (title, Value::Array(questions), fields)
}

pub(crate) fn form_content(fields: &[ElicitationField], response: &Value) -> Value {
    let values = response["updatedInput"]["values"].as_object();
    let answers = response["updatedInput"]["answers"].as_object();
    let mut content = serde_json::Map::new();
    for field in fields {
        let raw = values
            .and_then(|v| v.get(&field.key).or_else(|| v.get(&field.answer_key)))
            .or_else(|| {
                answers.and_then(|a| a.get(&field.answer_key).or_else(|| a.get(&field.key)))
            });
        let Some(raw) = raw else {
            continue;
        };
        let map_choice = |s: &str| -> String {
            field
                .choices
                .iter()
                .find(|(label, val)| label == s || val == s)
                .map(|(_, val)| val.clone())
                .unwrap_or_else(|| s.to_owned())
        };
        match field.kind.as_str() {
            "array" => {
                let picked: Vec<Value> = match raw {
                    Value::Array(list) => list
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| json!(map_choice(s)))
                        .collect(),
                    Value::String(s) => {
                        let s = s.trim();
                        if s.is_empty() {
                            Vec::new()
                        } else if field.choices.iter().any(|(l, v)| l == s || v == s) {
                            vec![json!(map_choice(s))]
                        } else {
                            s.split(", ")
                                .map(str::trim)
                                .filter(|part| !part.is_empty())
                                .map(|part| json!(map_choice(part)))
                                .collect()
                        }
                    }
                    _ => Vec::new(),
                };
                if !picked.is_empty() {
                    content.insert(field.key.clone(), Value::Array(picked));
                }
            }
            "boolean" => {
                let val = match raw {
                    Value::Bool(b) => Some(*b),
                    Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                        "true" | "yes" | "是" | "1" => Some(true),
                        "false" | "no" | "否" | "0" => Some(false),
                        _ => None,
                    },
                    _ => None,
                };
                if let Some(b) = val {
                    content.insert(field.key.clone(), json!(b));
                }
            }
            "integer" => {
                let val = match raw {
                    Value::Number(n) => n.as_i64(),
                    Value::String(s) => s.trim().parse::<i64>().ok(),
                    _ => None,
                };
                if let Some(n) = val {
                    content.insert(field.key.clone(), json!(n));
                }
            }
            "number" => {
                let val = match raw {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
                    _ => None,
                };
                if let Some(n) = val {
                    content.insert(field.key.clone(), json!(n));
                }
            }
            _ => {
                let text = match raw {
                    Value::String(s) => s.trim().to_owned(),
                    Value::Array(list) => list
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", "),
                    _ => String::new(),
                };
                if !text.is_empty() {
                    content.insert(field.key.clone(), json!(map_choice(&text)));
                }
            }
        }
    }
    Value::Object(content)
}

#[cfg(test)]
mod tests {
    use super::{form_content, form_questions, natural_cmp, safe_url};
    use serde_json::json;
    use std::cmp::Ordering;

    #[test]
    fn natural_cmp_orders_embedded_numbers() {
        assert_eq!(natural_cmp("q2", "q10"), Ordering::Less);
        assert_eq!(natural_cmp("q01", "q1"), Ordering::Greater);
        assert_eq!(natural_cmp("alpha", "beta"), Ordering::Less);
    }

    #[test]
    fn safe_url_accepts_only_http_and_https() {
        assert_eq!(
            safe_url(&json!({"url": "  https://example.com/auth  "})),
            Some("https://example.com/auth")
        );
        assert_eq!(
            safe_url(&json!({"url": "http://localhost:8080/cb"})),
            Some("http://localhost:8080/cb")
        );
        assert_eq!(safe_url(&json!({"url": "javascript:alert(1)"})), None);
        assert_eq!(safe_url(&json!({"url": "file:///etc/passwd"})), None);
        assert_eq!(safe_url(&json!({})), None);
    }

    #[test]
    fn form_questions_and_content_preserve_schema_variants() {
        let params = json!({
            "message": "Configure",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q10": {
                        "type": "number",
                        "title": "Ratio",
                        "default": 1.5
                    },
                    "q2": {
                        "type": "string",
                        "title": "Scope",
                        "enum": ["local", "global"],
                        "enumNames": ["Local project", "Global"]
                    },
                    "tags": {
                        "type": "array",
                        "title": "Tags",
                        "items": {
                            "enum": ["a", "b"]
                        },
                        "default": ["a"]
                    },
                    "styled": {
                        "type": "string",
                        "title": "Style",
                        "description": "Pick a visual style",
                        "oneOf": [
                            {"const": "min", "title": "Minimal", "description": "Less chrome"},
                            {"const": "full", "title": "", "description": "Everything"}
                        ]
                    },
                    "multi_one_of": {
                        "type": "array",
                        "title": "Targets",
                        "items": {
                            "oneOf": [
                                {"const": "mac", "title": "macOS", "description": "Apple desktop"}
                            ]
                        }
                    }
                },
                "required": ["styled"]
            }
        });
        let (title, questions, fields) = form_questions(&params);
        assert_eq!(title, "Configure");
        let list = questions.as_array().unwrap();
        let ids: Vec<_> = list.iter().map(|q| q["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["styled", "multi_one_of", "q2", "q10", "tags"]);
        assert_eq!(list[0]["header"], "Style");
        assert_eq!(list[0]["question"], "Pick a visual style");
        assert_eq!(
            list[0]["options"],
            json!([
                {"label": "Minimal", "description": "Less chrome"},
                {"label": "full", "description": "Everything"}
            ])
        );
        assert_eq!(
            list[1]["options"],
            json!([{"label": "macOS", "description": "Apple desktop"}])
        );
        assert_eq!(
            list[2]["options"],
            json!([
                {"label": "Local project", "description": ""},
                {"label": "Global", "description": ""}
            ])
        );
        assert_eq!(list[3]["default"], "1.5");
        assert_eq!(list[4]["default"], json!(["a"]));

        let content = form_content(
            &fields,
            &json!({
                "updatedInput": {
                    "values": {
                        "styled": "Minimal",
                        "multi_one_of": ["macOS"],
                        "q2": "Local project",
                        "q10": "2.25",
                        "tags": "a, b"
                    }
                }
            }),
        );
        assert_eq!(
            content,
            json!({
                "styled": "min",
                "multi_one_of": ["mac"],
                "q2": "local",
                "q10": 2.25,
                "tags": ["a", "b"]
            })
        );
    }
}
