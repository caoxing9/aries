//! What is left of Antigravity's and Grok's plans, as entries of
//! `provider.usage.list.response` (as Claude's and Codex's are: a
//! `providerId`, a `displayName`, `windows` with `usedPct` and `resetsAt`).
//!
//! Only a provider that is there is read: on, its CLI on this host, and
//! signed in with an account (not a key). One that is not adds nothing.
//!
//! Antigravity: `agy usage --json`, which its CLI has from 1.5.22 on and
//! which reads the sign-in under `$HOME/.gemini` only. Where the
//! provider's folder keeps its token in a file, the CLI is run with a
//! home of its own and a copy of it, as T3 Code does. Where it does not
//! (the CLI kept the token in the system keyring), the built-in
//! provider's CLI is asked as it is, with the person's own home: the
//! keyring is the same for every profile, so another account is not
//! read that way. An older CLI is asked nothing: its entry says to
//! update, and names the program (`updateProgram`) for a client on this
//! computer to update the way it was installed.
//!
//! Grok: `grok usage --json`; where that cannot say, its ACP server's
//! `_x.ai/billing`, as Lody reads it.

use crate::provider::{self, antigravity};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

pub(crate) const UPDATE: &str = "Update Antigravity to 1.5.22 or newer to see its limits";
const FAILED: &str = "Antigravity's limits could not be read";
const SIGN_IN: &str = "Sign in to Antigravity with Google to see its limits";
/// The first Antigravity CLI with `agy usage`.
const USAGE_SINCE: (u64, u64, u64) = (1, 5, 22);
/// The token file of a provider's folder `agy usage` can be given a copy of.
const TOKEN: &str = "antigravity-oauth-token";
const ACCOUNTS: [&str; 2] = ["oauth-personal", "oauth-business"];
const WEEKLY: &str = "USAGE_PERIOD_TYPE_WEEKLY";
/// How long a reading is good for: usage is asked for often, and each
/// asks the CLIs, which ask their services.
const FRESH: Duration = Duration::from_secs(60);

/// The last successful reading per provider, with a fingerprint of the settings it was read with.
static KEPT: Mutex<Option<HashMap<String, (Instant, u64, Value)>>> = Mutex::new(None);
/// Coalesces concurrent Antigravity/Grok usage probes sharing `(provider, cache_key)`.
static IN_FLIGHT: crate::account::InFlight<(String, u64), Option<Value>> =
    crate::account::InFlight::new();

/// Deterministic 64-bit FNV-1a fingerprint so `KEPT` tracks setting changes without retaining raw env values.
fn settings_fingerprint(settings: &Value) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in settings.to_string().as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Fast, non-blocking lookup of the last cached Antigravity/Grok quota entry for `name`
/// (never spawns CLIs).
pub fn cached(name: &str) -> Option<Value> {
    let guard = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (at, _, entry) = guard.as_ref()?.get(name)?;
    let age = at.elapsed();
    if age > Duration::from_secs(30 * 60) || entry["error"].is_string() {
        return None;
    }
    let windows = entry["windows"].as_array().filter(|w| !w.is_empty())?;
    let mut out = json!({
        "windows": windows,
        "cachedAgeSecs": age.as_secs(),
    });
    if let Some(plan) = entry["planLabel"].as_str().filter(|s| !s.is_empty()) {
        out["planLabel"] = json!(plan);
    }
    Some(out)
}

fn fresh_cached(name: &str, fingerprint: u64) -> Option<Value> {
    let guard = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (at, known, entry) = guard.as_ref()?.get(name)?;
    (at.elapsed() < FRESH && *known == fingerprint).then(|| entry.clone())
}

fn keep_cached(name: &str, fingerprint: u64, entry: &Value) {
    if entry["error"].is_string() {
        return;
    }
    let mut guard = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get_or_insert_with(HashMap::new).insert(
        name.to_owned(),
        (Instant::now(), fingerprint, entry.clone()),
    );
}

fn forget_cached(name: &str) {
    let mut guard = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(name);
    }
}

