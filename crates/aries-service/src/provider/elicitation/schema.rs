use serde_json::Value;

pub(crate) fn titled_choices(field: &Value) -> Vec<(String, Option<String>)> {
    if let Some(one_of) = field["oneOf"].as_array() {
        return one_of
            .iter()
            .filter_map(|option| {
                Some((
                    option["const"].as_str()?.to_owned(),
                    option["title"].as_str().map(str::to_owned),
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
        .filter_map(|(index, value)| {
            Some((
                value.as_str()?.to_owned(),
                names
                    .and_then(|labels| labels.get(index))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::titled_choices;
    use serde_json::json;

    #[test]
    fn parses_one_of_and_enum_with_optional_names() {
        let one_of = json!({
            "type": "string",
            "oneOf": [
                {"const": "once", "title": "Allow once"},
                {"const": "always"},
                {"const": 42, "title": "Ignored non-string"}
            ]
        });
        assert_eq!(
            titled_choices(&one_of),
            vec![
                ("once".to_owned(), Some("Allow once".to_owned())),
                ("always".to_owned(), None),
            ]
        );

        let enum_named = json!({
            "type": "string",
            "enum": ["once", "session", "always"],
            "enumNames": ["Once", "For session"]
        });
        assert_eq!(
            titled_choices(&enum_named),
            vec![
                ("once".to_owned(), Some("Once".to_owned())),
                ("session".to_owned(), Some("For session".to_owned())),
                ("always".to_owned(), None),
            ]
        );

        assert!(titled_choices(&json!({"type": "string"})).is_empty());
    }
}
