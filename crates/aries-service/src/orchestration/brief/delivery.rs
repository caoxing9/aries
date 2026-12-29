use serde_json::{Value, json};

fn parse_delivery_status(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "completed" => Some("completed"),
        "interrupted" => Some("interrupted"),
        "failed" => Some("failed"),
        "canceled" => Some("canceled"),
        _ => None,
    }
}

fn parse_single_delivery_line(first: &str) -> Option<Value> {
    let prefix = first.get(..14)?;
    if !prefix.eq_ignore_ascii_case("Worker result:") {
        return None;
    }
    let body = first[14..].trim();
    let without_close = body.strip_suffix(')')?;
    let (before_paren, inside) = without_close.rsplit_once('(')?;
    if !before_paren.chars().last().is_some_and(char::is_whitespace) || inside.contains(')') {
        return None;
    }
    let label = before_paren.trim();
    let (provider_raw, status_raw) = inside.split_once(',')?;
    let provider = provider_raw.trim();
    let status = parse_delivery_status(status_raw)?;
    if label.is_empty() || provider.is_empty() {
        return None;
    }
    Some(json!({
        "workerId": "",
        "label": label,
        "provider": provider,
        "status": status,
    }))
}

fn is_coalesced_delivery_header(first: &str) -> bool {
    const PREFIX: &str = "Coalesced results from ";
    const SUFFIX: &str = " workers";
    if first.len() <= PREFIX.len() + SUFFIX.len() {
        return false;
    }
    let Some(head) = first.get(..PREFIX.len()) else {
        return false;
    };
    let Some(tail) = first.get(first.len() - SUFFIX.len()..) else {
        return false;
    };
    if !head.eq_ignore_ascii_case(PREFIX) || !tail.eq_ignore_ascii_case(SUFFIX) {
        return false;
    }
    let digits = &first[PREFIX.len()..first.len() - SUFFIX.len()];
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn parse_coalesced_delivery_bullet(line: &str) -> Option<Value> {
    let rest = line.strip_prefix('-')?.trim_start();
    let (left, status_raw) = rest.rsplit_once('·')?;
    let status = parse_delivery_status(status_raw)?;
    let without_close = left.trim_end().strip_suffix(')')?;
    let (before_paren, who_raw) = without_close.rsplit_once('(')?;
    if !before_paren.chars().last().is_some_and(char::is_whitespace) || who_raw.contains(')') {
        return None;
    }
    let label = before_paren.trim();
    let who = who_raw.trim();
    if label.is_empty() || who.is_empty() {
        return None;
    }
    let (provider, model) = match who.split_once('/') {
        Some((p, after)) if !p.is_empty() => {
            let m = after.rsplit('/').next().unwrap_or(after);
            (p, (!m.is_empty()).then_some(m))
        }
        _ => (who, None),
    };
    let mut entry = json!({
        "workerId": "",
        "label": label,
        "provider": provider,
        "status": status,
    });
    if let Some(m) = model {
        entry["model"] = json!(m);
    }
    Some(entry)
}

pub(super) fn backfill_orchestration_delivery(item: &mut Value) {
    let orch = item.get("orchestration");
    let absent = orch.is_none_or(Value::is_null);
    if !absent {
        let Some(obj) = orch.and_then(Value::as_object) else {
            return;
        };
        if obj
            .get("workers")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty())
            || obj
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
        {
            return;
        }
    }
    let Some(text) = item["text"].as_str() else {
        return;
    };
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let Some(&first) = lines.first() else {
        return;
    };
    let workers = if let Some(single) = parse_single_delivery_line(first) {
        vec![single]
    } else if is_coalesced_delivery_header(first) {
        let parsed: Vec<Value> = lines[1..]
            .iter()
            .filter_map(|line| parse_coalesced_delivery_bullet(line))
            .collect();
        if !parsed.is_empty() {
            parsed
        } else if absent {
            vec![json!({
                "workerId": "",
                "label": first,
                "provider": "",
                "status": "completed",
            })]
        } else {
            return;
        }
    } else if absent {
        vec![json!({
            "workerId": "",
            "label": first,
            "provider": "",
            "status": "completed",
        })]
    } else {
        return;
    };
    if absent {
        item["orchestration"] = json!({"workers": workers});
    } else if let Some(obj) = item.get_mut("orchestration").and_then(Value::as_object_mut) {
        obj.insert("workers".into(), Value::Array(workers));
    }
}
