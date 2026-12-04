use crate::provider;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    path::Path,
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

const QUOTA_CACHE_TTL: Duration = Duration::from_secs(30 * 60);

/// Last successfully fetched usage entries keyed by `providerId` so orchestration
/// target discovery can surface cached quota snapshots without spawning any CLIs.
static CACHED_QUOTA: Mutex<Option<HashMap<String, (Instant, Value)>>> = Mutex::new(None);

fn record_cached_quota(entries: &[Value]) {
    let now = Instant::now();
    let mut guard = CACHED_QUOTA
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    for entry in entries {
        if entry["error"].is_string() {
            continue;
        }
        let Some(provider_id) = entry["providerId"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(windows) = entry["windows"].as_array().filter(|w| !w.is_empty()) else {
            continue;
        };
        let mut snapshot = json!({ "windows": windows });
        if let Some(plan) = entry["planLabel"].as_str().filter(|s| !s.is_empty()) {
            snapshot["planLabel"] = json!(plan);
        }
        map.insert(provider_id.to_owned(), (now, snapshot));
    }
}

/// Fast, non-blocking read-only lookup of any already-cached quota snapshot for
/// `provider_id`. Never spawns CLIs or performs network requests.
pub fn cached_quota(provider_id: &str) -> Option<Value> {
    {
        let guard = CACHED_QUOTA
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, snapshot)) = guard.as_ref().and_then(|map| map.get(provider_id)) {
            let age = at.elapsed();
            if age <= QUOTA_CACHE_TTL {
                let mut out = snapshot.clone();
                out["cachedAgeSecs"] = json!(age.as_secs());
                return Some(out);
            }
        }
    }
    crate::agent_usage::cached(provider_id).or_else(|| crate::claude_usage::cached(provider_id))
}

async fn codex(method: &str, params: &Value) -> Result<Value, String> {
    let binary = provider::binary("codex").ok_or("Codex is not installed")?;
    let mut child = Command::new(binary)
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut input = child.stdin.take().ok_or("Missing CLI input")?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("Missing CLI output")?).lines();
    let exchange = async {
        let initialize = json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"aries","version":env!("CARGO_PKG_VERSION")},"capabilities":null}});
        input
            .write_all(format!("{initialize}\n").as_bytes())
            .await?;
        for expected in [1, 2] {
            loop {
                let line = lines
                    .next_line()
                    .await?
                    .ok_or_else(|| io::Error::other("Codex stopped before replying"))?;
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if message["id"] != expected {
                    continue;
                }
                if let Some(error) = message.pointer("/error/message").and_then(Value::as_str) {
                    return Err(io::Error::other(error.to_owned()));
                }
                if expected == 2 {
                    return Ok(message["result"].clone());
                }
                let query = json!({"id":2,"method":method,"params":params});
                input
                    .write_all(format!("{{\"method\":\"initialized\"}}\n{query}\n").as_bytes())
                    .await?;
                break;
            }
        }
        Err(io::Error::other("Codex did not answer"))
    };
    timeout(Duration::from_secs(20), exchange)
        .await
        .map_err(|_| "Codex did not answer in time".to_owned())?
        .map_err(|error| error.to_string())
}

fn iso(date: &Value) -> Option<String> {
    if let Some(number) = date.as_i64() {
        return if number < 1_000_000_000_000 {
            chrono::DateTime::from_timestamp(number, 0)
        } else {
            chrono::DateTime::from_timestamp_millis(number)
        }
        .map(|time| time.to_rfc3339());
    }
    chrono::DateTime::parse_from_rfc3339(date.as_str()?)
        .ok()
        .map(|time| time.to_utc().to_rfc3339())
}

fn credits(summary: &Value) -> Value {
    let mut usable: Vec<_> = summary["credits"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["status"] == "available" && row["id"].is_string())
        .collect();
    usable.sort_by_key(|row| iso(&row["expiresAt"]).unwrap_or_else(|| "~".into()));
    let mut options = Vec::<Value>::new();
    for row in &usable {
        let kind = row["resetType"].as_str().unwrap_or("reset");
        if let Some(option) = options.iter_mut().find(|option| option["kind"] == kind) {
            option["count"] = json!(option["count"].as_u64().unwrap_or_default() + 1);
        } else {
            options.push(json!({"kind":kind,"count":1,"creditId":row["id"],"label":row["title"].as_str().unwrap_or("Rate limit reset"),
                "description":row["description"],"expiresAt":iso(&row["expiresAt"])}));
        }
    }
    let available = summary["availableCount"]
        .as_u64()
        .unwrap_or(usable.len() as u64);
    if available > 0 && options.is_empty() {
        options.push(json!({"kind":"reset","label":"Rate limit reset","count":available}));
    }
    json!({"provider":"codex","available":available,"expiresAt":options.first().map(|option|&option["expiresAt"]),"options":options})
}

/// Codex's plan windows, as an entry of `provider.usage.list.response`;
/// none where Codex is not installed.
async fn codex_usage() -> Option<Value> {
    provider::binary("codex")?;
    Some(match codex("account/rateLimits/read", &Value::Null).await {
        Ok(limits) => {
            let limits = &limits["rateLimits"];
            let mut windows = Vec::new();
            for (id, label) in [("primary", "Session"), ("secondary", "Weekly")] {
                if limits[id].is_object() {
                    windows.push(json!({"id":id,"label":label,"usedPct":limits[id]["usedPercent"],"resetsAt":iso(&limits[id]["resetsAt"])}));
                }
            }
            json!({"providerId":"codex","displayName":"Codex","planLabel":limits["planType"],"windows":windows})
        }
        Err(error) => json!({"providerId":"codex","displayName":"Codex","windows":[],"error":error}),
    })
}

