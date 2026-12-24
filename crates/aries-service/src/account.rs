use crate::provider;
use futures_util::future::join_all;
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
const CODEX_USAGE_FRESH: Duration = Duration::from_secs(60);

/// Deterministic 64-bit FNV-1a fingerprint so usage caches track setting changes
/// without retaining raw env values.
pub(crate) fn settings_fingerprint(settings: &Value) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in settings.to_string().as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Coalesces concurrent async probes sharing the same key so parallel requests
/// await one in-flight execution instead of spawning duplicate subprocesses.
/// Cancellation-safe: if the leader future is dropped before completing, the
/// entry is removed and waiters retry cleanly.
pub(crate) struct InFlight<K, V> {
    slots: Mutex<Option<HashMap<K, (u64, tokio::sync::watch::Receiver<Option<V>>)>>>,
    next_id: std::sync::atomic::AtomicU64,
}

impl<K, V> InFlight<K, V>
where
    K: Eq + std::hash::Hash + Clone,
    V: Clone,
{
    pub(crate) const fn new() -> Self {
        Self {
            slots: Mutex::new(None),
            next_id: std::sync::atomic::AtomicU64::new(1),
        }
    }

    pub(crate) async fn run<F, Fut>(&self, key: K, mut probe: F) -> V
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = V>,
    {
        struct SlotGuard<'a, K: Eq + std::hash::Hash, V> {
            slots: &'a Mutex<Option<HashMap<K, (u64, tokio::sync::watch::Receiver<Option<V>>)>>>,
            key: K,
            id: u64,
        }
        impl<K: Eq + std::hash::Hash, V> Drop for SlotGuard<'_, K, V> {
            fn drop(&mut self) {
                let mut guard = self
                    .slots
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(map) = guard.as_mut()
                    && map.get(&self.key).is_some_and(|(cur, _)| *cur == self.id)
                {
                    map.remove(&self.key);
                }
            }
        }

        loop {
            enum Role<V> {
                Wait(tokio::sync::watch::Receiver<Option<V>>),
                Lead(u64, tokio::sync::watch::Sender<Option<V>>),
            }
            let role = {
                let mut guard = self
                    .slots
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let map = guard.get_or_insert_with(HashMap::new);
                if let Some((_, rx)) = map.get(&key) {
                    Role::Wait(rx.clone())
                } else {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    let id = self
                        .next_id
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    map.insert(key.clone(), (id, rx));
                    Role::Lead(id, tx)
                }
            };
            match role {
                Role::Wait(mut rx) => {
                    if let Ok(value) = rx.wait_for(|v| v.is_some()).await
                        && let Some(result) = value.as_ref()
                    {
                        return result.clone();
                    }
                }
                Role::Lead(id, tx) => {
                    let _guard = SlotGuard {
                        slots: &self.slots,
                        key: key.clone(),
                        id,
                    };
                    let value = probe().await;
                    let _ = tx.send(Some(value.clone()));
                    return value;
                }
            }
        }
    }
}

/// 60s TTL cache of successful Codex usage entries keyed by provider name + settings fingerprint.
static CODEX_USAGE_CACHE: Mutex<Option<HashMap<String, (Instant, u64, Value)>>> = Mutex::new(None);
static CODEX_USAGE_IN_FLIGHT: InFlight<(String, u64), Option<Value>> = InFlight::new();

fn fresh_codex_usage(name: &str, fingerprint: u64) -> Option<Value> {
    let guard = CODEX_USAGE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (at, known, entry) = guard.as_ref()?.get(name)?;
    (at.elapsed() < CODEX_USAGE_FRESH && *known == fingerprint).then(|| entry.clone())
}

fn keep_codex_usage(name: &str, fingerprint: u64, entry: &Value) {
    if entry["error"].is_string() {
        return;
    }
    let mut guard = CODEX_USAGE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get_or_insert_with(HashMap::new).insert(
        name.to_owned(),
        (Instant::now(), fingerprint, entry.clone()),
    );
}

fn forget_codex_usage(name: &str) {
    let mut guard = CODEX_USAGE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(name);
    }
}

fn prune_codex_usage(active_names: &[String]) {
    let mut guard = CODEX_USAGE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(map) = guard.as_mut() {
        map.retain(|k, _| active_names.iter().any(|name| name == k));
    }
}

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

