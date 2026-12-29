use super::model::{CodexState, Entry, Source, Tokens, rfc3339};
use serde_json::Value;
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};

pub(crate) const DEFAULT_CHUNK: usize = 8 << 20;
pub(crate) const DEFAULT_LONGEST_LINE: usize = 64 << 20;
const MIN_BUF: usize = 4096;

fn json_u64(obj: &serde_json::Map<String, Value>, key: &str) -> u64 {
    match obj.get(key) {
        Some(Value::Number(n)) => n
            .as_u64()
            .or_else(|| {
                n.as_f64()
                    .filter(|x| x.is_finite() && *x >= 0.0)
                    .map(|x| x as u64)
            })
            .unwrap_or(0),
        _ => 0,
    }
}

fn json_opt_u64(obj: &serde_json::Map<String, Value>, key: &str) -> Option<u64> {
    match obj.get(key) {
        Some(Value::Number(n)) => n.as_u64().or_else(|| {
            n.as_f64()
                .filter(|x| x.is_finite() && *x >= 0.0)
                .map(|x| x as u64)
        }),
        _ => None,
    }
}

pub(crate) fn claude_line(line: &str) -> Option<Entry> {
    if !line.contains("\"assistant\"") || !line.contains("\"usage\"") {
        return None;
    }
    let Value::Object(v) = serde_json::from_str::<Value>(line).ok()? else {
        return None;
    };
    if v.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let msg = v.get("message")?.as_object()?;
    let usage = msg.get("usage")?.as_object()?;
    let model = msg.get("model")?.as_str()?;
    if model.starts_with('<') {
        return None;
    }
    let tokens = Tokens {
        input: json_u64(usage, "input_tokens"),
        output: json_u64(usage, "output_tokens"),
        cache_read: json_u64(usage, "cache_read_input_tokens"),
        cache_write: json_u64(usage, "cache_creation_input_tokens"),
    };
    if tokens.total() == 0 {
        return None;
    }
    let at = v
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(rfc3339)?;
    let key = msg.get("id").and_then(Value::as_str).map(|id| {
        let req = v.get("requestId").and_then(Value::as_str).unwrap_or("");
        format!("claude\0{id}\0{req}")
    });
    Some(Entry {
        at,
        source: Source::Claude,
        model: model.to_owned(),
        tokens,
        key,
    })
}

pub(crate) fn codex_line(state: &mut CodexState, line: &str) -> Option<Entry> {
    if !line.contains("\"token_count\"") && !line.contains("\"turn_context\"") {
        return None;
    }
    let Value::Object(v) = serde_json::from_str::<Value>(line).ok()? else {
        return None;
    };
    let payload = v.get("payload")?.as_object()?;
    let kind = v.get("type").and_then(Value::as_str)?;
    if kind == "turn_context" {
        if let Some(model) = payload.get("model").and_then(Value::as_str) {
            state.model = Some(model.to_owned());
        }
        return None;
    }
    if kind != "event_msg" || payload.get("type").and_then(Value::as_str) != Some("token_count") {
        return None;
    }
    let info = payload.get("info")?.as_object()?;
    let total = info
        .get("total_token_usage")
        .and_then(Value::as_object)
        .and_then(|u| json_opt_u64(u, "total_tokens"));
    if total.is_some() && total == state.last_total {
        return None;
    }
    state.last_total = total;
    let last = info.get("last_token_usage")?.as_object()?;
    let cached = json_u64(last, "cached_input_tokens");
    let written = json_u64(last, "cache_write_input_tokens");
    let tokens = Tokens {
        input: json_u64(last, "input_tokens")
            .saturating_sub(cached)
            .saturating_sub(written),
        output: json_u64(last, "output_tokens"),
        cache_read: cached,
        cache_write: written,
    };
    if tokens.total() == 0 {
        return None;
    }
    let stamp = v.get("timestamp")?.as_str()?;
    let at = rfc3339(stamp)?;
    Some(Entry {
        at,
        source: Source::Codex,
        model: state.model.clone().unwrap_or_else(|| "unknown".to_owned()),
        tokens,
        key: Some(format!("codex\0{stamp}\0{}", total.unwrap_or(0))),
    })
}

fn emit_line(raw: &[u8], longest: usize, on_line: &mut impl FnMut(&str)) {
    if raw.is_empty() || raw.len() > longest {
        return;
    }
    match std::str::from_utf8(raw) {
        Ok(text) => on_line(text),
        Err(_) => {
            let lossy = String::from_utf8_lossy(raw);
            on_line(&lossy);
        }
    }
}

fn emit_lines(bytes: &[u8], longest: usize, on_line: &mut impl FnMut(&str)) {
    for raw in bytes.split(|&b| b == b'\n') {
        emit_line(raw, longest, on_line);
    }
}

pub(crate) fn read_lines(
    path: &Path,
    from: u64,
    to: u64,
    chunk: usize,
    longest: usize,
    mut on_line: impl FnMut(&str),
) -> io::Result<u64> {
    if to <= from {
        return Ok(from);
    }
    let chunk = chunk.max(1);
    let buf_size = (to - from).max(MIN_BUF as u64).min(chunk as u64) as usize;
    let mut file = File::open(path)?;
    if from > 0 {
        file.seek(SeekFrom::Start(from))?;
    }
    let mut buf = vec![0u8; buf_size];
    let mut carry: Vec<u8> = Vec::new();
    let mut skipping = false;
    let mut consumed = from;
    let mut at = from;
    while at < to {
        let want = ((to - at) as usize).min(buf_size);
        let n = file.read(&mut buf[..want])?;
        if n == 0 {
            break;
        }
        let base = at;
        at += n as u64;
        let part = &buf[..n];
        let mut start = 0usize;
        if skipping {
            let Some(nl) = part.iter().position(|&b| b == b'\n') else {
                continue;
            };
            start = nl + 1;
            skipping = false;
            consumed = base + start as u64;
        }
        let Some(rel_end) = part[start..].iter().rposition(|&b| b == b'\n') else {
            let tail = &part[start..];
            if carry.len().saturating_add(tail.len()) > longest {
                carry.clear();
                skipping = true;
            } else {
                carry.extend_from_slice(tail);
            }
            continue;
        };
        let end = start + rel_end;
        let body = &part[start..=end];
        if carry.is_empty() {
            emit_lines(body, longest, &mut on_line);
        } else {
            let first_nl = body.iter().position(|&b| b == b'\n').unwrap_or(body.len());
            if carry.len().saturating_add(first_nl) <= longest {
                carry.extend_from_slice(&body[..first_nl]);
                emit_line(&carry, longest, &mut on_line);
            }
            carry.clear();
            if first_nl + 1 < body.len() {
                emit_lines(&body[first_nl + 1..], longest, &mut on_line);
            }
        }
        if end + 1 < part.len() {
            let rem = &part[end + 1..];
            if rem.len() > longest {
                skipping = true;
            } else {
                carry.extend_from_slice(rem);
            }
        }
        consumed = base + (end + 1) as u64;
    }
    Ok(consumed)
}
