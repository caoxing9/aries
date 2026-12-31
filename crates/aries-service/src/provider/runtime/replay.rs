use serde_json::Value;
use std::path::Path;

pub fn earlier(record: &Path, limit: usize) -> Option<String> {
    let timeline = crate::timeline::Timeline::load(record.to_path_buf()).ok()?;
    let said: Vec<(&str, String)> = timeline
        .resident_items()
        .filter_map(|item| match item["type"].as_str() {
            Some("user_message") => format_earlier_user_message(item).map(|text| ("User", text)),
            Some("assistant_message") => item["text"]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(|text| ("Assistant", text.to_owned())),
            _ => None,
        })
        .collect();
    let last = said.iter().rposition(|(who, _)| *who == "User")?;
    let mut lines = Vec::new();
    let mut length = 0;
    for (who, text) in said[..last].iter().rev() {
        let line = format!("{who}: {}", text.trim());
        length += line.chars().count();
        if length > limit && !lines.is_empty() {
            break;
        }
        lines.push(line);
    }
    if lines.is_empty() {
        return None;
    }
    lines.reverse();
    Some(lines.join("\n\n"))
}

fn format_diff_stat(diff: &Value) -> Option<String> {
    if let Some(text) = diff.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(text.to_owned());
    }
    let obj = diff.as_object()?;
    let additions = obj.get("additions").and_then(Value::as_u64).unwrap_or(0);
    let deletions = obj.get("deletions").and_then(Value::as_u64).unwrap_or(0);
    let files: Vec<&str> = obj
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .collect();
    if additions == 0 && deletions == 0 && files.is_empty() {
        return None;
    }
    if files.is_empty() {
        Some(format!("+{additions}/-{deletions}"))
    } else {
        let shown: Vec<&str> = files.iter().copied().take(8).collect();
        let more = files.len().saturating_sub(shown.len());
        if more > 0 {
            Some(format!(
                "+{additions}/-{deletions} ({}, +{more} more)",
                shown.join(", ")
            ))
        } else {
            Some(format!("+{additions}/-{deletions} ({})", shown.join(", ")))
        }
    }
}

fn format_orchestration_worker(worker: &Value) -> Option<String> {
    if !worker.is_object() {
        return None;
    }
    let label = worker["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            worker["workerId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("worker");
    let provider = worker["provider"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let status = worker["status"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let mut summary = match provider {
        Some(provider) => format!("- {label} ({provider}): {status}"),
        None => format!("- {label}: {status}"),
    };
    if let Some(diff) = worker.get("diffStat").and_then(format_diff_stat) {
        summary.push_str(&format!(" | diff: {diff}"));
    }
    if let Some(error) = worker["error"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        summary.push_str(&format!(" | error: {error}"));
    }
    Some(summary)
}

fn format_earlier_user_message(item: &Value) -> Option<String> {
    let base = item["text"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let workers: Vec<String> = if item["source"].as_str() == Some("orchestration") {
        item.pointer("/orchestration/workers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(format_orchestration_worker)
            .collect()
    } else {
        Vec::new()
    };
    if workers.is_empty() {
        return base.map(str::to_owned);
    }
    let worker_block = format!("[orchestration workers]\n{}", workers.join("\n"));
    match base {
        Some(text) => Some(format!("{text}\n{worker_block}")),
        None => Some(worker_block),
    }
}