async fn codex(settings: &Value, method: &str, params: &Value) -> Result<Value, String> {
    let binary = provider::executable("codex", settings).ok_or("Codex is not installed")?;
    let mut cmd = Command::new(binary);
    if let Some(extra) = settings["command"].as_array() {
        cmd.args(extra.iter().skip(1).filter_map(Value::as_str));
    }
    cmd.arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd.envs(
        settings["env"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(key, value)| Some((key, value.as_str()?))),
    );
    let mut child = cmd.spawn().map_err(|error| error.to_string())?;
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

pub(crate) fn iso(date: &Value) -> Option<String> {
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

fn credits(provider_id: &str, summary: &Value) -> Value {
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
    json!({"provider":provider_id,"available":available,"expiresAt":options.first().map(|option|&option["expiresAt"]),"options":options})
}

fn has_nonempty_str(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
}

fn has_isolated_codex_command(settings: &Value) -> bool {
    let Some(items) = settings["command"].as_array() else {
        return false;
    };
    let Some(first) = items
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|s| !s.is_empty())
    else {
        return false;
    };
    // Any command invoking the stock `codex` executable without `CODEX_HOME` (even with flags
    // like `-c model_reasoning_effort=...`) shares the default sign-in and is not isolated.
    let stem = Path::new(first)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(first);
    !stem.eq_ignore_ascii_case("codex")
}

/// Whether `name`/`settings` is an enabled Codex subscription account with an isolated profile
/// (skips custom API-endpoint gateways like `OPENAI_BASE_URL` and non-default entries that would
/// silently share the default `CODEX_HOME`).
fn is_codex_subscription_account(name: &str, settings: &Value) -> bool {
    if settings["enabled"] == false {
        return false;
    }
    if name == "codex" {
        if !settings["extends"].is_null() {
            return false;
        }
    } else if provider::family(name, settings) != Some("codex") {
        return false;
    }
    // Custom endpoint providers route to third-party APIs rather than a ChatGPT/Codex plan.
    if has_nonempty_str(settings.pointer("/env/OPENAI_BASE_URL")) {
        return false;
    }
    if name != "codex" {
        let has_home = has_nonempty_str(settings.pointer("/env/CODEX_HOME"));
        if !has_home && !has_isolated_codex_command(settings) {
            return false;
        }
    }
    true
}

/// Enabled Codex subscription accounts: built-in `"codex"` (unless disabled, re-extended, or pointed
/// at a custom endpoint) plus each configured account extending it with an isolated `CODEX_HOME` or
/// custom command wrapper.
fn codex_providers(config: &Value) -> Vec<(String, Value)> {
    let listed = config["providers"].as_object();
    let mut found = Vec::new();
    let own = listed
        .and_then(|all| all.get("codex"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    if is_codex_subscription_account("codex", &own) {
        found.push(("codex".to_owned(), own));
    }
    for (name, settings) in listed.into_iter().flatten() {
        if name != "codex" && is_codex_subscription_account(name, settings) {
            found.push((name.clone(), settings.clone()));
        }
    }
    found
}

/// One Codex account's plan windows, as an entry of `provider.usage.list.response`;
/// none where Codex is not installed. Cached for 60s per `(name, settings)` and
/// coalesced across concurrent requests.
async fn codex_usage(name: &str, settings: &Value, force: bool) -> Option<Value> {
    let fp = settings_fingerprint(settings);
    if !force && let Some(hit) = fresh_codex_usage(name, fp) {
        return Some(hit);
    }
    CODEX_USAGE_IN_FLIGHT
        .run((name.to_owned(), fp), || async {
            if !force && let Some(hit) = fresh_codex_usage(name, fp) {
                return Some(hit);
            }
            let Some(entry) = codex_usage_uncached(name, settings).await else {
                forget_codex_usage(name);
                return None;
            };
            keep_codex_usage(name, fp, &entry);
            Some(entry)
        })
        .await
}

/// The plan windows Codex reports, each named for how long it lasts
/// (`windowDurationMins`): a plan may report only a weekly window, and reports it
/// as `primary`. Only a window that does not say its length is named by its place.
fn codex_windows(limits: &Value) -> Vec<Value> {
    let mut windows = Vec::new();
    for (id, kind, label) in [
        ("primary", "session", "Session"),
        ("secondary", "weekly", "Weekly"),
    ] {
        let window = &limits[id];
        if !window.is_object() {
            continue;
        }
        let (kind, label) = match window["windowDurationMins"].as_i64() {
            Some(300) => ("session", "Session".to_owned()),
            Some(10_080) => ("weekly", "Weekly".to_owned()),
            // 28 to 31 days.
            Some(40_320..=44_640) => ("monthly", "Monthly".to_owned()),
            Some(1_440) => ("other", "Daily".to_owned()),
            Some(mins) if mins > 0 && mins % 60 == 0 => ("other", format!("{} hours", mins / 60)),
            Some(mins) if mins > 0 => ("other", format!("{mins} minutes")),
            _ => (kind, label.to_owned()),
        };
        windows.push(json!({
            "id": id,
            "kind": kind,
            "label": label,
            "usedPct": window["usedPercent"],
            "resetsAt": iso(&window["resetsAt"]),
        }));
    }
    windows
}

async fn codex_usage_uncached(name: &str, settings: &Value) -> Option<Value> {
    provider::executable("codex", settings)?;
    let label = settings["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if name == "codex" { "Codex" } else { name });
    Some(
        match codex(settings, "account/rateLimits/read", &Value::Null).await {
            Ok(limits) => {
                let limits = &limits["rateLimits"];
                let windows = codex_windows(limits);
                json!({"providerId":name,"family":"codex","displayName":label,"planLabel":limits["planType"],"windows":windows})
            }
            Err(error) => {
                json!({"providerId":name,"family":"codex","displayName":label,"windows":[],"error":error})
            }
        },
    )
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
                let tasks = claudes
                    .iter()
                    .map(|name| crate::claude_usage::read(name, &config["providers"][name]));
                join_all(tasks)
                    .await
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
            };
            let force = request["force"] == true || request["refresh"] == true;
            let codex_list = codex_providers(&config);
            let codex_names: Vec<String> = codex_list.iter().map(|(n, _)| n.clone()).collect();
            prune_codex_usage(&codex_names);
            let codex_all = async {
                let tasks = codex_list
                    .iter()
                    .map(|(name, settings)| codex_usage(name, settings, force));
                join_all(tasks)
                    .await
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
            };
            // Antigravity's and Grok's, where they are there; and what the
            // integrations there read (`usage` in a manifest).
            let (mut providers, codex, agents, more) = tokio::join!(
                claude,
                codex_all,
                crate::agent_usage::read(&config, home),
                crate::plugin::usage(home)
            );
            providers.extend(codex);
            providers.extend(agents);
            // An agent the service reads itself is not read twice.
            for entry in more {
                if !providers
                    .iter()
                    .any(|known| known["providerId"] == entry["providerId"])
                {
                    providers.push(entry);
                }
            }
            record_cached_quota(&providers);
            Ok(json!({"providers":providers}))
        }
        Some("provider.credits.list.request") => {
            let config = crate::config::read(home).map_err(|error| error.to_string())?;
            let list = codex_providers(&config);
            let tasks = list.into_iter().map(|(name, settings)| async move {
                provider::executable("codex", &settings)?;
                Some(
                    match codex(&settings, "account/rateLimits/read", &Value::Null).await {
                        Ok(limits) => credits(&name, &limits["rateLimitResetCredits"]),
                        Err(error) => {
                            json!({"provider": name, "available": 0, "options": [], "error": error})
                        }
                    },
                )
            });
            let providers: Vec<Value> = join_all(tasks).await.into_iter().flatten().collect();
            Ok(json!({"providers":providers}))
        }
        Some("provider.credits.use.request") => {
            let config = crate::config::read(home).map_err(|error| error.to_string())?;
            let input = &request["input"];
            let provider_id = input["provider"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Reset credits are unavailable for this provider")?;
            let (_, settings) = codex_providers(&config)
                .into_iter()
                .find(|(name, _)| name == provider_id)
                .ok_or("Reset credits are unavailable for this provider")?;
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
            let result = codex(&settings, "account/rateLimitResetCredit/consume", &params).await?;
            let outcome = match result["outcome"].as_str() {
                Some("reset") => {
                    forget_codex_usage(provider_id);
                    "reset"
                }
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
    fn codex_windows_are_named_for_how_long_they_last() {
        // A plan with only a weekly window reports it as `primary`.
        let weekly_only = codex_windows(&json!({
            "primary": {"usedPercent": 17, "windowDurationMins": 10080, "resetsAt": 1798431488},
            "secondary": null,
        }));
        assert_eq!(weekly_only.len(), 1);
        assert_eq!(weekly_only[0]["id"], "primary");
        assert_eq!(weekly_only[0]["kind"], "weekly");
        assert_eq!(weekly_only[0]["label"], "Weekly");
        assert_eq!(weekly_only[0]["usedPct"], 17);

        let both = codex_windows(&json!({
            "primary": {"usedPercent": 1, "windowDurationMins": 300},
            "secondary": {"usedPercent": 2, "windowDurationMins": 10080},
        }));
        let kinds: Vec<_> = both.iter().map(|w| w["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["session", "weekly"]);

        // No length said: named by its place, as before.
        let unsaid = codex_windows(&json!({
            "primary": {"usedPercent": 1},
            "secondary": {"usedPercent": 2, "windowDurationMins": null},
        }));
        let kinds: Vec<_> = unsaid.iter().map(|w| w["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["session", "weekly"]);

        let odd = codex_windows(&json!({
            "primary": {"usedPercent": 1, "windowDurationMins": 1440},
            "secondary": {"usedPercent": 2, "windowDurationMins": 43200},
        }));
        assert_eq!(odd[0]["kind"], "other");
        assert_eq!(odd[0]["label"], "Daily");
        assert_eq!(odd[1]["kind"], "monthly");
    }

    #[test]
    fn available_credits_group_by_kind_and_spend_first_expiry() {
        let available = credits(
            "codex",
            &json!({"credits":[
            {"id":"later","status":"available","resetType":"session","expiresAt":"2027-02-01T00:00:00Z"},
            {"id":"first","status":"available","resetType":"session","expiresAt":"2027-01-01T00:00:00Z"},
            {"id":"spent","status":"redeemed"}]}),
        );
        assert_eq!(available["provider"], "codex");
        assert_eq!(available["available"], 2);
        assert_eq!(available["options"][0]["creditId"], "first");
        assert_eq!(available["options"][0]["count"], 2);
    }

    #[test]
    fn codex_providers_include_enabled_builtin_and_isolated_extended_accounts() {
        let cfg = json!({
            "providers": {
                "codex-work": {"extends": "codex", "label": "Work", "env": {"CODEX_HOME": "/tmp/codex-work"}},
                "codex-wrapper": {"extends": "codex", "label": "Wrapper", "command": ["/bin/codex-wrap", "--profile", "team"]},
                "codex-wrapper-bin": {"extends": "codex", "label": "WrapperBin", "command": ["/usr/local/bin/codex-work"]},
                "codex-plain-cmd": {"extends": "codex", "label": "PlainCmd", "command": ["codex"]},
                "codex-flag-cmd": {"extends": "codex", "label": "FlagCmd", "command": ["codex", "-c", "model_reasoning_effort=\"high\""]},
                "codex-str-cmd": {"extends": "codex", "label": "StrCmd", "command": "/bin/codex-wrap"},
                "codex-shared": {"extends": "codex", "label": "NoHome"},
                "codex-gateway": {"extends": "codex", "label": "Gateway", "env": {"OPENAI_BASE_URL": "https://proxy.example/v1", "OPENAI_API_KEY": "sk-1", "CODEX_HOME": "/tmp/gw"}},
                "codex-off": {"extends": "codex", "enabled": false, "env": {"CODEX_HOME": "/tmp/off"}},
                "parker": {"extends": "antigravity"}
            }
        });
        let mut names: Vec<String> = codex_providers(&cfg).into_iter().map(|(n, _)| n).collect();
        names.sort();
        assert_eq!(
            names,
            ["codex", "codex-work", "codex-wrapper", "codex-wrapper-bin"]
        );

        let disabled = json!({
            "providers": {
                "codex": {"enabled": false},
                "codex-work": {"extends": "codex", "env": {"CODEX_HOME": "/tmp/codex-work"}}
            }
        });
        let names: Vec<String> = codex_providers(&disabled)
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert_eq!(names, ["codex-work"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_credits_list_and_use_route_to_exact_profile_and_reject_disabled() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let log = home.join("consume.log");
        let wrapper = home.join("mock-codex.sh");
        let script = format!(
            "#!/bin/sh\n\
             PROFILE=\"default\"\n\
             if [ \"$1\" = \"--profile\" ]; then PROFILE=\"$2\"; shift 2; fi\n\
             if [ -n \"$CODEX_HOME\" ]; then PROFILE=\"$PROFILE:$CODEX_HOME\"; fi\n\
             while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"method\":\"initialize\"'*) printf '{{\"id\":1,\"result\":{{}}}}\\n' ;;\n\
                 *'\"method\":\"account/rateLimits/read\"'*)\n\
                   printf '{{\"id\":2,\"result\":{{\"rateLimitResetCredits\":{{\"availableCount\":1,\"credits\":[{{\"id\":\"cr-%s\",\"status\":\"available\",\"resetType\":\"session\",\"title\":\"Reset\"}}]}}}}}}\\n' \"$PROFILE\" ;;\n\
                 *'\"method\":\"account/rateLimitResetCredit/consume\"'*)\n\
                   printf '%s\\n' \"$PROFILE\" >> '{}'\n\
                   printf '{{\"id\":2,\"result\":{{\"outcome\":\"reset\"}}}}\\n' ;;\n\
               esac\n\
             done\n",
            log.display()
        );
        std::fs::write(&wrapper, script).unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let cfg = json!({
            "providers": {
                "codex": {
                    "command": [wrapper.display().to_string(), "--profile", "main"],
                    "env": {"CODEX_HOME": "/home/main"}
                },
                "codex-team": {
                    "extends": "codex",
                    "command": [wrapper.display().to_string(), "--profile", "team"],
                    "env": {"CODEX_HOME": "/home/team"}
                },
                "codex-disabled": {
                    "extends": "codex",
                    "enabled": false,
                    "command": [wrapper.display().to_string(), "--profile", "disabled"],
                    "env": {"CODEX_HOME": "/home/disabled"}
                },
                "codex-plain-alias": {
                    "extends": "codex",
                    "command": ["codex"]
                },
                "codex-flag-alias": {
                    "extends": "codex",
                    "command": ["codex", "-c", "model_reasoning_effort=\"high\""]
                },
                "codex-str-alias": {
                    "extends": "codex",
                    "command": wrapper.display().to_string()
                }
            }
        });
        std::fs::write(
            home.join("config.json"),
            serde_json::to_string(&cfg).unwrap(),
        )
        .unwrap();

        let listed = handle(&json!({"type": "provider.credits.list.request"}), home)
            .await
            .unwrap();
        let items = listed["providers"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        let team = items
            .iter()
            .find(|p| p["provider"] == "codex-team")
            .unwrap();
        assert_eq!(team["options"][0]["creditId"], "cr-team:/home/team");

        let used = handle(
            &json!({
                "type": "provider.credits.use.request",
                "input": {"provider": "codex-team", "requestId": "req-1", "creditId": "cr-team:/home/team"}
            }),
            home,
        )
        .await
        .unwrap();
        assert_eq!(used["outcome"], "reset");
        assert_eq!(
            std::fs::read_to_string(&log).unwrap().trim(),
            "team:/home/team"
        );

        for blocked in [
            "codex-disabled",
            "codex-plain-alias",
            "codex-flag-alias",
            "codex-str-alias",
        ] {
            let err = handle(
                &json!({
                    "type": "provider.credits.use.request",
                    "input": {"provider": blocked, "requestId": format!("req-{blocked}")}
                }),
                home,
            )
            .await
            .unwrap_err();
            assert!(err.contains("unavailable"), "{blocked}: {err}");
        }
        // None of the rejected requests ever touched the default profile.
        assert_eq!(
            std::fs::read_to_string(&log).unwrap().trim(),
            "team:/home/team"
        );
    }

    /// The whole answer on this host, with its own sign-ins: run by hand
    /// (`cargo test -p aries-service live_usage -- --ignored --nocapture`).
    #[tokio::test]
    #[ignore = "reads this host's Claude Code and Codex sign-ins and asks their services"]
    async fn live_usage_lists_each_provider_signed_in_here() {
        let home = tempfile::tempdir().unwrap();
        let reply = handle(&json!({"type":"provider.usage.list.request"}), home.path())
            .await
            .unwrap();
        for provider in reply["providers"].as_array().unwrap() {
            let windows: Vec<String> = provider["windows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|window| {
                    format!(
                        "{} {}%",
                        window["label"].as_str().unwrap_or_default(),
                        window["usedPct"]
                    )
                })
                .collect();
            println!(
                "{} ({}): {:?} error={}",
                provider["providerId"], provider["planLabel"], windows, provider["error"]
            );
        }
        assert!(
            reply["providers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|provider| provider["providerId"] == "claude")
        );
    }

    #[tokio::test]
    async fn in_flight_coalesces_concurrent_probes_and_recovers_on_leader_cancel() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let gate: Arc<InFlight<String, usize>> = Arc::new(InFlight::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..4 {
            let gate = Arc::clone(&gate);
            let calls = Arc::clone(&calls);
            tasks.push(tokio::spawn(async move {
                gate.run("k1".to_owned(), || {
                    let calls = Arc::clone(&calls);
                    async move {
                        let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        n * 10
                    }
                })
                .await
            }));
        }
        let results: Vec<usize> = join_all(tasks)
            .await
            .into_iter()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(results, vec![10, 10, 10, 10]);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // If the leader is aborted mid-flight, a waiter must take over cleanly instead of hanging.
        let started = Arc::new(tokio::sync::Notify::new());
        let leader = {
            let gate = Arc::clone(&gate);
            let started = Arc::clone(&started);
            tokio::spawn(async move {
                gate.run("k2".to_owned(), || {
                    let started = Arc::clone(&started);
                    async move {
                        started.notify_one();
                        tokio::time::sleep(Duration::from_secs(60)).await;
                        1usize
                    }
                })
                .await
            })
        };
        started.notified().await;
        let waiter = {
            let gate = Arc::clone(&gate);
            tokio::spawn(async move { gate.run("k2".to_owned(), || async { 42usize }).await })
        };
        tokio::time::sleep(Duration::from_millis(15)).await;
        leader.abort();
        let val = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter must not deadlock after leader abort")
            .unwrap();
        assert_eq!(val, 42);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_usage_caches_for_60s_and_coalesces_concurrent_requests() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let count_file = dir.path().join("calls.log");
        let wrapper = dir.path().join("mock-codex-usage.sh");
        let script = format!(
            "#!/bin/sh\n\
             printf '1\\n' >> '{}'\n\
             sleep 0.05\n\
             while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"method\":\"initialize\"'*) printf '{{\"id\":1,\"result\":{{}}}}\\n' ;;\n\
                 *'\"method\":\"account/rateLimits/read\"'*)\n\
                   printf '{{\"id\":2,\"result\":{{\"rateLimits\":{{\"planType\":\"Pro\",\"primary\":{{\"usedPercent\":25,\"resetsAt\":1800000000}}}}}}}}\\n' ;;\n\
               esac\n\
             done\n",
            count_file.display()
        );
        std::fs::write(&wrapper, script).unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let settings = json!({
            "command": [wrapper.display().to_string()],
            "env": {"CODEX_HOME": dir.path().display().to_string()}
        });
        let name = format!("codex-cache-test-{}", crate::state::id());

        // 3 concurrent calls must coalesce into 1 subprocess spawn.
        let (a, b, c) = tokio::join!(
            codex_usage(&name, &settings, false),
            codex_usage(&name, &settings, false),
            codex_usage(&name, &settings, false),
        );
        assert_eq!(a.as_ref().unwrap()["planLabel"], "Pro");
        assert_eq!(b, a);
        assert_eq!(c, a);
        let calls = std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count();
        assert_eq!(calls, 1, "concurrent calls must coalesce into 1 subprocess");

        // Subsequent call within 60s hits cache without spawning.
        let d = codex_usage(&name, &settings, false).await;
        assert_eq!(d, a);
        assert_eq!(
            std::fs::read_to_string(&count_file)
                .unwrap()
                .lines()
                .count(),
            1
        );

        // `force = true` bypasses cache and spawns a fresh probe.
        let _ = codex_usage(&name, &settings, true).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(&count_file)
                .unwrap()
                .lines()
                .count(),
            2
        );
        forget_codex_usage(&name);
    }
}