/// Cache key for Antigravity usage that tracks provider settings plus the
/// active sign-in state and token file metadata so sign-out or switching
/// Google accounts invalidates the 60s cache immediately.
fn antigravity_cache_key(name: &str, settings: &Value) -> u64 {
    let mut hash = settings_fingerprint(settings);
    let mix = |hash: &mut u64, bytes: &[u8]| {
        for byte in bytes {
            *hash ^= *byte as u64;
            *hash = hash.wrapping_mul(0x100000001b3);
        }
    };
    match sign_in(name, settings) {
        None => mix(&mut hash, b"|none"),
        Some(SignIn::Keyring) => mix(&mut hash, b"|keyring"),
        Some(SignIn::File(path)) => {
            mix(&mut hash, b"|file|");
            mix(&mut hash, path.to_string_lossy().as_bytes());
            if let Ok(meta) = std::fs::metadata(&path) {
                mix(&mut hash, &meta.len().to_le_bytes());
                if let Ok(modified) = meta.modified()
                    && let Ok(since) = modified.duration_since(std::time::UNIX_EPOCH)
                {
                    mix(&mut hash, &since.as_nanos().to_le_bytes());
                }
            }
        }
    }
    hash
}

fn prune_cached(active_names: &[String]) {
    let mut guard = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(map) = guard.as_mut() {
        map.retain(|k, _| active_names.iter().any(|name| name == k));
    }
}

/// The entries of each Antigravity and Grok provider that is there.
/// `home`: the service's, where the copies of tokens are kept.
pub async fn read(config: &Value, home: &Path) -> Vec<Value> {
    let agy_list = providers(config, "antigravity");
    let grok_list = providers(config, "grok");
    let active_names: Vec<String> = agy_list
        .iter()
        .chain(grok_list.iter())
        .map(|(name, _)| name.clone())
        .collect();
    prune_cached(&active_names);
    let agy_tasks = agy_list.into_iter().map(|(name, settings)| async move {
        let key = antigravity_cache_key(&name, &settings);
        if let Some(hit) = fresh_cached(&name, key) {
            return Some(hit);
        }
        IN_FLIGHT
            .run((name.clone(), key), || async {
                if let Some(hit) = fresh_cached(&name, key) {
                    return Some(hit);
                }
                let Some(entry) = antigravity_usage(&name, &settings, home).await else {
                    forget_cached(&name);
                    return None;
                };
                keep_cached(&name, key, &entry);
                Some(entry)
            })
            .await
    });
    let grok_tasks = grok_list.into_iter().map(|(name, settings)| async move {
        let key = settings_fingerprint(&settings);
        if let Some(hit) = fresh_cached(&name, key) {
            return Some(hit);
        }
        IN_FLIGHT
            .run((name.clone(), key), || async {
                if let Some(hit) = fresh_cached(&name, key) {
                    return Some(hit);
                }
                let entry = grok_usage(&name, &settings).await?;
                keep_cached(&name, key, &entry);
                Some(entry)
            })
            .await
    });
    let (agy, grok) = tokio::join!(join_all(agy_tasks), join_all(grok_tasks));
    agy.into_iter().chain(grok).flatten().collect()
}

fn display_label(name: &str, settings: &Value, builtin: &str, default_label: &str) -> String {
    settings["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if name == builtin {
                default_label.to_owned()
            } else {
                name.to_owned()
            }
        })
}

/// The service's providers of `family` that are on: itself (whether or
/// not its settings name it), then each that extends it.
fn providers(config: &Value, family: &str) -> Vec<(String, Value)> {
    let listed = config["providers"].as_object();
    let mut found = Vec::new();
    let own = listed
        .and_then(|all| all.get(family))
        .cloned()
        .unwrap_or_else(|| json!({}));
    if own["extends"].is_null() {
        found.push((family.to_owned(), own));
    }
    for (name, settings) in listed.into_iter().flatten() {
        if name != family && settings["extends"] == family {
            found.push((name.clone(), settings.clone()));
        }
    }
    found.retain(|(_, settings)| settings["enabled"] != false);
    found
}

