use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, BufReader},
    path::PathBuf,
};

const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;
const CODEX_SEARCH_DEPTH: usize = 6;

pub(super) fn valid_session_id(session: &str) -> bool {
    !session.is_empty()
        && session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub(super) fn claude_folder(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

pub(super) fn claude_roots(settings: &Value) -> Vec<PathBuf> {
    let configured = settings
        .pointer("/env/CLAUDE_CONFIG_DIR")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::var("CLAUDE_CONFIG_DIR")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    if let Some(configured) = configured {
        return configured
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|dir| PathBuf::from(dir).join("projects"))
            .collect();
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    vec![
        home.join(".config").join("claude").join("projects"),
        home.join(".claude").join("projects"),
    ]
}

pub(super) fn codex_roots(settings: &Value) -> Vec<PathBuf> {
    let base = crate::models::kept(settings, "CODEX_HOME", ".codex");
    vec![base.join("sessions"), base.join("archived_sessions")]
}

pub(super) fn claude_record(settings: &Value, session: &str) -> Option<PathBuf> {
    if !valid_session_id(session) {
        return None;
    }
    let name = format!("{session}.jsonl");
    for root in claude_roots(settings) {
        if let Some(found) = super::find(&root, 1, &|found| found == name) {
            return Some(found);
        }
    }
    None
}

pub(super) fn codex_record(settings: &Value, session: &str) -> Option<PathBuf> {
    if !valid_session_id(session) {
        return None;
    }
    let lower_session = session.to_ascii_lowercase();
    let exact = format!("{lower_session}.jsonl");
    let rollout_tail = format!("-{lower_session}.jsonl");
    for root in codex_roots(settings) {
        let matches = |name: &str| {
            name == exact || (name.starts_with("rollout-") && name.ends_with(&rollout_tail))
        };
        if let Some(found) = super::find(&root, CODEX_SEARCH_DEPTH, &|name| {
            matches(&name.to_ascii_lowercase())
        })
        .or_else(|| {
            super::find(&root, CODEX_SEARCH_DEPTH, &|name| {
                name.to_ascii_lowercase()
                    .strip_suffix(".zst")
                    .is_some_and(matches)
            })
        }) {
            return Some(found);
        }
    }
    None
}

pub fn record_for_cwd(family: &str, settings: &Value, cwd: &str, session: &str) -> Option<PathBuf> {
    if !valid_session_id(session) {
        return None;
    }
    match family {
        "claude" => {
            if !cwd.is_empty() {
                let folder = claude_folder(cwd);
                let file = format!("{session}.jsonl");
                for root in claude_roots(settings) {
                    let candidate = root.join(&folder).join(&file);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
            claude_record(settings, session)
        }
        "codex" => codex_record(settings, session),
        _ => None,
    }
}

fn normalized_words(text: &str) -> String {
    text.replace("</image>", " ")
        .replace("<image>", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<Option<bool>> {
    buf.clear();
    let mut read_any = false;
    let mut oversized = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(read_any.then_some(oversized));
        }
        read_any = true;
        let (consume, done, segment) = match available.iter().position(|&b| b == b'\n') {
            Some(pos) => (pos + 1, true, &available[..pos]),
            None => (available.len(), false, available),
        };
        if !oversized {
            if buf.len().saturating_add(segment.len()) > max_bytes {
                buf.clear();
                oversized = true;
            } else {
                buf.extend_from_slice(segment);
            }
        }
        reader.consume(consume);
        if done {
            return Ok(Some(oversized));
        }
    }
}

pub fn claude_pictures(settings: &Value, session: &str, message: &str) -> Vec<Value> {
    if message.is_empty() {
        return Vec::new();
    }
    let Some(path) = claude_record(settings, session) else {
        return Vec::new();
    };
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let needle = format!("\"uuid\":\"{message}\"");
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf = Vec::new();
    while let Ok(Some(oversized)) = read_bounded_line(&mut reader, &mut buf, MAX_LINE_BYTES) {
        if oversized || buf.is_empty() {
            continue;
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        if !line.contains(&needle) {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["uuid"].as_str() != Some(message) {
            continue;
        }
        return entry["message"]["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "image" && block["source"]["type"] == "base64")
            .filter_map(|block| {
                let mime = block["source"]["media_type"].as_str()?;
                let data = block["source"]["data"].as_str()?;
                mime.starts_with("image/")
                    .then(|| json!({"mimeType":mime,"data":data}))
            })
            .collect();
    }
    Vec::new()
}

pub fn codex_pictures(settings: &Value, session: &str, message: &str, text: &str) -> Vec<Value> {
    let trimmed = text.trim();
    if message.is_empty() && trimmed.is_empty() {
        return Vec::new();
    }
    let Some(path) = codex_record(settings, session) else {
        return Vec::new();
    };
    let Ok(file) = super::stream::reader(&path) else {
        return Vec::new();
    };
    let normalized_target = if trimmed.is_empty() {
        String::new()
    } else {
        normalized_words(trimmed)
    };
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf = Vec::new();
    let mut matched = Vec::new();
    while let Ok(Some(oversized)) = read_bounded_line(&mut reader, &mut buf, MAX_LINE_BYTES) {
        if oversized || buf.is_empty() {
            continue;
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        if !line.contains("\"input_image\"") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let payload = &entry["payload"];
        if payload["role"].as_str() != Some("user") {
            continue;
        }
        let Some(content) = payload["content"].as_array() else {
            continue;
        };
        let same_id = !message.is_empty() && payload["id"].as_str() == Some(message);
        let texts: Vec<&str> = content
            .iter()
            .filter(|block| block["type"].as_str() == Some("input_text"))
            .filter_map(|block| block["text"].as_str())
            .collect();
        let same_words = !trimmed.is_empty()
            && !texts.is_empty()
            && (texts.iter().any(|part| part.trim() == trimmed)
                || (!normalized_target.is_empty()
                    && normalized_words(&texts.join(" ")) == normalized_target));
        if !same_id && !same_words {
            continue;
        }
        let found: Vec<Value> = content
            .iter()
            .filter(|block| block["type"].as_str() == Some("input_image"))
            .filter_map(|block| block["image_url"].as_str())
            .filter_map(crate::pictures::parse_data_url)
            .collect();
        if !found.is_empty() {
            matched = found;
        }
    }
    matched
}