/// `home`: the service's, for the providers its settings name.
pub async fn handle(request: &Value, home: &Path) -> Result<Value, String> {
    match request["type"].as_str() {
        // Each provider on its own: one that cannot be read says so in
        // its entry, and the others are still told.
        Some("provider.usage.list.request") => {
            let config = crate::config::read(home).unwrap_or_else(|_| json!({}));
            // Claude Code itself, and each account of it the settings add.
            let mut claudes = vec!["claude".to_owned()];
            for (name, settings) in config["providers"].as_object().into_iter().flatten() {
                if name != "claude" && provider::family(name, settings) == Some("claude") {
                    claudes.push(name.clone());
                }
            }
            let claude = async {
                let mut read = Vec::new();
                for name in &claudes {
                    read.extend(crate::claude_usage::read(name, &config["providers"][name]).await);
                }
                read
            };
            // Antigravity's and Grok's, where they are there; and what the
            // integrations there read (`usage` in a manifest).
            let (mut providers, codex, agents, more) = tokio::join!(
                claude,
                codex_usage(),
                crate::agent_usage::read(&config, home),
                crate::plugin::usage(home)
            );
            providers.extend(codex);
            providers.extend(agents);
            // An agent the service reads itself is not read twice.
            for entry in more {
                if !providers.iter().any(|known| known["providerId"] == entry["providerId"]) {
                    providers.push(entry);
                }
            }
            record_cached_quota(&providers);
            Ok(json!({"providers":providers}))
        }
        Some("provider.credits.list.request") => {
            if provider::binary("codex").is_none() {
                return Ok(json!({"providers":[]}));
            }
            let limits = codex("account/rateLimits/read", &Value::Null).await?;
            Ok(json!({"providers":[credits(&limits["rateLimitResetCredits"])]}))
        }
        Some("provider.credits.use.request") => {
            let input = &request["input"];
            if input["provider"] != "codex" {
                return Err("Reset credits are unavailable for this provider".into());
            }
            let key = input["requestId"]
                .as_str()
                .filter(|key| {
                    !key.is_empty()
                        && key.len() <= 64
                        && key
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                })
                .ok_or("Invalid reset request ID")?;
            let mut params = json!({"idempotencyKey":key});
            if input["creditId"].is_string() {
                params["creditId"] = input["creditId"].clone()
            }
            let result = codex("account/rateLimitResetCredit/consume", &params).await?;
            let outcome = match result["outcome"].as_str() {
                Some("reset") => "reset",
                Some("nothingToReset") => "nothing_to_reset",
                Some("noCredit") => "no_credit",
                Some("alreadyRedeemed") => "already_redeemed",
                _ => return Err("Codex could not confirm the reset".into()),
            };
            Ok(json!({"outcome":outcome}))
        }
        _ => Err("Unknown account operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_quota_stores_valid_windows_and_skips_errors() {
        record_cached_quota(&[
            json!({
                "providerId": "test-cached-ok",
                "planLabel": "Pro",
                "windows": [{"id": "primary", "label": "Session", "usedPct": 15.0}],
            }),
            json!({
                "providerId": "test-cached-err",
                "windows": [],
                "error": "rate limited",
            }),
        ]);
        let hit = cached_quota("test-cached-ok").expect("cached quota");
        assert_eq!(hit["planLabel"], "Pro");
        assert_eq!(hit["windows"][0]["usedPct"], 15.0);
        assert!(hit["cachedAgeSecs"].as_u64().is_some());
        assert!(cached_quota("test-cached-err").is_none());
    }

    #[test]
    fn available_credits_group_by_kind_and_spend_first_expiry() {
        let available = credits(&json!({"credits":[
            {"id":"later","status":"available","resetType":"session","expiresAt":"2027-02-01T00:00:00Z"},
            {"id":"first","status":"available","resetType":"session","expiresAt":"2027-01-01T00:00:00Z"},
            {"id":"spent","status":"redeemed"}]}));
        assert_eq!(available["available"], 2);
        assert_eq!(available["options"][0]["creditId"], "first");
        assert_eq!(available["options"][0]["count"], 2);
    }

    /// The whole answer on this host, with its own sign-ins: run by hand
    /// (`cargo test -p aries-service live_usage -- --ignored --nocapture`).
    #[tokio::test]
    #[ignore = "reads this host's Claude Code and Codex sign-ins and asks their services"]
    async fn live_usage_lists_each_provider_signed_in_here() {
        let home = tempfile::tempdir().unwrap();
        let reply = handle(&json!({"type":"provider.usage.list.request"}), home.path()).await.unwrap();
        for provider in reply["providers"].as_array().unwrap() {
            let windows: Vec<String> = provider["windows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|window| format!("{} {}%", window["label"].as_str().unwrap_or_default(), window["usedPct"]))
                .collect();
            println!("{} ({}): {:?} error={}", provider["providerId"], provider["planLabel"], windows, provider["error"]);
        }
        assert!(reply["providers"].as_array().unwrap().iter().any(|provider| provider["providerId"] == "claude"));
    }
}