/// The provider's own variables over the service's, less `removed`.
fn command(program: &Path, settings: &Value, removed: &[&str]) -> Command {
    let mut command = Command::new(program);
    for name in removed {
        command.env_remove(name);
    }
    command.envs(
        settings["env"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| !removed.contains(&key.as_str()))
            .filter_map(|(key, value)| Some((key, value.as_str()?))),
    );
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

/// What a command printed and said, if it ended in time: `(ok, out, err)`.
async fn output(mut command: Command, wait: Duration) -> Option<(bool, String, String)> {
    let ran = timeout(wait, command.output()).await.ok()?.ok()?;
    Some((
        ran.status.success(),
        String::from_utf8_lossy(&ran.stdout).into_owned(),
        String::from_utf8_lossy(&ran.stderr).into_owned(),
    ))
}

/// A time as the entries give it, from milliseconds or what is one
/// already; none for the Unix epoch (a window not started).
fn iso(at: &Value) -> Option<String> {
    if let Some(number) = at.as_f64().filter(|n| *n > 0.0) {
        return chrono::DateTime::from_timestamp_millis(number as i64)
            .map(|time| time.format("%Y-%m-%dT%H:%M:%SZ").to_string());
    }
    at.as_str()
        .filter(|at| !at.is_empty() && !at.starts_with("1970-"))
        .map(str::to_owned)
}

fn round(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

// ---------------------------------------------------------------- Antigravity

/// How `agy usage` finds the provider's sign-in.
#[derive(Debug, PartialEq)]
enum SignIn {
    /// A copy of the token file of its folder, in a home of its own.
    File(PathBuf),
    /// The system keyring, with the person's own home.
    Keyring,
}

/// How the provider signed in, if with an account: none when signed out,
/// with a key, or never found signed in.
fn sign_in(name: &str, settings: &Value) -> Option<SignIn> {
    let method = antigravity::method(settings);
    if !ACCOUNTS.contains(&method) {
        return None;
    }
    // A custom Antigravity account must have its own `GEMINI_HOME`; falling back
    // to the built-in default folder would read the default account's quota twice.
    if name != "antigravity"
        && settings
            .pointer("/env/GEMINI_HOME")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
            .is_none()
    {
        return None;
    }
    let folder = antigravity::home(settings)?;
    let state = antigravity::read_auth_state(&folder, method);
    if state.as_deref() == Some("unauthenticated") {
        return None;
    }
    let token = folder.join(antigravity::APP_DATA).join(TOKEN);
    if token
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    {
        return Some(SignIn::File(token));
    }
    // `oauth-personal` always stores credentials in the profile's own token file
    // (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), so a personal profile without one is
    // not signed in. `oauth-business` may keep its sign-in in the OS keyring,
    // which is shared across profiles, so only the built-in provider reads it.
    (method == "oauth-business"
        && state.as_deref() == Some("authenticated")
        && name == "antigravity")
        .then_some(SignIn::Keyring)
}

/// `1.5.22` of what `agy --version` prints.
fn version(said: &str) -> Option<(u64, u64, u64)> {
    let mut parts = said.split_whitespace().last()?.split('.');
    let mut next = || parts.next()?.trim().parse::<u64>().ok();
    Some((next()?, next()?, next().unwrap_or(0)))
}

/// Collision-free, case-insensitive-safe filesystem key so distinct provider IDs
/// (e.g. `team/work` vs `team_work`, or `Work` vs `work` on macOS APFS) never overwrite
/// each other's copied credential file during parallel quota reads.
fn safe_dir_key(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "_{byte:02x}");
        }
    }
    if out.is_empty() {
        "_empty".to_owned()
    } else {
        out
    }
}

/// Where the copy of a provider's token goes, in a home of its own: `(home, copy)`.
fn copied(home: &Path, name: &str) -> (PathBuf, PathBuf) {
    let private = home
        .join("usage")
        .join("antigravity")
        .join(safe_dir_key(name));
    let copy = private.join(".gemini/antigravity-cli").join(TOKEN);
    (private, copy)
}

