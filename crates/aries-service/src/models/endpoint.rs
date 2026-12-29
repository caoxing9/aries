use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(18);

fn valid_http_url(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    let Some(rest) = rest else {
        return false;
    };
    !rest.is_empty()
        && !rest.starts_with('/')
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn ends_with_version_segment(root: &str) -> bool {
    root.rsplit_once('/').is_some_and(|(_, seg)| {
        seg.strip_prefix('v')
            .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
    })
}

pub(crate) fn model_list_urls(base: &str, endpoint: &str) -> Vec<String> {
    if base != "claude" && base != "codex" {
        return Vec::new();
    }
    let url = endpoint.trim().trim_end_matches('/');
    if !valid_http_url(url) {
        return Vec::new();
    }
    let mut roots = vec![url];
    if base == "claude"
        && let Some(beside) = url
            .strip_suffix("/api/anthropic")
            .or_else(|| url.strip_suffix("/anthropic"))
        && beside != url
        && valid_http_url(beside)
    {
        roots.push(beside);
    }
    let mut out = Vec::new();
    let mut add = |candidate: String| {
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    };
    for root in roots {
        if base == "codex" || ends_with_version_segment(root) {
            add(format!("{root}/models"));
            add(format!("{root}/v1/models"));
        } else {
            add(format!("{root}/v1/models"));
            add(format!("{root}/models"));
        }
    }
    out
}

pub(crate) fn model_ids_of(body: &Value) -> Option<Vec<String>> {
    let list = match body {
        Value::Array(items) => items,
        Value::Object(map) => {
            let candidate = map
                .get("data")
                .filter(|v| !v.is_null())
                .or_else(|| map.get("models").filter(|v| !v.is_null()))?;
            candidate.as_array()?
        }
        _ => return None,
    };
    let mut out = Vec::new();
    for item in list {
        let raw = match item {
            Value::String(s) => Some(s.as_str()),
            Value::Object(map) => map
                .get("id")
                .filter(|v| !v.is_null())
                .or_else(|| map.get("name").filter(|v| !v.is_null()))
                .and_then(Value::as_str),
            _ => None,
        };
        if let Some(raw) = raw {
            let trimmed = raw.trim();
            let id = trimmed.strip_prefix("models/").unwrap_or(trimmed);
            if !id.is_empty()
                && !id.chars().any(char::is_whitespace)
                && !out.iter().any(|existing| existing == id)
            {
                out.push(id.to_owned());
            }
        }
    }
    Some(out)
}

fn curl_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn build_curl_config(url: &str, base: &str, token: &str) -> String {
    let mut lines = vec![
        format!("url = {}", curl_quote(url)),
        format!("header = {}", curl_quote("Accept: application/json")),
    ];
    if !token.is_empty() {
        lines.push(format!(
            "header = {}",
            curl_quote(&format!("Authorization: Bearer {token}"))
        ));
        if base == "claude" {
            lines.push(format!(
                "header = {}",
                curl_quote(&format!("x-api-key: {token}"))
            ));
            lines.push(format!(
                "header = {}",
                curl_quote("anthropic-version: 2023-06-01")
            ));
        }
    }
    lines.push(String::new());
    lines.join("\n")
}

enum ReadError {
    Io(std::io::Error),
    TooLarge,
}

async fn read_capped<R: AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();
    let mut limited = (&mut reader).take(limit as u64 + 1);
    limited.read_to_end(&mut out).await.map_err(ReadError::Io)?;
    if out.len() > limit {
        return Err(ReadError::TooLarge);
    }
    Ok(out)
}

fn last_non_empty_line(text: &str) -> Option<String> {
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned)
}

async fn curl_request(url: &str, base: &str, token: &str) -> Result<(u16, String), String> {
    let config = build_curl_config(url, base, token);
    let mut cmd = Command::new("curl");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .args([
            "-sSL",
            "--globoff",
            "--proto",
            "=http,https",
            "--proto-redir",
            "=http,https",
            "--max-time",
            "15",
            "-w",
            "\n%{http_code}",
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut stdin = child.stdin.take().ok_or("No curl stdin")?;
    let stdout = child.stdout.take().ok_or("No curl stdout")?;
    let stderr = child.stderr.take().ok_or("No curl stderr")?;
    let outcome = timeout(REQUEST_TIMEOUT, async {
        stdin
            .write_all(config.as_bytes())
            .await
            .map_err(|error| error.to_string())?;
        stdin.shutdown().await.map_err(|error| error.to_string())?;
        drop(stdin);
        let (out_bytes, err_bytes) = tokio::try_join!(
            read_capped(stdout, MAX_RESPONSE_BYTES),
            read_capped(stderr, MAX_RESPONSE_BYTES),
        )
        .map_err(|err| match err {
            ReadError::TooLarge => "Response exceeded 16 MiB".to_owned(),
            ReadError::Io(io) => io.to_string(),
        })?;
        let status = child.wait().await.map_err(|error| error.to_string())?;
        Ok((
            status,
            String::from_utf8_lossy(&out_bytes).into_owned(),
            String::from_utf8_lossy(&err_bytes).into_owned(),
        ))
    })
    .await;
    let raw = match outcome {
        Ok(Ok((status, out, _))) if status.success() => out,
        Ok(Ok((status, _, err))) => {
            return Err(
                last_non_empty_line(&err).unwrap_or_else(|| format!("curl failed ({status})"))
            );
        }
        Ok(Err(error)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(error);
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err("Request timed out".to_owned());
        }
    };
    let (body, status_text) = raw
        .rsplit_once('\n')
        .ok_or_else(|| "missing HTTP status".to_owned())?;
    let code = status_text
        .trim()
        .parse::<u16>()
        .map_err(|_| format!("invalid HTTP status: {}", status_text.trim()))?;
    Ok((code, body.to_owned()))
}

pub(crate) async fn fetch(base: &str, endpoint: &str, key: &str) -> Value {
    if base != "claude" && base != "codex" {
        return json!({ "ok": false, "error": "bad request" });
    }
    let urls = model_list_urls(base, endpoint);
    if urls.is_empty() {
        return json!({ "ok": false, "error": "not a URL" });
    }
    let token = key.trim();
    if token.chars().any(char::is_control) {
        return json!({ "ok": false, "error": "bad request" });
    }
    let mut error: Option<String> = None;
    let mut record_error = |msg: String| {
        if error.is_none() && !msg.is_empty() {
            error = Some(msg);
        }
    };
    for url in urls {
        match curl_request(&url, base, token).await {
            Ok((status, body)) => {
                if !(200..300).contains(&status) {
                    record_error(format!("HTTP {status}"));
                    if status == 401 || status == 403 {
                        break;
                    }
                    continue;
                }
                let ids = serde_json::from_str::<Value>(&body)
                    .ok()
                    .and_then(|parsed| model_ids_of(&parsed));
                if let Some(ids) = ids
                    && !ids.is_empty()
                {
                    return json!({ "ok": true, "ids": ids });
                }
                record_error("no model list".to_owned());
            }
            Err(err) => record_error(err),
        }
    }
    json!({
        "ok": false,
        "error": error.unwrap_or_else(|| "no model list".to_owned()),
    })
}

#[cfg(test)]
mod tests;
