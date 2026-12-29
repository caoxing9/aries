use super::profile::CODE_REDIRECT_URI;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Pending {
    Code { redirect: String, state: String },
    Loopback { redirect: String, state: String },
}

fn query(url: &str) -> Vec<(String, String)> {
    let Some((_, query)) = url.split_once('?') else {
        return Vec::new();
    };
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (decode(name), decode(value))
        })
        .collect()
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let hex = |b: u8| (b as char).to_digit(16);
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                (Some(high), Some(low)) => {
                    out.push((high * 16 + low) as u8);
                    i += 3;
                    continue;
                }
                _ => out.push(b'%'),
            },
            b'+' => out.push(b' '),
            byte => out.push(byte),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn only<'a>(pairs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut found = pairs
        .iter()
        .filter(|(n, _)| n == name)
        .map(|(_, v)| v.as_str());
    let first = found.next()?;
    found.next().is_none().then_some(first)
}

fn has_userinfo(url: &str) -> bool {
    let Some((_, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    authority.contains('@')
}

pub(super) fn sign_in_link(url: &str) -> Option<Pending> {
    if url.len() > 16_384
        || url.contains(char::is_whitespace)
        || url.contains('#')
        || has_userinfo(url)
    {
        return None;
    }
    let path = url.split(['?', '#']).next()?;
    if path != "https://accounts.google.com/o/oauth2/v2/auth" {
        return None;
    }
    let pairs = query(url);
    if only(&pairs, "response_type")? != "code" {
        return None;
    }
    let state = only(&pairs, "state")
        .filter(|s| !s.is_empty() && s.len() <= 512 && !s.contains(char::is_whitespace))?;
    let redirect = only(&pairs, "redirect_uri")?;
    let port = redirect
        .strip_prefix("http://127.0.0.1:")?
        .strip_suffix('/')?;
    port.parse::<u16>()
        .ok()
        .filter(|p| *p >= 1024 && !port.starts_with('0'))?;
    Some(Pending::Loopback {
        redirect: redirect.to_owned(),
        state: state.to_owned(),
    })
}

pub(super) fn code_sign_in_link(url: &str) -> Option<Pending> {
    if url.len() > 16_384
        || url.contains(char::is_whitespace)
        || url.contains('#')
        || has_userinfo(url)
    {
        return None;
    }
    let path = url.split(['?', '#']).next()?;
    if path != "https://accounts.google.com/o/oauth2/auth" {
        return None;
    }
    let pairs = query(url);
    if only(&pairs, "response_type")? != "code" {
        return None;
    }
    let state = only(&pairs, "state")
        .filter(|s| !s.is_empty() && s.len() <= 512 && !s.contains(char::is_whitespace))?;
    if only(&pairs, "redirect_uri")? != CODE_REDIRECT_URI {
        return None;
    }
    Some(Pending::Code {
        redirect: CODE_REDIRECT_URI.to_owned(),
        state: state.to_owned(),
    })
}

pub(crate) fn reply_for(pending: &Pending, pasted: &str) -> Result<String, String> {
    let pasted = pasted.trim();
    match pending {
        Pending::Code { redirect, state } => {
            let bad =
                || "Paste the code from the Antigravity page, or that page's full URL".to_owned();
            if !pasted.is_empty()
                && pasted.len() <= 2048
                && pasted.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'~' | b'-')
                })
            {
                return Ok(pasted.to_owned());
            }
            if pasted.len() > 16_384
                || pasted.contains(char::is_whitespace)
                || pasted.contains('#')
                || has_userinfo(pasted)
            {
                return Err(bad());
            }
            let path = pasted.split('?').next().unwrap_or_default();
            if path != redirect {
                return Err(bad());
            }
            let pairs = query(pasted);
            if only(&pairs, "state") != Some(state.as_str()) {
                return Err(bad());
            }
            if only(&pairs, "code").is_none_or(str::is_empty) {
                return Err(bad());
            }
            Ok(pasted.to_owned())
        }
        Pending::Loopback { redirect, state } => {
            let wrong = || "This address does not belong to this sign-in".to_owned();
            if pasted.len() > 16_384
                || pasted.contains(char::is_whitespace)
                || pasted.contains('#')
                || has_userinfo(pasted)
            {
                return Err(wrong());
            }
            let path = pasted.split('?').next().unwrap_or_default();
            if path != redirect {
                return Err(wrong());
            }
            let pairs = query(pasted);
            if only(&pairs, "state") != Some(state.as_str()) {
                return Err(wrong());
            }
            let codes = pairs
                .iter()
                .filter(|(n, v)| n == "code" && !v.is_empty())
                .count();
            let errors = pairs
                .iter()
                .filter(|(n, v)| n == "error" && !v.is_empty())
                .count();
            if (codes, errors) != (1, 0) && (codes, errors) != (0, 1) {
                return Err("The address has no Google sign-in reply".to_owned());
            }
            let issuers: Vec<&str> = pairs
                .iter()
                .filter(|(n, _)| n == "iss")
                .map(|(_, v)| v.as_str())
                .collect();
            if issuers.len() > 1 || issuers.iter().any(|v| *v != "https://accounts.google.com") {
                return Err(wrong());
            }
            Ok(pasted.to_owned())
        }
    }
}

pub(crate) async fn forward(reply: &str) -> Result<(), String> {
    let rest = reply
        .strip_prefix("http://127.0.0.1:")
        .ok_or("Not a loopback address")?;
    let (port, target) = rest.split_once('/').ok_or("Not a loopback address")?;
    let port: u16 = port.parse().map_err(|_| "Not a loopback address")?;
    let mut tries = 0;
    let mut stream = loop {
        match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            Ok(stream) => break stream,
            Err(_) if tries < 15 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(_) => return Err("Antigravity is no longer waiting for this sign-in".to_owned()),
        }
    };
    let request =
        format!("GET /{target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let _ = stream.shutdown().await;
    let mut answer = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut answer)).await;
    Ok(())
}