/// Legacy token copy path written by older releases (`name.replace(['/', '\\'], "_")`),
/// cleaned up on read/sign-out whenever it differs from the new collision-free path.
fn legacy_copied(home: &Path, name: &str) -> PathBuf {
    home.join("usage")
        .join("antigravity")
        .join(name.replace(['/', '\\'], "_"))
        .join(".gemini/antigravity-cli")
        .join(TOKEN)
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("Missing parent directory"))?;
    crate::plugin::secluded(parent).map_err(std::io::Error::other)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("token");
    let tmp = parent.join(format!(
        ".{file_name}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let write_res = options
        .open(&tmp)
        .and_then(|mut file| file.write_all(bytes));
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

async fn antigravity_usage(name: &str, settings: &Value, home: &Path) -> Option<Value> {
    let label = display_label(name, settings, "antigravity", "Antigravity");
    let how = sign_in(name, settings);
    let (private, copy) = copied(home, name);
    let legacy = legacy_copied(home, name);
    if legacy != copy {
        let _ = std::fs::remove_file(&legacy);
    }
    if !matches!(how, Some(SignIn::File(_))) {
        // Signed out, or into the keyring: no copy of a token is kept.
        let _ = std::fs::remove_file(&copy);
    }
    let how = how?;
    let agy = provider::executable("antigravity", settings)?;
    let mut asked = command(&agy, settings, &[]);
    asked.arg("--version");
    let known = output(asked, Duration::from_secs(10))
        .await
        .and_then(|(_, out, _)| version(&out));
    let said = if known.is_some_and(|known| known < USAGE_SINCE) {
        Err(UPDATE)
    } else {
        let mut asked = command(&agy, settings, antigravity::REMOVED);
        asked
            .args(["usage", "--json"])
            .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        match how {
            SignIn::File(token) => {
                // Copied each time, so that the reading follows the provider's sign-in as it is now.
                match std::fs::read(&token).and_then(|bytes| write_private(&copy, &bytes)) {
                    Ok(()) => {
                        // Keeps the CLI on the token file instead of the keyring entry every profile shares.
                        let ssh = std::env::var("SSH_CONNECTION")
                            .ok()
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "127.0.0.1 0 127.0.0.1 0".into());
                        asked
                            .current_dir(&private)
                            .env("HOME", &private)
                            .env("USERPROFILE", &private)
                            .env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")
                            .env("AGY_ACP_FORCE_FILE_STORAGE", "1")
                            .env("SSH_CONNECTION", ssh);
                        ask_agy(asked).await
                    }
                    Err(_) => Err(FAILED),
                }
            }
            SignIn::Keyring => {
                let _ = crate::plugin::secluded(&private);
                asked.current_dir(&private);
                ask_agy(asked).await
            }
        }
    };
    Some(match said {
        Ok(summary) => antigravity_entry(name, &label, &summary),
        Err(error) => {
            let mut entry = json!({
                "providerId": name,
                "family": "antigravity",
                "displayName": label,
                "windows": [],
                "error": error,
            });
            // Which CLI to update: a client on this computer offers to, the way it was installed.
            if error == UPDATE {
                entry["updateProgram"] = json!(agy.display().to_string());
            }
            entry
        }
    })
}

/// `agy usage --json`'s summary, or why there is none.
async fn ask_agy(command: Command) -> Result<Value, &'static str> {
    let Some((ok, out, err)) = output(command, Duration::from_secs(30)).await else {
        return Err(FAILED);
    };
    if !ok {
        let why = err.to_lowercase();
        if why.contains("please sign in") {
            return Err(SIGN_IN);
        }
        // One whose version could not be told says so by not knowing the command.
        if why.contains("unexpected argument \"usage\"")
            || why.contains("flags provided but not defined")
        {
            return Err(UPDATE);
        }
        return Err(FAILED);
    }
    let said: Value = serde_json::from_str(out.trim()).map_err(|_| FAILED)?;
    if said["status"] != "SUCCESS" || said["command"]["name"] != "usage" {
        return Err(FAILED);
    }
    Ok(said["command"]["data"].clone())
}

