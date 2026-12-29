use serde_json::{Value, json};
use std::path::{Component, Path};

pub(super) const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let ok = |segment: &str| {
        !segment.is_empty()
            && segment.len() <= 100
            && segment != "."
            && segment != ".."
            && segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    ok(owner) && ok(name)
}

pub(crate) fn repo_of_remote(remote: &str) -> Option<String> {
    let trimmed = remote.trim();
    let rest = trimmed
        .strip_prefix("git@github.com:")
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))
        .or_else(|| trimmed.strip_prefix("https://github.com/"))?;
    let stripped = rest.trim_end_matches('/');
    let repo = stripped.strip_suffix(".git").unwrap_or(stripped);
    valid_repo(repo).then(|| repo.to_owned())
}

pub(super) fn valid_folder(path: &str) -> bool {
    path.starts_with('/')
        && !path.contains('\0')
        && !Path::new(path)
            .components()
            .any(|component| matches!(component, Component::ParentDir))
}

pub(super) fn positive_int(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return (n > 0).then_some(n);
    }
    let f = value.as_f64()?;
    (f.is_finite() && (1.0..=9_007_199_254_740_991.0).contains(&f) && f.fract() == 0.0)
        .then_some(f as u64)
}

pub(super) fn clamp_limit(value: &Value) -> u64 {
    let Some(raw) = value.as_f64().filter(|n| n.is_finite()) else {
        return 80;
    };
    let floored = raw.floor();
    if floored == 0.0 {
        80
    } else if floored < 1.0 {
        1
    } else if floored > 500.0 {
        500
    } else {
        floored as u64
    }
}

pub(super) fn field_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

pub(super) fn field_i64(value: &Value, key: &str) -> i64 {
    value[key]
        .as_i64()
        .or_else(|| value[key].as_u64().and_then(|n| i64::try_from(n).ok()))
        .unwrap_or(0)
}

pub(super) fn field_arr<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or(&[])
}

pub(super) fn names(labels: &[Value]) -> Vec<String> {
    labels
        .iter()
        .map(|label| field_str(label, "name"))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(super) fn login(value: &Value) -> &str {
    field_str(&value["author"], "login")
}

fn non_empty<'a>(primary: &'a str, fallback: &'a str) -> &'a str {
    if primary.is_empty() {
        fallback
    } else {
        primary
    }
}

pub(crate) fn discussion(value: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = field_arr(value, "comments")
        .iter()
        .map(|comment| {
            json!({
                "author": login(comment),
                "body": field_str(comment, "body"),
                "at": field_str(comment, "createdAt"),
                "review": "",
            })
        })
        .collect();
    for review in field_arr(value, "reviews") {
        let state = field_str(review, "state");
        let body = field_str(review, "body");
        if body.trim().is_empty() && state != "APPROVED" && state != "CHANGES_REQUESTED" {
            continue;
        }
        out.push(json!({
            "author": login(review),
            "body": body,
            "at": field_str(review, "submittedAt"),
            "review": state,
        }));
    }
    out.sort_by(|a, b| field_str(a, "at").cmp(field_str(b, "at")));
    out
}

pub(crate) fn check_json(check: &Value) -> Value {
    let ended = field_str(check, "conclusion").to_ascii_uppercase();
    let state = field_str(check, "state").to_ascii_uppercase();
    let how = if ended == "SUCCESS" || state == "SUCCESS" {
        "passed"
    } else if matches!(
        ended.as_str(),
        "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
    ) || matches!(state.as_str(), "FAILURE" | "ERROR")
    {
        "failed"
    } else if matches!(ended.as_str(), "SKIPPED" | "NEUTRAL" | "STALE") {
        "skipped"
    } else {
        "running"
    };
    json!({
        "name": non_empty(field_str(check, "name"), field_str(check, "context")),
        "workflow": field_str(check, "workflowName"),
        "state": how,
        "url": non_empty(field_str(check, "detailsUrl"), field_str(check, "targetUrl")),
    })
}

pub(crate) fn shows(action: &str, view: &Value) -> bool {
    let state = field_str(view, "state").to_ascii_uppercase();
    match action {
        "merge" | "squash" | "rebase" => state == "MERGED",
        "close" => state == "CLOSED",
        "reopen" => state == "OPEN",
        "draft" => view["draft"] == Value::Bool(true),
        "ready" => view["draft"] == Value::Bool(false),
        _ => true,
    }
}

pub(super) fn truncate_patch(mut patch: String) -> (String, bool) {
    if patch.len() <= MAX_DIFF_BYTES {
        return (patch, false);
    }
    let mut end = MAX_DIFF_BYTES;
    while end > 0 && !patch.is_char_boundary(end) {
        end -= 1;
    }
    patch.truncate(end);
    if let Some(cut) = patch.rfind("\ndiff --git ")
        && cut > 0
    {
        patch.truncate(cut + 1);
    }
    (patch, true)
}
