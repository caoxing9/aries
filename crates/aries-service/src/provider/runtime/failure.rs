use super::super::contract::FailureKind;
use serde_json::{Value, json};

pub fn classify_failure(status: Option<u64>, message: &str) -> FailureKind {
    let lower = message.to_ascii_lowercase();
    if matches!(status, Some(401 | 403))
        || [
            "not signed in",
            "sign in",
            "unauthorized",
            "invalid api key",
            "authentication",
            "token expired",
            "login required",
            "grok login",
            "claude login",
            "codex login",
            "no usable api key",
            "access denied",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return FailureKind::Auth;
    }
    if status == Some(429)
        || [
            "rate limit",
            "too many requests",
            "quota",
            "credit",
            "billing",
            "usage limit",
            "weekly usage",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return FailureKind::RateLimited;
    }
    if lower.contains("did not start in time")
        || lower.contains("did not report its version in time")
    {
        return FailureKind::Fatal;
    }
    if matches!(status, Some(408 | 500 | 502 | 503 | 504 | 520..=529))
        || [
            "network issue",
            "network error",
            "network is unreachable",
            "no internet",
            "offline",
            "econnreset",
            "econnrefused",
            "etimedout",
            "enotfound",
            "eai_again",
            "ehostunreach",
            "enetunreach",
            "econnaborted",
            "connection reset",
            "connection refused",
            "connection closed",
            "connection lost",
            "connection error",
            "connection timed out",
            "failed to connect",
            "could not connect",
            "unable to connect",
            "socket hang up",
            "unexpected eof",
            "broken pipe",
            "stream disconnected",
            "stream ended unexpectedly",
            "stream interrupted",
            "fetch failed",
            "dns",
            "timed out",
            "timeout",
            "tls handshake",
            "ssl handshake",
            "bad gateway",
            "service unavailable",
            "gateway timeout",
            "temporarily unavailable",
            "overloaded_error",
            "http 500",
            "http 502",
            "http 503",
            "http 504",
            "http 529",
            "status 502",
            "status 503",
            "status 504",
            "status 529",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return FailureKind::TransientNetwork;
    }
    FailureKind::Fatal
}

pub fn synthetic_network_warning(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let rest = trimmed
        .strip_prefix("⚠\u{fe0f}")
        .or_else(|| trimmed.strip_prefix('⚠'))?
        .trim();
    if rest.is_empty() || rest.contains('\n') || rest.chars().count() > 300 {
        return None;
    }
    (classify_failure(None, rest) == FailureKind::TransientNetwork).then(|| rest.to_owned())
}

pub fn retry_item(
    attempt: u32,
    max: u32,
    status: Option<u64>,
    error: &str,
    delay_ms: u64,
    source: &str,
    waiting_for_network: bool,
) -> Value {
    let mut item = json!({
        "type": "retry",
        "attempt": attempt,
        "max": max,
        "error": error,
        "delayMs": delay_ms,
        "source": source,
    });
    if let Some(code) = status {
        item["status"] = json!(code);
    }
    if waiting_for_network {
        item["waitingForNetwork"] = json!(true);
    }
    item
}

pub fn resuming_item(attempt: u32, max: u32, error: &str) -> Value {
    json!({
        "type": "retry",
        "attempt": attempt,
        "max": max,
        "error": error,
        "delayMs": 0,
        "source": "aries",
        "resuming": true,
    })
}