fn antigravity_window_sort_key(window: &Value) -> (u8, String, u8, String) {
    let id = window["id"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let group = window["group"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let id_prefix = id.rsplit_once('-').map(|(head, _)| head).unwrap_or("");
    let group_rank =
        if id_prefix == "gemini" || id_prefix.starts_with("gemini-") || group.starts_with("gemini")
        {
            0
        } else if id_prefix == "3p"
            || id_prefix.starts_with("3p-")
            || group.contains("claude")
            || group.contains("gpt")
        {
            1
        } else {
            2
        };
    let group_key = if !group.is_empty() && group != "antigravity" {
        group
    } else if !id_prefix.is_empty() {
        id_prefix.to_owned()
    } else {
        id.clone()
    };
    let kind_rank = match window["kind"].as_str().unwrap_or_default() {
        "session" => 0,
        "weekly" => 1,
        "monthly" => 2,
        _ => 3,
    };
    (group_rank, group_key, kind_rank, id)
}

/// All model groups' limits inside one provider entry, keeping each bucket's
/// stable id (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`, …) sorted by
/// model family then cadence so multi-account tables and model-specific banners
/// align cleanly.
fn antigravity_entry(name: &str, label: &str, summary: &Value) -> Value {
    let groups: Vec<&Value> = summary["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|group| group.is_object())
        .collect();
    let multi_group = groups.len() > 1;
    let mut windows = Vec::new();
    for (group_index, group) in groups.into_iter().enumerate() {
        let group_name = group["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let Some(left) = bucket["remaining_fraction"].as_f64() else {
                continue;
            };
            let window_kind = bucket["window"].as_str().unwrap_or_default();
            let kind = match window_kind {
                "5h" => "session",
                "weekly" => "weekly",
                "monthly" => "monthly",
                _ => "other",
            };
            let short_window = match window_kind {
                "5h" => "5h",
                "weekly" => "Weekly",
                "monthly" => "Monthly",
                _ => bucket["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(window_kind),
            };
            let raw_id = bucket["id"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let base_id = raw_id
                .or_else(|| (!window_kind.is_empty()).then_some(window_kind))
                .or_else(|| (!short_window.is_empty()).then_some(short_window))
                .unwrap_or("quota");
            let id = if windows.iter().any(|w: &Value| w["id"] == base_id) {
                format!("{base_id}-{}", group_index + 1)
            } else {
                base_id.to_owned()
            };
            let window_label = if multi_group {
                let prefix = group_name.as_deref().unwrap_or("Antigravity");
                if short_window.is_empty() {
                    prefix.to_owned()
                } else {
                    format!("{prefix} · {short_window}")
                }
            } else if window_kind == "5h" {
                "Session".to_owned()
            } else if !short_window.is_empty() {
                short_window.to_owned()
            } else {
                id.clone()
            };
            let mut row = json!({
                "id": id,
                "kind": kind,
                "label": window_label,
                "usedPct": round(100.0 - left.clamp(0.0, 1.0) * 100.0),
                "resetsAt": iso(&bucket["reset_time"]),
            });
            if let Some(group_name) = group_name.as_deref() {
                row["group"] = json!(group_name);
            }
            windows.push(row);
        }
    }
    windows.sort_by_key(antigravity_window_sort_key);
    json!({
        "providerId": name,
        "family": "antigravity",
        "displayName": label,
        "windows": windows,
    })
}

// ----------------------------------------------------------------------- Grok

async fn grok_usage(name: &str, settings: &Value) -> Option<Value> {
    let grok = provider::executable("grok", settings)?;
    // An older Grok Build takes `acp` (below) for a prompt: it is asked
    // nothing.
    if provider::grok::check(&grok, settings).await.is_err() {
        return None;
    }
    let mut asked = command(&grok, settings, &[]);
    asked.args(["usage", "--json"]);
    let (said, why) = match output(asked, Duration::from_secs(25)).await {
        Some((ok, out, err)) => (
            ok.then(|| serde_json::from_str::<Value>(out.trim()).ok())
                .flatten(),
            err.to_lowercase(),
        ),
        None => (None, String::new()),
    };
    let mut windows = said.as_ref().map(grok_windows).unwrap_or_default();
    let mut plan = said.as_ref().and_then(|said| {
        ["planName", "plan"]
            .iter()
            .find_map(|key| said[*key].as_str().map(str::to_owned))
    });
    // Not signed in, or managed by a team: nothing to show. A Grok that
    // cannot say it this way is asked the other.
    if windows.is_empty() && !why.contains("not signed in") && !why.contains("managed by your team")
    {
        let billing = billing(&grok, settings).await;
        (plan, windows) = grok_billing(billing.as_ref());
    }
    if windows.is_empty() {
        return None;
    }
    let label = display_label(name, settings, "grok", "Grok");
    Some(json!({
        "providerId": name,
        "family": "grok",
        "displayName": label,
        "planLabel": plan,
        "windows": windows,
    }))
}

/// `_x.ai/billing` of Grok's ACP server, after `initialize`.
async fn billing(grok: &Path, settings: &Value) -> Option<Value> {
    let mut asked = command(grok, settings, &[]);
    asked.arg("acp").stdin(Stdio::piped()).stderr(Stdio::null());
    let mut child = asked.spawn().ok()?;
    let mut input = child.stdin.take()?;
    let mut lines = BufReader::new(child.stdout.take()?).lines();
    let exchange = async {
        let calls = [
            ("initialize", provider::grok::initialize()),
            ("_x.ai/billing", json!({})),
        ];
        let mut result = Value::Null;
        for (number, (method, params)) in calls.into_iter().enumerate() {
            let id = number + 1;
            let call = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
            input.write_all(format!("{call}\n").as_bytes()).await.ok()?;
            input.flush().await.ok()?;
            loop {
                let line = lines.next_line().await.ok()??;
                let Ok(said) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if said["id"] == id && said["method"].is_null() {
                    result = said["result"].clone();
                    break;
                }
            }
            if result.is_null() {
                return None;
            }
        }
        Some(result)
    };
    timeout(Duration::from_secs(25), exchange).await.ok()?
}

/// The plan's limits in what `grok usage --json` prints, wherever they are in it.
fn grok_windows(said: &Value) -> Vec<Value> {
    fn look(value: &Value, windows: &mut Vec<Value>) {
        match value {
            Value::Array(all) => all.iter().for_each(|each| look(each, windows)),
            Value::Object(map) => {
                let used = map.get("usedPercent").or_else(|| map.get("used_percent"));
                if let Some(used) = used.and_then(Value::as_f64) {
                    let period = map.get("period").and_then(Value::as_str).unwrap_or("plan");
                    if !windows.iter().any(|window| window["id"] == period) {
                        let resets = ["resetsAtMs", "resetsAt", "resets_at", "resetAt"]
                            .iter()
                            .filter_map(|key| map.get(*key))
                            .find(|at| !at.is_null() && *at != "" && *at != 0);
                        let label = match period {
                            "weekly" => "Weekly".to_owned(),
                            "monthly" => "Monthly".to_owned(),
                            _ => {
                                let mut chars = period.chars();
                                chars
                                    .next()
                                    .map(|first| first.to_uppercase().chain(chars).collect())
                                    .unwrap_or_default()
                            }
                        };
                        windows.push(json!({"id":period,"label":label,
                            "usedPct":round(used.clamp(0.0, 100.0)),
                            "resetsAt":resets.and_then(iso)}));
                    }
                }
                map.values().for_each(|each| look(each, windows));
            }
            _ => {}
        }
    }
    let mut windows = Vec::new();
    look(said, &mut windows);
    windows
}

/// A number as Grok's billing gives one: itself, in text, or in `val`.
fn amount(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    let value = if value.is_object() {
        &value["val"]
    } else {
        value
    };
    let number = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }?;
    (number >= 0.0).then_some(number)
}

/// `_x.ai/billing`'s answer as `(plan, windows)`, read as Lody reads it.
fn grok_billing(billing: Option<&Value>) -> (Option<String>, Vec<Value>) {
    let Some(mut billing) = billing else {
        return (None, Vec::new());
    };
    if billing.get("result").is_some() {
        billing = &billing["result"];
    }
    let config = &billing["config"];
    if !config.is_object() {
        return (None, Vec::new());
    }
    let current = config
        .get("currentPeriod")
        .filter(|period| period.is_object());
    let period = current
        .or_else(|| config["history"].as_array().and_then(|all| all.last()))
        .unwrap_or(config);
    if !period.is_object() {
        return (None, Vec::new());
    }
    let empty = json!({});
    let over = if current.is_some() { config } else { &empty };
    let mut used =
        amount(period.get("creditUsagePercent")).or_else(|| amount(over.get("creditUsagePercent")));
    if used.is_none() {
        let limit = amount(
            period
                .get("monthlyLimit")
                .or_else(|| over.get("monthlyLimit")),
        );
        let spent = [
            (period, "totalUsed"),
            (period, "includedUsed"),
            (period, "used"),
            (over, "totalUsed"),
            (over, "used"),
        ]
        .iter()
        .find_map(|(place, key)| amount(place.get(*key)));
        if let (Some(limit), Some(spent)) = (limit.filter(|limit| *limit > 0.0), spent) {
            used = Some(spent / limit * 100.0);
        }
    }
    let weekly = period["type"] == WEEKLY;
    if used.is_none()
        && config["isUnifiedBillingUser"] == true
        && current.is_some_and(|current| current["type"] == WEEKLY)
        && ["onDemandCap", "onDemandUsed", "prepaidBalance"]
            .iter()
            .all(|key| amount(config.get(*key)) == Some(0.0))
    {
        // A weekly plan with nothing bought on top and nothing said: none of it is used.
        used = Some(0.0);
    }
    let plan = ["subscriptionTier", "subscription_tier"]
        .iter()
        .find_map(|key| billing[*key].as_str())
        .filter(|plan| !plan.trim().is_empty())
        .map(str::to_owned);
    let Some(used) = used else {
        return (plan, Vec::new());
    };
    let ends = ["end", "billingPeriodEnd"]
        .iter()
        .map(|key| &period[*key])
        .chain([&config["billingPeriodEnd"]])
        .find(|at| !at.is_null())
        .and_then(iso);
    (
        plan,
        vec![json!({
            "id": if weekly { "weekly" } else { "period" },
            "label": if weekly { "Weekly" } else { "Billing period" },
            "usedPct": round(used.min(100.0)),
            "resetsAt": ends,
        })],
    )
}

#[cfg(test)]
mod tests;
