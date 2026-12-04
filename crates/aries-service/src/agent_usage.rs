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
use serde_json::{Value, json};
use std::{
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

/// The last reading, with the settings it was read with.
static KEPT: Mutex<Option<(Instant, String, Vec<Value>)>> = Mutex::new(None);

/// Fast, non-blocking lookup of the last cached Antigravity/Grok quota entry for `name`
/// (never spawns CLIs).
pub fn cached(name: &str) -> Option<Value> {
    let guard = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (at, _, entries) = guard.as_ref()?;
    let age = at.elapsed();
    if age > Duration::from_secs(30 * 60) {
        return None;
    }
    let entry = entries
        .iter()
        .find(|e| e["providerId"].as_str() == Some(name) && e["error"].is_null())?;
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

/// The entries of each Antigravity and Grok provider that is there.
/// `home`: the service's, where the copies of tokens are kept.
pub async fn read(config: &Value, home: &Path) -> Vec<Value> {
    let key = config["providers"].to_string();
    if let Some((at, known, entries)) = KEPT.lock().unwrap().as_ref()
        && at.elapsed() < FRESH
        && *known == key
    {
        return entries.clone();
    }
    let mut entries = Vec::new();
    for (name, settings) in providers(config, "antigravity") {
        entries.extend(antigravity_usage(&name, &settings, home).await);
    }
    for (name, settings) in providers(config, "grok") {
        entries.extend(grok_usage(&name, &settings).await);
    }
    // Kept only when all were read: an error is asked about again.
    if !entries.iter().any(|entry| entry["error"].is_string()) {
        *KEPT.lock().unwrap() = Some((Instant::now(), key, entries.clone()));
    }
    entries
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
    let folder = antigravity::home(settings)?;
    let state = antigravity::read_auth_state(&folder, method);
    if state.as_deref() == Some("unauthenticated") {
        return None;
    }
    let token = folder.join(antigravity::APP_DATA).join(TOKEN);
    if token.is_file() {
        return Some(SignIn::File(token));
    }
    // The keyring holds one sign-in for every profile: only the built-in
    // provider's is read from it.
    (state.as_deref() == Some("authenticated") && name == "antigravity").then_some(SignIn::Keyring)
}

/// `1.5.22` of what `agy --version` prints.
fn version(said: &str) -> Option<(u64, u64, u64)> {
    let mut parts = said.split_whitespace().last()?.split('.');
    let mut next = || parts.next()?.trim().parse::<u64>().ok();
    Some((next()?, next()?, next().unwrap_or(0)))
}

/// Where the copy of a provider's token goes, in a home of its own: `(home, copy)`.
fn copied(home: &Path, name: &str) -> (PathBuf, PathBuf) {
    let private = home
        .join("usage")
        .join("antigravity")
        .join(name.replace(['/', '\\'], "_"));
    let copy = private.join(".gemini/antigravity-cli").join(TOKEN);
    (private, copy)
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        crate::plugin::secluded(parent).map_err(std::io::Error::other)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    options.open(path)?.write_all(bytes)
}

async fn antigravity_usage(name: &str, settings: &Value, home: &Path) -> Vec<Value> {
    let label = settings["label"]
        .as_str()
        .unwrap_or("Antigravity")
        .to_owned();
    let how = sign_in(name, settings);
    let (private, copy) = copied(home, name);
    if !matches!(how, Some(SignIn::File(_))) {
        // Signed out, or into the keyring: no copy of a token is kept.
        let _ = std::fs::remove_file(&copy);
    }
    let Some(how) = how else {
        return Vec::new();
    };
    let Some(agy) = provider::executable("antigravity", settings) else {
        return Vec::new();
    };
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
    match said {
        Ok(summary) => antigravity_entries(name, &label, &summary),
        Err(error) => {
            let mut entry =
                json!({"providerId":name,"displayName":label,"windows":[],"error":error});
            // Which CLI to update: a client on this computer offers to, the way it was installed.
            if error == UPDATE {
                entry["updateProgram"] = json!(agy.display().to_string());
            }
            vec![entry]
        }
    }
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

/// A group's limits as windows: `5h` and `weekly`.
fn antigravity_windows(group: &Value) -> Vec<Value> {
    let mut windows = Vec::new();
    for bucket in group["buckets"].as_array().into_iter().flatten() {
        let Some(left) = bucket["remaining_fraction"].as_f64() else {
            continue;
        };
        let kind = bucket["window"]
            .as_str()
            .or_else(|| bucket["id"].as_str())
            .unwrap_or_default();
        let label = match kind {
            "5h" => "Session",
            "weekly" => "Weekly",
            _ => bucket["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(kind),
        };
        if label.is_empty() {
            continue;
        }
        windows.push(json!({
            "id": if kind.is_empty() { label } else { kind },
            "label": label,
            "usedPct": round(100.0 - left.clamp(0.0, 1.0) * 100.0),
            "resetsAt": iso(&bucket["reset_time"]),
        }));
    }
    windows
}

/// What was said as entries: one for each group of models, which share
/// limits (Gemini's, Claude and GPT's). The first is the provider's own,
/// which the composer's warning looks for.
fn antigravity_entries(name: &str, label: &str, summary: &Value) -> Vec<Value> {
    let groups: Vec<(&Value, Vec<Value>)> = summary["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|group| group.is_object())
        .map(|group| (group, antigravity_windows(group)))
        .filter(|(_, windows)| !windows.is_empty())
        .collect();
    let only = groups.len() == 1;
    let entries: Vec<Value> = groups
        .into_iter()
        .enumerate()
        .map(|(at, (group, windows))| {
            let models = group["name"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Group {}", at + 1));
            json!({
                "providerId": if at == 0 { name.to_owned() } else { format!("{name}/{}", at + 1) },
                "displayName": if only { label.to_owned() } else { format!("{label} · {models}") },
                "windows": windows,
            })
        })
        .collect();
    if entries.is_empty() {
        return vec![json!({"providerId":name,"displayName":label,"windows":[]})];
    }
    entries
}

// ----------------------------------------------------------------------- Grok

async fn grok_usage(name: &str, settings: &Value) -> Vec<Value> {
    let Some(grok) = provider::executable("grok", settings) else {
        return Vec::new();
    };
    // An older Grok Build takes `acp` (below) for a prompt: it is asked
    // nothing.
    if provider::grok::check(&grok, settings).await.is_err() {
        return Vec::new();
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
        return Vec::new();
    }
    let label = settings["label"].as_str().unwrap_or("Grok");
    vec![json!({"providerId":name,"displayName":label,"planLabel":plan,"windows":windows})]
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
mod tests {
    use super::*;

    fn gemini() -> Value {
        json!({"name":"Gemini models","buckets":[
            {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.25,"reset_time":"2026-12-07T00:00:00Z"},
            // An untouched limit: its window has not started.
            {"id":"gemini-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]})
    }

    fn others() -> Value {
        json!({"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.9}]})
    }

    #[test]
    fn each_group_of_models_is_an_entry_the_first_the_provider_s_own() {
        let read = antigravity_entries(
            "antigravity",
            "Antigravity",
            &json!({"groups":[gemini(), others()]}),
        );
        assert_eq!(read[0]["providerId"], "antigravity");
        assert_eq!(read[0]["displayName"], "Antigravity · Gemini models");
        assert_eq!(
            read[0]["windows"],
            json!([
                {"id":"weekly","label":"Weekly","usedPct":75.0,"resetsAt":"2026-12-07T00:00:00Z"},
                {"id":"5h","label":"Session","usedPct":0.0,"resetsAt":null}])
        );
        assert_eq!(read[1]["providerId"], "antigravity/2");
        assert_eq!(read[1]["windows"][0]["usedPct"], 10.0);
        let only = antigravity_entries("antigravity", "Antigravity", &json!({"groups":[gemini()]}));
        assert_eq!(only.len(), 1);
        assert_eq!(only[0]["displayName"], "Antigravity");
    }

    #[test]
    fn versions_are_read_and_compared() {
        assert_eq!(version("1.5.23\n"), Some((1, 5, 23)));
        assert_eq!(version("agy 1.6"), Some((1, 6, 0)));
        assert_eq!(version("unknown"), None);
        assert!(version("1.5.21").unwrap() < USAGE_SINCE);
        assert!(version("1.5.22").unwrap() >= USAGE_SINCE);
    }

    #[test]
    fn grok_s_usage_and_billing_are_read() {
        let said = json!({"type":"planUsage","planName":"SuperGrok","usage":{"period":"weekly","usedPercent":37.5,"resetsAtMs":1796601600000u64}});
        assert_eq!(
            grok_windows(&said),
            vec![
                json!({"id":"weekly","label":"Weekly","usedPct":37.5,"resetsAt":"2026-12-07T00:00:00Z"})
            ]
        );
        let billing = json!({"result":{"subscriptionTier":"SuperGrok Heavy","config":{"isUnifiedBillingUser":true,"currentPeriod":{
            "type":WEEKLY,"creditUsagePercent":12.5,"end":"2026-12-08T00:00:00Z"}}}});
        assert_eq!(
            grok_billing(Some(&billing)),
            (
                Some("SuperGrok Heavy".to_owned()),
                vec![
                    json!({"id":"weekly","label":"Weekly","usedPct":12.5,"resetsAt":"2026-12-08T00:00:00Z"})
                ]
            )
        );
        // Used of a limit, where no percentage is said; and nothing where neither is.
        let spent = json!({"config":{"billingPeriodEnd":"2027-01-01T00:00:00Z","monthlyLimit":{"val":"200"},"totalUsed":{"val":50}}});
        assert_eq!(
            grok_billing(Some(&spent)).1,
            vec![
                json!({"id":"period","label":"Billing period","usedPct":25.0,"resetsAt":"2027-01-01T00:00:00Z"})
            ]
        );
        assert_eq!(
            grok_billing(Some(&json!({"config":{}}))),
            (None, Vec::new())
        );
        assert_eq!(grok_billing(None), (None, Vec::new()));
    }

    #[test]
    fn each_provider_of_a_family_that_is_on_is_read() {
        let config = json!({"providers":{"work":{"extends":"antigravity","label":"Work"},"codex":{},"grok":{"enabled":false}}});
        let names = |family| {
            providers(&config, family)
                .into_iter()
                .map(|(name, _)| name)
                .collect::<Vec<_>>()
        };
        assert_eq!(names("antigravity"), ["antigravity", "work"]);
        assert!(names("grok").is_empty());
    }

    fn signed(folder: &Path, status: Option<&str>, token: bool) -> Value {
        let app = folder.join(antigravity::APP_DATA);
        std::fs::create_dir_all(&app).unwrap();
        let _ = std::fs::remove_file(app.join(TOKEN));
        if token {
            std::fs::write(app.join(TOKEN), "{}").unwrap();
        }
        let _ = std::fs::remove_file(app.join(antigravity::AUTH_STATE_FILE));
        if let Some(status) = status {
            std::fs::write(
                app.join(antigravity::AUTH_STATE_FILE),
                json!({"authMethod":"oauth-personal","status":status}).to_string(),
            )
            .unwrap();
        }
        json!({"env":{"GEMINI_HOME":folder}})
    }

    #[test]
    fn a_sign_in_is_read_from_the_token_file_else_the_keyring_of_the_built_in_provider() {
        let dir = tempfile::tempdir().unwrap();
        let settings = signed(dir.path(), Some("authenticated"), true);
        assert!(matches!(
            sign_in("antigravity", &settings),
            Some(SignIn::File(_))
        ));
        assert!(matches!(sign_in("work", &settings), Some(SignIn::File(_))));
        // Signed in through the service, the CLI keeping its token in the keyring.
        let settings = signed(dir.path(), Some("authenticated"), false);
        assert_eq!(sign_in("antigravity", &settings), Some(SignIn::Keyring));
        // Another account is not read from the keyring every profile shares.
        assert_eq!(sign_in("work", &settings), None);
        // Never found signed in, or signed out.
        assert_eq!(
            sign_in("antigravity", &signed(dir.path(), None, false)),
            None
        );
        assert_eq!(
            sign_in(
                "antigravity",
                &signed(dir.path(), Some("unauthenticated"), true)
            ),
            None
        );
        // A key has no plan of the account's to read.
        let mut keyed = signed(dir.path(), Some("authenticated"), true);
        keyed["authMethod"] = json!("gemini-api-key");
        assert_eq!(sign_in("antigravity", &keyed), None);
    }

    /// An `agy` that says its version and, for `usage --json`, a summary
    /// and where it found its sign-in.
    #[cfg(unix)]
    fn fake_agy(dir: &Path, version: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("agy");
        let seen = dir.join("seen");
        let said =
            json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[gemini()]}}});
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo {version} && exit 0\n\
                 [ \"$1 $2\" = \"usage --json\" ] || exit 9\n\
                 if [ -f \"$HOME/.gemini/antigravity-cli/{TOKEN}\" ]; then echo \"file|$HOME|$GEMINI_HOME\" > '{}';\n\
                 else echo \"keyring|$HOME|$GEMINI_HOME\" > '{}'; fi\n\
                 echo '{said}'\n",
                seen.display(),
                seen.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_is_asked_with_a_copy_of_the_token_else_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let service = dir.path().join("service");
        let folder = dir.path().join("profile");
        let agy = fake_agy(dir.path(), "1.5.23");
        let mut settings = signed(&folder, Some("authenticated"), true);
        settings["command"] = json!([agy]);
        let read = antigravity_usage("antigravity", &settings, &service).await;
        assert_eq!(read[0]["windows"][0]["usedPct"], 75.0, "{read:?}");
        let seen = std::fs::read_to_string(dir.path().join("seen")).unwrap();
        let (private, copy) = copied(&service, "antigravity");
        assert_eq!(seen.trim(), format!("file|{}|", private.display()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        // The token in the keyring: the person's own home, and no copy kept.
        let mut settings = signed(&folder, Some("authenticated"), false);
        settings["command"] = json!([agy]);
        let read = antigravity_usage("antigravity", &settings, &service).await;
        assert_eq!(read[0]["windows"][0]["usedPct"], 75.0, "{read:?}");
        let seen = std::fs::read_to_string(dir.path().join("seen")).unwrap();
        // (`keyring` or `file`, as the person's own home has it.)
        assert!(
            seen.trim()
                .ends_with(&format!("|{}|", std::env::var("HOME").unwrap())),
            "{seen}"
        );
        assert!(!copy.exists());
        // An older CLI is asked nothing and says to update.
        std::fs::remove_file(dir.path().join("seen")).unwrap();
        let mut settings = signed(&folder, Some("authenticated"), true);
        settings["command"] = json!([fake_agy(dir.path(), "1.5.14")]);
        let read = antigravity_usage("antigravity", &settings, &service).await;
        assert_eq!(read[0]["error"], UPDATE);
        assert_eq!(
            read[0]["updateProgram"],
            dir.path().join("agy").display().to_string()
        );
        assert!(!dir.path().join("seen").exists());
        // Signed out: nothing, and the copy goes.
        let mut settings = signed(&folder, Some("unauthenticated"), true);
        settings["command"] = json!([agy]);
        assert!(
            antigravity_usage("antigravity", &settings, &service)
                .await
                .is_empty()
        );
        assert!(!copy.exists());
    }
}
