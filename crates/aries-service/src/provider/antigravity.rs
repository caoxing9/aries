//! Antigravity CLI (`agy acp`), Google's agent and Gemini CLI's successor,
//! through the Agent Client Protocol, driven as T3 Code drives it (its
//! `AntigravityAdapterV2`): the official CLI does all that touches the
//! account, and this host only starts it, speaks ACP to it and answers
//! what it asks. Nothing here reads its credentials or calls Google.
//!
//! Each provider (each account) has a folder of its own, the CLI's
//! `--gemini-dir` (under `~/.aries/providers/antigravity/` by default): its
//! sign-in, settings and conversations, with global rules and skills linked
//! from `~/.gemini`. Auto-update is disabled (`AGY_CLI_DISABLE_AUTO_UPDATE=true`),
//! and personal Google accounts (`oauth-personal`) set
//! `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` alongside `SSH_CONNECTION` so every
//! `agy` 1.5.x release (including 1.5.16+ on macOS with an unlocked login
//! Keychain) keeps credentials per-profile instead of in one shared OS keyring
//! entry, signing in through `agy acp --login` (paste-code flow) and signing
//! out through ACP's native `logout` RPC.

use super::{Command, Emit, Event, FailureKind, IDLE, Outcome, Process, Start, acp::row};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

/// The CLI's program name (`antigravity` may be its editor's).
pub(crate) const PROGRAM: &str = "agy";
/// The variable naming a provider's folder, as T3 Code sets it.
pub(crate) const HOME_VAR: &str = "GEMINI_HOME";
/// The folder of the built-in Antigravity provider, under the home folder.
pub(crate) const DEFAULT_HOME: &str = ".aries/providers/antigravity/default";
/// Where in its folder the ACP server keeps its own (a relative path: the
/// CLI puts it under `--gemini-dir` whatever it is given).
pub(crate) const APP_DATA: &str = "antigravity-acp";
/// The token files Antigravity CLI may keep in `antigravity-acp`.
pub(crate) const TOKEN_FILES: [&str; 2] = ["antigravity-oauth-token", "acp_token.json"];
/// Aries's own non-secret marker recording the last verified auth state
/// (`authenticated` / `unauthenticated`) for the active `authMethod`,
/// because `agy` 1.5.x may keep credentials in the OS keyring or internal
/// cache rather than a fixed token file.
pub(crate) const AUTH_STATE_FILE: &str = "aries-auth.json";
/// What the service's environment may hold that would sign the CLI in
/// otherwise than its folder says, or change how it runs: left out, as
/// T3 Code leaves them out (`antigravityAuthSupport.ts`).
pub(crate) const REMOVED: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "ANTIGRAVITY_HARNESS_PATH",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];
/// Variables removed during `agy acp --login` so it prints the Google link
/// instead of opening a browser on the host.
const REMOVED_CODE_LOGIN: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "ANTIGRAVITY_HARNESS_PATH",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
    "DISPLAY",
    "WAYLAND_DISPLAY",
];
/// What the browser stand-in writes before a sign-in link: a session
/// that meets one is not signed in (the link is never opened or shown).
const LINK_MARK: &str = "__ARIES_ANTIGRAVITY_SIGN_IN__";
/// Where `agy acp --login` sends Google; the page displays a code the user
/// pastes back.
const CODE_REDIRECT_URI: &str = "https://antigravity.google/oauth-callback";
/// How long a stop waits for the turn to end before the CLI is ended.
const STOP_WAIT: Duration = Duration::from_secs(15);
/// After `usage_update` in a detached (post-settle) wake turn, settle once quiet.
const DETACHED_SETTLE: Duration = Duration::from_secs(2);
/// Fallback quiet window for a detached wake turn that does not emit `usage_update`.
const DETACHED_QUIET: Duration = Duration::from_secs(6);
/// Safety limit while waiting for a model reply after a detached tool or thought.
const DETACHED_TOOL_WAIT: Duration = Duration::from_secs(60);
/// Interval for checking tracked subagent/swarm `transcript.jsonl` files for completion/wakeups.
const SUBAGENT_POLL: Duration = Duration::from_secs(2);
/// The sign-ins the CLI offers, as `authenticate` names them.
const METHODS: [&str; 4] = [
    "oauth-personal",
    "oauth-business",
    "gemini-api-key",
    "agent-platform",
];

fn has_token(home: &Path) -> bool {
    TOKEN_FILES.iter().any(|name| {
        home.join(APP_DATA)
            .join(name)
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    })
}

pub(crate) fn read_auth_state(home: &Path, expected_method: &str) -> Option<String> {
    let bytes = std::fs::read(home.join(APP_DATA).join(AUTH_STATE_FILE)).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    if value["authMethod"].as_str() != Some(expected_method) {
        return None;
    }
    value["status"].as_str().map(str::to_owned)
}

fn save_auth_state(home: &Path, method: &str, status: &str) {
    let dir = home.join(APP_DATA);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(
        dir.join(AUTH_STATE_FILE),
        format!("{}\n", json!({"status": status, "authMethod": method})),
    );
}

/// The provider's folder: the one its settings name, else the default
/// (`~/.aries/providers/antigravity/default`).
pub(crate) fn home(settings: &Value) -> Option<PathBuf> {
    if let Some(dir) = settings
        .pointer("/env/GEMINI_HOME")
        .and_then(Value::as_str)
        .filter(|dir| !dir.is_empty())
    {
        return Some(PathBuf::from(dir));
    }
    Some(PathBuf::from(std::env::var_os("HOME")?).join(DEFAULT_HOME))
}

/// How the provider signs in: as its settings name it, else by the key
/// they give (a Gemini API key, an Agent Platform key), else with a
/// Google account.
pub(crate) fn method(settings: &Value) -> &'static str {
    if let Some(named) = settings["authMethod"].as_str()
        && let Some(method) = METHODS.iter().find(|method| **method == named)
    {
        return method;
    }
    let has = |name: &str| {
        settings["env"][name]
            .as_str()
            .is_some_and(|value| !value.trim().is_empty())
    };
    if has("GEMINI_API_KEY") {
        "gemini-api-key"
    } else if has("GOOGLE_API_KEY") {
        "agent-platform"
    } else {
        "oauth-personal"
    }
}

/// Whether the provider is authenticated, unauthenticated, or unchecked:
/// - `authenticated`: verified by `login()` or a live ACP session (recorded
///   in `aries-auth.json`), or has a profile token file / cached models.
/// - `unauthenticated`: explicitly signed out, rejected by ACP, or missing
///   required API key / GCP project for key-based methods.
/// - `unknown`: CLI is installed (and credentials configured if key-based),
///   but access has not been checked yet.
pub(crate) fn auth_status(settings: &Value) -> Value {
    let method = method(settings);
    let dir = home(settings);
    let non_empty = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    let recorded = dir.as_deref().and_then(|h| read_auth_state(h, method));
    let has_models = !models(settings).is_empty();
    let token_file = dir.as_deref().is_some_and(has_token);
    let status = match method {
        "gemini-api-key" => {
            if !non_empty(&settings["env"]["GEMINI_API_KEY"]) {
                "unauthenticated"
            } else if recorded.as_deref() == Some("unauthenticated") {
                "unauthenticated"
            } else if recorded.as_deref() == Some("authenticated") || has_models {
                "authenticated"
            } else {
                "unknown"
            }
        }
        "agent-platform" => {
            if !non_empty(&settings["env"]["GOOGLE_API_KEY"])
                && !non_empty(&settings["gcp"]["project"])
            {
                "unauthenticated"
            } else if recorded.as_deref() == Some("unauthenticated") {
                "unauthenticated"
            } else if recorded.as_deref() == Some("authenticated") || has_models {
                "authenticated"
            } else {
                "unknown"
            }
        }
        "oauth-personal" => {
            // `oauth-personal` forces per-profile file storage
            // (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), so a profile without a
            // local token file is not signed in even if an older Keychain-era
            // `aries-auth.json` or `aries-models.json` remains on disk.
            if recorded.as_deref() == Some("unauthenticated") {
                "unauthenticated"
            } else if token_file {
                "authenticated"
            } else if recorded.as_deref() == Some("authenticated") || has_models {
                "unauthenticated"
            } else {
                "unknown"
            }
        }
        _ => {
            if recorded.as_deref() == Some("unauthenticated") {
                "unauthenticated"
            } else if recorded.as_deref() == Some("authenticated") || token_file || has_models {
                "authenticated"
            } else {
                "unknown"
            }
        }
    };
    let signed = status == "authenticated";
    json!({"loggedIn":signed,"authStatus":status,"authMethod":method,
        "configDirectory":dir.map(|home| home.display().to_string())})
}

/// What the CLI's settings in the provider's folder say: how it signs in
/// (so its own sign-out clears that one), and the Google Cloud project
/// and location the provider's settings give. Never a credential.
fn profile_settings(settings: &Value, method: &str) -> Value {
    let mut said = json!({"auth":{"type":method}});
    let project = settings["gcp"]["project"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let location = settings["gcp"]["location"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if project.is_some() || location.is_some() {
        let mut gcp = serde_json::Map::new();
        if let Some(project) = project {
            gcp.insert("project".to_owned(), json!(project));
        }
        if let Some(location) = location {
            gcp.insert("location".to_owned(), json!(location));
        }
        said["gcp"] = Value::Object(gcp);
    }
    said
}

/// Keeps only the credential matching `method` in `settings["env"]`, and
/// strips managed keys so stale keys from another method never leak.
pub(super) fn sanitized_settings(settings: &Value, method: &str) -> Value {
    let mut clean = settings.clone();
    if let Some(env) = clean.get_mut("env").and_then(Value::as_object_mut) {
        env.retain(|key, value| {
            let upper = key.to_ascii_uppercase();
            match upper.as_str() {
                "GEMINI_API_KEY" => {
                    method == "gemini-api-key"
                        && value.as_str().is_some_and(|v| !v.trim().is_empty())
                }
                "GOOGLE_API_KEY" => {
                    method == "agent-platform"
                        && value.as_str().is_some_and(|v| !v.trim().is_empty())
                }
                _ => !REMOVED.iter().any(|r| *r == upper.as_str()),
            }
        });
    }
    clean
}

/// Global user rules and skills linked from `~/.gemini` into an isolated
/// Antigravity profile, keeping credentials, hooks and MCP isolated.
const USER_CONFIG_LINKS: [&str; 6] = [
    "AGENTS.md",
    "GEMINI.md",
    "skills",
    "config/skills",
    "antigravity-cli/skills",
    "config/skills.json",
];

#[cfg(unix)]
fn link_user_config(profile: &Path, user_gemini: &Path) {
    if profile == user_gemini {
        return;
    }
    if let (Ok(a), Ok(b)) = (
        std::fs::canonicalize(profile),
        std::fs::canonicalize(user_gemini),
    ) && a == b
    {
        return;
    }
    for rel in USER_CONFIG_LINKS {
        let target = user_gemini.join(rel);
        let link = profile.join(rel);
        if !target.exists() {
            // Remove dangling symlinks: the harness creates these folders and
            // fails if a dangling link sits in the way.
            if link
                .symlink_metadata()
                .is_ok_and(|meta| meta.file_type().is_symlink())
            {
                let _ = std::fs::remove_file(&link);
            }
            continue;
        }
        match link.symlink_metadata() {
            Ok(meta) if meta.file_type().is_symlink() => {
                if std::fs::read_link(&link).ok().as_deref() == Some(target.as_path()) {
                    continue;
                }
                let _ = std::fs::remove_file(&link);
            }
            Ok(meta) if meta.is_dir() => {
                // An empty directory is the harness's placeholder; `remove_dir`
                // refuses non-empty directories, keeping profile-owned content safe.
                if std::fs::remove_dir(&link).is_err() {
                    continue;
                }
            }
            Ok(_) => continue, // Profile-owned regular file: never replace.
            Err(_) => {}
        }
        if let Some(parent) = link.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::os::unix::fs::symlink(&target, &link);
    }
}

#[cfg(not(unix))]
fn link_user_config(_profile: &Path, _user_gemini: &Path) {}

/// Offloads recursive deletion of ~1 GB Antigravity run directories off
/// the single-threaded Tokio event loop.
fn remove_dirs_bg(dirs: Vec<PathBuf>) {
    if dirs.is_empty() {
        return;
    }
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn_blocking(move || {
            for dir in dirs {
                let _ = std::fs::remove_dir_all(dir);
            }
        });
        return;
    }
    let bg = dirs.clone();
    if std::thread::Builder::new()
        .name("agy-cleanup".into())
        .spawn(move || {
            for dir in bg {
                let _ = std::fs::remove_dir_all(dir);
            }
        })
        .is_err()
    {
        for dir in dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Removes a per-run unpack directory when dropped (even on cancellation),
/// offloading the ~1 GB recursive delete off the event loop.
struct RunDir(Option<PathBuf>);

impl Drop for RunDir {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            remove_dirs_bg(vec![dir]);
        }
    }
}

/// Makes the provider's folders (its own, the ACP server's and the one
/// its runs unpack into) as only this user's, writes its settings, links
/// global rules/skills from `~/.gemini`, and makes the browser stand-in:
/// what it gives the CLI as `BROWSER`.
fn prepare(home: &Path, settings: &Value, method: &str) -> io::Result<PathBuf> {
    for dir in [home.to_path_buf(), home.join(APP_DATA), home.join("runs")] {
        std::fs::create_dir_all(&dir)?;
        private(&dir, 0o700)?;
    }
    std::fs::write(
        home.join(APP_DATA).join("settings.json"),
        format!("{}\n", profile_settings(settings, method)),
    )?;
    if let Some(user_home) = std::env::var_os("HOME").map(PathBuf::from) {
        link_user_config(home, &user_home.join(".gemini"));
    }
    // Runs left by a host that ended first, a day old: each unpacks about
    // a gigabyte, so delete them off the event loop.
    let mut stale_runs = Vec::new();
    for entry in std::fs::read_dir(home.join("runs"))?.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|at| {
                at.elapsed()
                    .is_ok_and(|age| age > Duration::from_secs(86_400))
            });
        if old {
            stale_runs.push(entry.path());
        }
    }
    remove_dirs_bg(stale_runs);
    let browser = home.join("browser");
    std::fs::write(
        &browser,
        format!("#!/bin/sh\nprintf '%s %s\\n' '{LINK_MARK}' \"$1\" >&2\nexit 0\n"),
    )?;
    private(&browser, 0o700)?;
    Ok(browser)
}

#[cfg(unix)]
fn private(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn private(_path: &Path, _mode: u32) -> io::Result<()> {
    Ok(())
}

/// What the CLI's environment has over the service's (from which
/// [`REMOVED`] is left out).
fn environment(home: &Path, run: &Path, browser: &Path, method: &str) -> Vec<(String, String)> {
    // The 1.5 CLI ignores `AGY_ACP_FORCE_FILE_STORAGE`, and 1.5.16+ ignores
    // `SSH_CONNECTION` on macOS whenever the login Keychain is unlocked unless
    // `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is set. `oauth-personal` therefore
    // sets both so every 1.5 release keeps Google sign-ins in each profile's
    // own token file and signs in via `agy acp --login`. Other methods
    // (including Gemini Enterprise, which has no `--login`) leave both unset.
    let mut env = vec![
        (HOME_VAR.to_owned(), home.display().to_string()),
        ("AGY_ACP_FORCE_FILE_STORAGE".to_owned(), "1".to_owned()),
        ("AGY_CLI_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned()),
        ("PYTHONUNBUFFERED".to_owned(), "1".to_owned()),
        ("TMPDIR".to_owned(), run.display().to_string()),
    ];
    if method == "oauth-personal" {
        let ssh = std::env::var("SSH_CONNECTION")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "127.0.0.1 0 127.0.0.1 0".to_owned());
        env.push(("SSH_CONNECTION".to_owned(), ssh));
        env.push((
            "AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_owned(),
            "1".to_owned(),
        ));
    }
    // Python splits `BROWSER` at the path separator.
    let browser = browser.display().to_string();
    if !browser.contains(':') {
        env.push(("BROWSER".to_owned(), browser));
    }
    env
}

/// Whether the CLI's `version` is one this host drives: 1.5.1 and on (it
/// opens every model to a client by its own name) and below 2.
fn supported(version: &str) -> bool {
    let version = version.trim_start_matches("agy_acp_server_");
    let numbers: Vec<u64> = version
        .split(['-', '+'])
        .next()
        .unwrap_or_default()
        .split('.')
        .map_while(|part| part.parse().ok())
        .collect();
    match numbers.as_slice() {
        [major, minor, patch, ..] => *major == 1 && (*minor, *patch) >= (5, 1),
        _ => false,
    }
}

/// Whether an error the CLI answered means it is not signed in.
fn needs_sign_in(code: i64, said: &str) -> bool {
    code == -32000 || (code == -32603 && said.contains("No browser is available here"))
}

const NOT_SIGNED_IN: &str =
    "Antigravity is not signed in: sign it in under Settings › Agents, then send this again";

/// What the CLI says before the Google sign-in link it gives a client
/// signing it in (as T3 Code reads it).
const LINK_LINE: &str = "Open the following link to authenticate the ACP server: ";

/// A Google sign-in under way: either `agy acp --login` (`Code`, where
/// Google redirects to `https://antigravity.google/oauth-callback` and the
/// person pastes the code or page URL back) or ACP `authenticate`
/// (`Loopback`, where Google redirects to this host's `127.0.0.1:<port>/`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Pending {
    Code { redirect: String, state: String },
    Loopback { redirect: String, state: String },
}

/// The query of `url` (after `?`), its names and values decoded.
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

/// `%xx` and `+` decoded.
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

/// The one value of `name` in `pairs`, if it has exactly one.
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

/// Whether `url` is a Google sign-in link coming back to this host's
/// loopback: what it comes back to and with.
fn sign_in_link(url: &str) -> Option<Pending> {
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

/// Whether `url` is `agy acp --login`'s Google sign-in link: Google's
/// `/o/oauth2/auth` coming back to `https://antigravity.google/oauth-callback`.
fn code_sign_in_link(url: &str) -> Option<Pending> {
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

/// Validates the reply pasted by the user:
/// - `Pending::Code`: either the code shown by the Antigravity page
///   (`^[\w./~-]{1,2048}$`) or that page's full URL matching this sign-in's
///   `state` and carrying one `code`.
/// - `Pending::Loopback`: to this sign-in's loopback, with its state, and
///   one code or one error.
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

/// Hands `reply` (an address on this host's loopback) to the CLI waiting
/// for it there, as the browser would.
pub(crate) async fn forward(reply: &str) -> Result<(), String> {
    let rest = reply
        .strip_prefix("http://127.0.0.1:")
        .ok_or("Not a loopback address")?;
    let (port, target) = rest.split_once('/').ok_or("Not a loopback address")?;
    let port: u16 = port.parse().map_err(|_| "Not a loopback address")?;
    // The CLI may be a moment from listening when the link is out.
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
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let request =
        format!("GET /{target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    // Nothing more to send: a server that reads to the end answers.
    let _ = stream.shutdown().await;
    let mut answer = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut answer)).await;
    Ok(())
}

/// Reads ACP responses until request `id` is answered; a sign-in link seen
/// along the way is recorded in `link`.
async fn acp_answer(
    process: &mut Option<Process>,
    id: u64,
    link: &mut Option<String>,
) -> io::Result<Result<Value, (i64, String)>> {
    acp_answer_with_updates(process, id, link, |_| {}).await
}

async fn acp_answer_with_updates(
    process: &mut Option<Process>,
    id: u64,
    link: &mut Option<String>,
    mut on_update: impl FnMut(&Value),
) -> io::Result<Result<Value, (i64, String)>> {
    loop {
        let tick = tokio::time::sleep(Duration::from_millis(250));
        tokio::select! {
            line = super::line(process) => {
                let Some(line) = line else {
                    let why = match process.take() {
                        Some(p) => p.ended().await,
                        None => String::new(),
                    };
                    return Err(io::Error::other(format!("Antigravity stopped ({why})")));
                };
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    if let Some(url) = line.trim().strip_prefix(LINK_LINE.trim_end()) {
                        link.get_or_insert_with(|| url.trim().to_owned());
                    }
                    continue;
                };
                if message["method"] == "session/update" && message["id"].is_null() {
                    on_update(&message["params"]);
                }
                if message["id"].as_u64() == Some(id) && message["method"].is_null() {
                    return Ok(match message.get("error") {
                        Some(error) if !error.is_null() => Err((
                            error["code"].as_i64().unwrap_or_default(),
                            error["message"].as_str().unwrap_or("failed").to_owned(),
                        )),
                        _ => Ok(message["result"].clone()),
                    });
                }
                // A request of the CLI's meanwhile: none is answered here.
                if !message["method"].is_null() && !message["id"].is_null() {
                    let refused = json!({"jsonrpc":"2.0","id":message["id"],"error":{"code":-32601,"message":"Not supported while signing in"}});
                    if let Some(p) = process.as_mut() {
                        p.send(&refused).await?;
                    }
                }
            }
            _ = tick => {}
        }
        // The browser stand-in's line, on the error stream.
        if link.is_none()
            && let Some(p) = process.as_ref()
        {
            let said = p.errors.borrow().iter().find_map(|line| {
                line.strip_prefix(LINK_MARK)
                    .map(|url| url.trim().to_owned())
                    .filter(|url| !url.is_empty())
            });
            *link = said;
        }
    }
}

fn auth_error(code: i64, said: String, method: &str) -> String {
    if said.contains("SUBSCRIPTION_REQUIRED") {
        "Google requires an eligible Antigravity subscription for this account".to_owned()
    } else if said.to_ascii_lowercase().contains("access_denied")
        || said.to_ascii_lowercase().contains("denied access")
    {
        "Google sign-in was not approved. Start sign-in again.".to_owned()
    } else if code == -32602 && !method.starts_with("oauth") {
        "Antigravity refused the key or project in this provider's settings".to_owned()
    } else {
        said
    }
}

/// Runs ACP `initialize` -> `authenticate` -> `session/new` to verify access
/// and cache the models offered by the account into `aries-models.json`.
async fn verify_and_cache_models(
    settings: &Value,
    home: &Path,
    browser: &Path,
    method: &str,
    discover_levels: bool,
) -> Result<(), String> {
    let run = home.join("runs").join(crate::state::id());
    std::fs::create_dir_all(&run).map_err(|e| e.to_string())?;
    private(&run, 0o700).map_err(|e| e.to_string())?;
    let _guard = RunDir(Some(run.clone()));
    let given = environment(home, &run, browser, method);
    let env: Vec<(&str, &str)> = given
        .iter()
        .map(|(n, v)| (n.as_str(), v.as_str()))
        .collect();
    let args: Vec<String> = [
        "acp",
        "--gemini-dir",
        &home.display().to_string(),
        "--app-data-dir",
        APP_DATA,
    ]
    .map(str::to_owned)
    .into();
    let clean = sanitized_settings(settings, method);
    let cwd = std::env::temp_dir().display().to_string();
    let mut process = Some(
        Process::spawn_without("antigravity", &clean, &cwd, &args, &env, REMOVED)
            .map_err(|e| e.to_string())?,
    );
    if let Some(p) = process.as_mut() {
        p.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,
            "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
            "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}}))
            .await
            .map_err(|e| e.to_string())?;
    }
    let started = tokio::time::timeout(
        Duration::from_secs(120),
        acp_answer(&mut process, 1, &mut None),
    )
    .await
    .map_err(|_| "Antigravity did not start in time".to_owned())?
    .map_err(|e| e.to_string())?
    .map_err(|(_, said)| said)?;
    let version = started["agentInfo"]["version"].as_str().unwrap_or_default();
    if !supported(version) {
        return Err(format!(
            "Antigravity CLI {version} is not one Aries runs: update it to 1.5.1 or later (brew upgrade --cask antigravity-cli, or agy update)"
        ));
    }
    if let Some(p) = process.as_mut() {
        p.send(
            &json!({"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":method}}),
        )
        .await
        .map_err(|e| e.to_string())?;
    }
    tokio::time::timeout(
        Duration::from_secs(60),
        acp_answer(&mut process, 2, &mut None),
    )
    .await
    .map_err(|_| "Antigravity timed out while verifying sign-in".to_owned())?
    .map_err(|e| e.to_string())?
    .map_err(|(code, said)| auth_error(code, said, method))?;
    if let Some(p) = process.as_mut() {
        p.send(&json!({"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":cwd,"mcpServers":[]}}))
            .await
            .map_err(|e| e.to_string())?;
    }
    let opened = tokio::time::timeout(
        Duration::from_secs(60),
        acp_answer(&mut process, 3, &mut None),
    )
    .await
    .map_err(|_| "Antigravity timed out while loading models".to_owned())?
    .map_err(|e| e.to_string())?
    .map_err(|_| {
        "Antigravity signed in, but could not open a session or list its models".to_owned()
    })?;
    let mut models = offered_models(&opened);
    let mut survey = Ok(());
    if let Some(session) = opened["sessionId"].as_str().filter(|id| !id.is_empty()) {
        let mut request = 3;
        if discover_levels && let Some(choice) = Choice::of(&opened, "model") {
            survey = probe_levels(&mut process, session, &choice, &mut models, &mut request).await;
        }
        if let Some(cli) = process.as_mut() {
            let _ = cli
                .send(&json!({"jsonrpc":"2.0","id":request + 1,
                "method":"session/close","params":{"sessionId":session}}))
                .await;
        }
    }
    let saved = save_models(home, models, false, process.as_ref());
    save_plan(home, &opened, true, process.as_ref());
    if discover_levels {
        saved.map_err(|error| error.to_string())?;
    }
    save_auth_state(home, method, "authenticated");
    survey.map_err(|error| error.to_string())
}

/// Probes a live `agy acp` session to refresh the account's cached model list
/// (`aries-models.json`).
pub async fn refresh_models(settings: &Value) -> Result<(), String> {
    let home = home(settings).ok_or_else(|| "No folder for Antigravity".to_owned())?;
    let method = method(settings);
    let browser = prepare(&home, settings, method).map_err(|e| e.to_string())?;
    verify_and_cache_models(settings, &home, &browser, method, true).await
}

fn mcp_config_path(settings: &Value) -> Option<PathBuf> {
    Some(home(settings)?.join("config").join("mcp_config.json"))
}

fn read_mcp_file(path: &Path) -> serde_json::Map<String, Value> {
    let Ok(bytes) = std::fs::read(path) else {
        return serde_json::Map::new();
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return serde_json::Map::new();
    };
    value["mcpServers"].as_object().cloned().unwrap_or_default()
}

fn mcp_pairs(value: &Value) -> Vec<Value> {
    if let Some(arr) = value.as_array() {
        return arr
            .iter()
            .filter_map(|item| {
                let name = item["name"].as_str()?.trim();
                let val = item["value"].as_str()?;
                (!name.is_empty()).then(|| json!({"name": name, "value": val}))
            })
            .collect();
    }
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| {
            let k = k.trim();
            let s = v.as_str()?;
            (!k.is_empty()).then(|| json!({"name": k, "value": s}))
        })
        .collect()
}

fn mcp_server_row(name: &str, entry: &Value, scope: &str, editable: bool) -> Value {
    let disabled = entry["disabled"] == true;
    let url = entry["serverUrl"]
        .as_str()
        .or_else(|| entry["url"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (transport, target) = if let Some(url) = url {
        let transport = if entry["type"].as_str() == Some("sse") {
            "sse"
        } else {
            "http"
        };
        (transport, url.to_owned())
    } else {
        let cmd = entry["command"].as_str().unwrap_or_default().trim();
        let args: Vec<&str> = entry["args"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let mut parts = Vec::new();
        if !cmd.is_empty() {
            parts.push(cmd);
        }
        parts.extend(args);
        ("stdio", parts.join(" "))
    };
    json!({
        "name": name,
        "status": if disabled { "disabled" } else { "enabled" },
        "scope": scope,
        "target": target,
        "transport": transport,
        "editable": editable,
        "tools": Value::Null,
        "error": "",
    })
}

/// Lists Antigravity MCP servers configured in the provider's profile
/// (`<profile>/config/mcp_config.json`) plus project-level `.mcp.json` /
/// `.gemini/mcp_config.json` servers for `cwd`.
pub fn list_mcp_servers(settings: &Value, cwd: Option<&str>) -> Vec<Value> {
    let mut rows = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(path) = mcp_config_path(settings) {
        let mut entries: Vec<_> = read_mcp_file(&path).into_iter().collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in entries {
            seen.insert(name.clone());
            rows.push(mcp_server_row(&name, &entry, "profile", true));
        }
    }
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let root = Path::new(dir);
        for rel in [".mcp.json", ".gemini/mcp_config.json"] {
            let mut entries: Vec<_> = read_mcp_file(&root.join(rel)).into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            for (name, entry) in entries {
                if seen.insert(name.clone()) {
                    rows.push(mcp_server_row(&name, &entry, "project", false));
                }
            }
        }
    }
    rows
}

/// Updates `<profile>/config/mcp_config.json` (`add`, `remove`, or `toggle`)
/// and returns the refreshed MCP server list.
pub fn mutate_mcp_server(
    settings: &Value,
    action: &str,
    params: &Value,
    cwd: Option<&str>,
) -> Result<Vec<Value>, String> {
    let path = mcp_config_path(settings).ok_or_else(|| "No folder for Antigravity".to_owned())?;
    let name = params["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120 && !s.chars().any(|c| c.is_control()))
        .ok_or_else(|| "Invalid MCP server name".to_owned())?;
    let mut doc = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if !doc["mcpServers"].is_object() {
        doc["mcpServers"] = json!({});
    }
    let servers = doc["mcpServers"].as_object_mut().unwrap();
    match action {
        "add" => {
            let target = params["target"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Command or URL is required".to_owned())?;
            let is_url = target.starts_with("http://") || target.starts_with("https://");
            let transport = match params["transport"].as_str() {
                Some("http") => "http",
                Some("sse") => "sse",
                Some("stdio") => "stdio",
                _ if is_url => "http",
                _ => "stdio",
            };
            let entry = if matches!(transport, "http" | "sse") {
                if !is_url {
                    return Err(
                        "HTTP/SSE MCP server URL must start with http:// or https://".into(),
                    );
                }
                let mut obj = json!({"serverUrl": target, "disabled": false});
                if transport == "sse" {
                    obj["type"] = json!("sse");
                }
                if let Some(headers) = params["headers"].as_object()
                    && !headers.is_empty()
                {
                    obj["headers"] = Value::Object(headers.clone());
                }
                obj
            } else {
                let args: Vec<Value> = params["args"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(|s| json!(s)))
                    .collect();
                let mut obj = json!({"command": target, "args": args, "disabled": false});
                if let Some(env) = params["env"].as_object()
                    && !env.is_empty()
                {
                    obj["env"] = Value::Object(env.clone());
                }
                obj
            };
            servers.insert(name.to_owned(), entry);
        }
        "remove" => {
            servers.remove(name);
        }
        "toggle" => {
            let enabled = params["enabled"].as_bool().unwrap_or(true);
            let entry = servers
                .get_mut(name)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("MCP server {name} is not in this profile"))?;
            entry.insert("disabled".to_owned(), json!(!enabled));
        }
        other => return Err(format!("Unsupported MCP action: {other}")),
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        private(parent, 0o700).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
    std::fs::write(&path, [bytes, b"\n".to_vec()].concat()).map_err(|e| e.to_string())?;
    private(&path, 0o600).map_err(|e| e.to_string())?;
    Ok(list_mcp_servers(settings, cwd))
}

/// Converts project-level `.mcp.json` / `.gemini/mcp_config.json` servers (that
/// are enabled and not already defined in `<profile>/config/mcp_config.json`,
/// which `agy acp` loads directly) into ACP `session/new` `mcpServers` entries.
fn session_mcp_servers(
    settings: &Value,
    cwd: &str,
    supports_http: bool,
    supports_sse: bool,
) -> Vec<Value> {
    let mut seen: std::collections::HashSet<String> = mcp_config_path(settings)
        .map(|p| read_mcp_file(&p).into_iter().map(|(k, _)| k).collect())
        .unwrap_or_default();
    let mut out = Vec::new();
    let root = Path::new(cwd);
    for rel in [".mcp.json", ".gemini/mcp_config.json"] {
        let mut entries: Vec<_> = read_mcp_file(&root.join(rel)).into_iter().collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in entries {
            if entry["disabled"] == true || !seen.insert(name.clone()) {
                continue;
            }
            let url = entry["serverUrl"]
                .as_str()
                .or_else(|| entry["url"].as_str())
                .map(str::trim)
                .filter(|s| s.starts_with("http://") || s.starts_with("https://"));
            if let Some(url) = url {
                let transport = if entry["type"].as_str() == Some("sse") {
                    "sse"
                } else {
                    "http"
                };
                if (transport == "http" && !supports_http) || (transport == "sse" && !supports_sse)
                {
                    continue;
                }
                out.push(json!({
                    "type": transport,
                    "name": name,
                    "url": url,
                    "headers": mcp_pairs(&entry["headers"]),
                }));
            } else if let Some(cmd) = entry["command"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let args: Vec<Value> = entry["args"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(|s| json!(s)))
                    .collect();
                out.push(json!({
                    "name": name,
                    "command": cmd,
                    "args": args,
                    "env": mcp_pairs(&entry["env"]),
                }));
            }
        }
    }
    out
}

/// Builds the ACP `mcpServers` list for a live Antigravity session: project
/// `.mcp.json` / `.gemini/mcp_config.json` servers plus the host-managed
/// `aries_orch` stdio server when `start.orchestration.can_orchestrate` is true
/// (never persisted to profile config or exposed in `list_mcp_servers`).
fn session_mcp_servers_for(start: &Start, supports_http: bool, supports_sse: bool) -> Vec<Value> {
    let mut out = session_mcp_servers(&start.settings, &start.cwd, supports_http, supports_sse);
    if let Some(orch) = super::acp_orch_mcp_server(start)
        && !out.iter().any(|s| s["name"] == "aries_orch")
    {
        out.push(orch);
    }
    if let Some(memory) = super::acp_memory_mcp_server(start)
        && !out.iter().any(|s| s["name"] == "aries_memory")
    {
        out.push(memory);
    }
    // Reserve the host-managed `aries_todo` server name so project `.mcp.json`
    // files cannot shadow it and inherit automatic tool approval.
    out.retain(|s| {
        let name = s["name"].as_str().unwrap_or_default();
        name != "aries_todo" && name != "aries-todo"
    });
    if let Some(todo) = super::acp_todo_mcp_server(start) {
        out.push(todo);
    }
    if let Some(computer) = super::acp_computer_mcp_server(start)
        && !out.iter().any(|s| s["name"] == crate::computer::SERVER)
    {
        out.push(computer);
    }
    if let Some(skydive) = super::acp_skydive_mcp_server(start)
        && !out.iter().any(|s| s["name"] == crate::computer::SKYDIVE)
    {
        out.push(skydive);
    }
    out
}

/// Collects ACP `session/load` replayed `session/update` notifications into
/// normalized Aries timeline items.
#[derive(Default)]
struct SessionReplay {
    items: Vec<Value>,
    calls: HashMap<String, Value>,
    call_index: HashMap<String, usize>,
    last_text_kind: Option<&'static str>,
}

impl SessionReplay {
    fn push_text(&mut self, kind: &'static str, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.last_text_kind == Some(kind)
            && let Some(last) = self.items.last_mut()
            && last["type"] == kind
            && let Some(Value::String(prev)) = last.get_mut("text")
        {
            prev.push_str(text);
            return;
        }
        self.items.push(json!({"type": kind, "text": text}));
        self.last_text_kind = Some(kind);
    }

    fn apply(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("compaction_update" | "compaction_summary_chunk") => {
                if let Some(mut item) = super::compaction::acp_update(update) {
                    if let Some(previous) = self.items.iter_mut().rev().find(|entry| {
                        entry["type"] == "compaction"
                            && entry["compactionId"] == item["compactionId"]
                    }) {
                        if item["status"] != "loading" {
                            *previous = item;
                        }
                    } else {
                        if item["status"] == "loading" {
                            item["status"] = json!("unconfirmed");
                        }
                        self.items.push(item);
                        self.last_text_kind = None;
                    }
                }
            }
            Some("user_message_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.push_text("user_message", text);
                }
            }
            Some("agent_message_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.push_text("assistant_message", text);
                }
            }
            Some("agent_thought_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.push_text("reasoning", text);
                }
            }
            Some(kind @ ("tool_call" | "tool_call_update")) => {
                let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
                    return;
                };
                let done = {
                    let call = self.calls.entry(id.clone()).or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *call = json!({});
                    }
                    if let (Some(call), Some(update)) = (call.as_object_mut(), update.as_object()) {
                        for (k, v) in update {
                            if !v.is_null() && k != "sessionUpdate" {
                                call.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    is_terminal_call_status(call["status"].as_str())
                };
                let owned_snapshot = if done { self.calls.remove(&id) } else { None };
                let snapshot = owned_snapshot.as_ref().unwrap_or_else(|| &self.calls[&id]);
                let title = snapshot["title"].as_str().unwrap_or_default();
                if title.ends_with("update_steps") {
                    if let Some(steps) = snapshot["rawInput"]["steps"].as_array() {
                        let list: Vec<_> = steps
                            .iter()
                            .map(|step| todo_item(&step["title"], step["status"].as_str()))
                            .collect();
                        self.items.push(json!({"type":"todo_list","items":list}));
                        self.last_text_kind = None;
                    }
                    return;
                }
                let shown = row(&id, snapshot);
                if let Some(&idx) = self.call_index.get(&id) {
                    self.items[idx] = shown;
                } else {
                    self.call_index.insert(id, self.items.len());
                    self.items.push(shown);
                    self.last_text_kind = None;
                }
            }
            Some("plan") => {
                let list: Vec<_> = update["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| todo_item(&entry["content"], entry["status"].as_str()))
                    .collect();
                if !list.is_empty() {
                    self.items.push(json!({"type":"todo_list","items":list}));
                    self.last_text_kind = None;
                }
            }
            _ => {}
        }
    }
}

/// Lists persisted sessions known to this Antigravity profile via ACP `session/list`.
pub async fn list_sessions(
    provider: &str,
    settings: &Value,
    limit: usize,
    query: &str,
) -> Vec<Value> {
    let Some(home) = home(settings) else {
        return Vec::new();
    };
    let method = method(settings);
    let Ok(browser) = prepare(&home, settings, method) else {
        return Vec::new();
    };
    let run = home.join("runs").join(crate::state::id());
    if std::fs::create_dir_all(&run).is_err() || private(&run, 0o700).is_err() {
        return Vec::new();
    }
    let _guard = RunDir(Some(run.clone()));
    let given = environment(&home, &run, &browser, method);
    let env: Vec<(&str, &str)> = given
        .iter()
        .map(|(n, v)| (n.as_str(), v.as_str()))
        .collect();
    let args: Vec<String> = [
        "acp",
        "--gemini-dir",
        &home.display().to_string(),
        "--app-data-dir",
        APP_DATA,
    ]
    .map(str::to_owned)
    .into();
    let clean = sanitized_settings(settings, method);
    let cwd = std::env::temp_dir().display().to_string();
    let Ok(spawned) = Process::spawn_without("antigravity", &clean, &cwd, &args, &env, REMOVED)
    else {
        return Vec::new();
    };
    let mut process = Some(spawned);
    let label = settings["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Antigravity")
        .to_owned();
    let needle = query.trim().to_lowercase();
    let listing = async {
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,
                "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
                "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}}))
                .await
                .ok()?;
        }
        let started = acp_answer(&mut process, 1, &mut None).await.ok()?.ok()?;
        if !supported(started["agentInfo"]["version"].as_str().unwrap_or_default()) {
            return Some(Vec::new());
        }
        if started
            .pointer("/agentCapabilities/sessionCapabilities/list")
            .is_none_or(Value::is_null)
        {
            return Some(Vec::new());
        }
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":method}}))
                .await
                .ok()?;
        }
        acp_answer(&mut process, 2, &mut None).await.ok()?.ok()?;

        let mut sessions = Vec::new();
        let mut cursor: Option<String> = None;
        let mut req_id = 3u64;
        for _ in 0..5 {
            let mut params = json!({});
            if let Some(c) = cursor.as_deref() {
                params["cursor"] = json!(c);
            }
            if let Some(p) = process.as_mut() {
                p.send(
                    &json!({"jsonrpc":"2.0","id":req_id,"method":"session/list","params":params}),
                )
                .await
                .ok()?;
            }
            let Ok(Ok(res)) = acp_answer(&mut process, req_id, &mut None).await else {
                break;
            };
            req_id += 1;
            for entry in res["sessions"].as_array().into_iter().flatten() {
                let Some(id) = entry["sessionId"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let cwd = entry["cwd"].as_str().unwrap_or_default();
                if cwd.is_empty() {
                    continue;
                }
                let title = entry["title"].as_str().map(str::trim).unwrap_or_default();
                if !needle.is_empty()
                    && !title.to_lowercase().contains(&needle)
                    && !cwd.to_lowercase().contains(&needle)
                {
                    continue;
                }
                let updated = entry["updatedAt"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
                sessions.push(json!({
                    "providerId": provider,
                    "providerLabel": label,
                    "providerHandleId": id,
                    "cwd": cwd,
                    "title": if title.is_empty() { Value::Null } else { json!(title) },
                    "lastActivityAt": updated,
                }));
                if sessions.len() >= limit {
                    return Some(sessions);
                }
            }
            cursor = res["nextCursor"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        Some(sessions)
    };
    let out = tokio::time::timeout(Duration::from_secs(20), listing)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    drop(process);
    out
}

/// Loads a historical Antigravity session's timeline items: reads its compact
/// `transcript.jsonl` from disk first, falling back to ACP `session/load`
/// replay when no on-disk transcript is available.
pub async fn load_session(
    settings: &Value,
    cwd: &str,
    session_id: &str,
) -> Result<Vec<Value>, String> {
    let local = crate::history::read("antigravity", settings, session_id);
    if !local.is_empty() {
        return Ok(local);
    }
    let home = home(settings).ok_or_else(|| "No folder for Antigravity".to_owned())?;
    let method = method(settings);
    let browser = prepare(&home, settings, method).map_err(|e| e.to_string())?;
    let run = home.join("runs").join(crate::state::id());
    std::fs::create_dir_all(&run).map_err(|e| e.to_string())?;
    private(&run, 0o700).map_err(|e| e.to_string())?;
    let _guard = RunDir(Some(run.clone()));
    let given = environment(&home, &run, &browser, method);
    let env: Vec<(&str, &str)> = given
        .iter()
        .map(|(n, v)| (n.as_str(), v.as_str()))
        .collect();
    let args: Vec<String> = [
        "acp",
        "--gemini-dir",
        &home.display().to_string(),
        "--app-data-dir",
        APP_DATA,
    ]
    .map(str::to_owned)
    .into();
    let clean = sanitized_settings(settings, method);
    let mut process = Some(
        Process::spawn_without("antigravity", &clean, cwd, &args, &env, REMOVED)
            .map_err(|e| e.to_string())?,
    );
    let loading = async {
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,
                "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"session":{"compaction":{}}},
                "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}}))
                .await
                .map_err(|e| e.to_string())?;
        }
        let started = acp_answer(&mut process, 1, &mut None)
            .await
            .map_err(|e| e.to_string())?
            .map_err(|(_, said)| said)?;
        if !supported(started["agentInfo"]["version"].as_str().unwrap_or_default()) {
            return Err("Antigravity CLI version is too old for session/load".to_owned());
        }
        let can_load = started["agentCapabilities"]["loadSession"] == true
            || !started["agentCapabilities"]["sessionCapabilities"]["load"].is_null();
        if !can_load {
            return Err("Antigravity CLI does not support session/load".to_owned());
        }
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":method}}))
                .await
                .map_err(|e| e.to_string())?;
        }
        acp_answer(&mut process, 2, &mut None)
            .await
            .map_err(|e| e.to_string())?
            .map_err(|(code, said)| auth_error(code, said, method))?;
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":3,"method":"session/load",
                "params":{"sessionId":session_id,"cwd":cwd,"mcpServers":[]}}))
                .await
                .map_err(|e| e.to_string())?;
        }
        let mut replay = SessionReplay::default();
        while let Some(line) = super::line(&mut process).await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["method"] == "session/update" {
                replay.apply(&message["params"]["update"]);
                continue;
            }
            if message["id"].as_u64() == Some(3) && message["method"].is_null() {
                if let Some(err) = message.get("error").filter(|v| !v.is_null()) {
                    return Err(err["message"]
                        .as_str()
                        .unwrap_or("session/load failed")
                        .to_owned());
                }
                break;
            }
        }
        if let Some(p) = process.as_mut() {
            let _ = p
                .send(&json!({"jsonrpc":"2.0","id":4,"method":"session/close","params":{"sessionId":session_id}}))
                .await;
        }
        Ok(replay.items)
    };
    let result = tokio::time::timeout(Duration::from_secs(30), loading)
        .await
        .map_err(|_| "Antigravity timed out while loading session".to_owned())?;
    drop(process);
    result
}

/// Signs the provider in to Google through Antigravity's own sign-in flow:
///
/// - For `oauth-personal` (Google account): runs `agy acp --login` in the
///   provider's folder with `SSH_CONNECTION` set and `DISPLAY` unset, so
///   the CLI prints the Google sign-in link without opening a browser and
///   stores the token in the profile instead of the shared OS keyring. The
///   user pastes the code (or page URL) from `antigravity.google/oauth-callback`,
///   which is written to stdin; once `--login` succeeds, a fresh ACP
///   process verifies access and caches the offered models.
/// - For `oauth-business` (Gemini Enterprise) and key/ADC methods: runs ACP
///   `initialize` -> `authenticate` -> `session/new` directly (capturing a
///   loopback link when the method uses browser sign-in).
pub async fn login(
    settings: &Value,
) -> io::Result<(
    Value,
    Option<Pending>,
    Option<UnboundedSender<String>>,
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>>>>,
)> {
    let settings = settings.clone();
    let home = home(&settings).ok_or_else(|| io::Error::other("No folder for Antigravity"))?;
    let method = method(&settings);
    let browser = prepare(&home, &settings, method)?;

    if method == "oauth-personal" {
        let run = home.join("runs").join(crate::state::id());
        std::fs::create_dir_all(&run)?;
        private(&run, 0o700)?;
        let mut run_guard = RunDir(Some(run.clone()));
        let given = environment(&home, &run, &browser, method);
        let env: Vec<(&str, &str)> = given
            .iter()
            .map(|(n, v)| (n.as_str(), v.as_str()))
            .collect();
        let args: Vec<String> = [
            "acp",
            "--gemini-dir",
            &home.display().to_string(),
            "--app-data-dir",
            APP_DATA,
            "--login",
        ]
        .map(str::to_owned)
        .into();
        let clean = sanitized_settings(&settings, method);
        let cwd = std::env::temp_dir().display().to_string();
        let mut process = Some(Process::spawn_without(
            "antigravity",
            &clean,
            &cwd,
            &args,
            &env,
            REMOVED_CODE_LOGIN,
        )?);
        let url = tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let Some(line) = super::line(&mut process).await else {
                    let why = match process.take() {
                        Some(p) => p.ended().await,
                        None => String::new(),
                    };
                    return Err(io::Error::other(format!("Antigravity stopped ({why})")));
                };
                let trimmed = line.trim();
                let candidate = trimmed
                    .strip_prefix(LINK_LINE.trim_end())
                    .map(str::trim)
                    .unwrap_or(trimmed);
                if candidate.starts_with("https://accounts.google.com/") {
                    return Ok(candidate.to_owned());
                }
            }
        })
        .await
        .map_err(|_| io::Error::other("Antigravity did not start sign-in in time"))??;
        let pending = code_sign_in_link(&url).ok_or_else(|| {
            io::Error::other("Antigravity gave a sign-in link that is not Google's")
        })?;
        let (submit_tx, mut submit_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let reply = json!({"authUrl": url, "codeLogin": true});
        let done_guard = RunDir(run_guard.0.take());
        let done = Box::pin(async move {
            let login_run = done_guard;
            let code = loop {
                tokio::select! {
                    received = submit_rx.recv() => {
                        match received {
                            Some(code) => break code,
                            None => return Err("Canceled".to_owned()),
                        }
                    }
                    line = super::line(&mut process) => {
                        if line.is_none() {
                            let why = match process.take() {
                                Some(p) => p.ended().await,
                                None => String::new(),
                            };
                            return Err(format!("Antigravity sign-in stopped unexpectedly ({why})"));
                        }
                    }
                }
            };
            if let Some(p) = process.as_mut() {
                use tokio::io::AsyncWriteExt;
                p.input
                    .write_all(format!("{code}\n").as_bytes())
                    .await
                    .map_err(|e| e.to_string())?;
                p.input.flush().await.map_err(|e| e.to_string())?;
                let _ = p.input.shutdown().await;
            }
            // Drain stdout until `--login` finishes storing the token and exits.
            tokio::time::timeout(Duration::from_secs(60), async {
                while super::line(&mut process).await.is_some() {}
            })
            .await
            .map_err(|_| "Antigravity timed out while finishing Google sign-in".to_owned())?;
            let Some(mut p) = process.take() else {
                return Err("Antigravity sign-in stopped unexpectedly".to_owned());
            };
            let status = tokio::time::timeout(Duration::from_secs(10), p.child.wait())
                .await
                .map_err(|_| "Antigravity sign-in did not exit in time".to_owned())?
                .map_err(|e| e.to_string())?;
            tokio::task::yield_now().await;
            if !status.success() {
                let said = p
                    .errors
                    .borrow()
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("\n");
                return Err(if said.contains("SUBSCRIPTION_REQUIRED") {
                    "Google requires an eligible Antigravity subscription for this account"
                        .to_owned()
                } else if said.is_empty() {
                    "Antigravity could not finish Google sign-in. Start sign-in again.".to_owned()
                } else {
                    format!("Antigravity could not finish Google sign-in ({said})")
                });
            }
            drop(login_run);
            verify_and_cache_models(&settings, &home, &browser, method, false).await
        });
        return Ok((reply, Some(pending), Some(submit_tx), done));
    }

    // Non-personal methods (`oauth-business`, `gemini-api-key`, `agent-platform`):
    // drive ACP `initialize` -> `authenticate` -> `session/new` directly.
    let run = home.join("runs").join(crate::state::id());
    std::fs::create_dir_all(&run)?;
    private(&run, 0o700)?;
    let mut run_guard = RunDir(Some(run.clone()));
    let given = environment(&home, &run, &browser, method);
    let env: Vec<(&str, &str)> = given
        .iter()
        .map(|(n, v)| (n.as_str(), v.as_str()))
        .collect();
    let args: Vec<String> = [
        "acp",
        "--gemini-dir",
        &home.display().to_string(),
        "--app-data-dir",
        APP_DATA,
    ]
    .map(str::to_owned)
    .into();
    let clean = sanitized_settings(&settings, method);
    let cwd = std::env::temp_dir().display().to_string();
    let mut process = Some(Process::spawn_without(
        "antigravity",
        &clean,
        &cwd,
        &args,
        &env,
        REMOVED,
    )?);
    let mut link = None;
    if let Some(p) = process.as_mut() {
        p.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,
            "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
            "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}}))
            .await?;
    }
    let started = tokio::time::timeout(
        Duration::from_secs(120),
        acp_answer(&mut process, 1, &mut link),
    )
    .await
    .map_err(|_| io::Error::other("Antigravity did not start in time"))??
    .map_err(|(_, said)| io::Error::other(said))?;
    let version = started["agentInfo"]["version"].as_str().unwrap_or_default();
    if !supported(version) {
        return Err(io::Error::other(format!(
            "Antigravity CLI {version} is not one Aries runs: update it to 1.5.1 or later (brew upgrade --cask antigravity-cli, or agy update)"
        )));
    }
    if let Some(p) = process.as_mut() {
        p.send(
            &json!({"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":method}}),
        )
        .await?;
    }
    // Until the link comes (or it is signed in already / uses API key, the answer first).
    let mut early = None;
    let waited = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let tick = tokio::time::sleep(Duration::from_millis(250));
            tokio::select! {
                line = super::line(&mut process) => {
                    let Some(line) = line else {
                        let why = match process.take() { Some(p) => p.ended().await, None => String::new() };
                        return Err(io::Error::other(format!("Antigravity stopped ({why})")));
                    };
                    match serde_json::from_str::<Value>(&line) {
                        Ok(message) if message["id"] == 2 && message["method"].is_null() => {
                            early = Some(message);
                            return Ok(());
                        }
                        Ok(_) => {}
                        Err(_) => {
                            if let Some(url) = line.trim().strip_prefix(LINK_LINE.trim_end()) {
                                link.get_or_insert_with(|| url.trim().to_owned());
                            }
                        }
                    }
                }
                _ = tick => {}
            }
            if link.is_none()
                && let Some(p) = process.as_ref()
            {
                link = p.errors.borrow().iter().find_map(|line| {
                    line.strip_prefix(LINK_MARK)
                        .map(|url| url.trim().to_owned())
                        .filter(|url| !url.is_empty())
                });
            }
            if link.is_some() {
                return Ok(());
            }
        }
    })
    .await
    .map_err(|_| {
        io::Error::other(
            "Antigravity could not reach Google: check this computer's network, then try again",
        )
    })?;
    waited?;
    let pending = match &link {
        Some(url) => Some(sign_in_link(url).ok_or_else(|| {
            io::Error::other("Antigravity gave a sign-in link that is not Google's")
        })?),
        None => None,
    };
    let reply = json!({"authUrl": link.as_deref().unwrap_or(""), "codeLogin": false});
    let models_home = home.clone();
    let done_guard = RunDir(run_guard.0.take());
    let done = Box::pin(async move {
        let _run_guard = done_guard;
        let authenticated = match early {
            Some(message) => match message.get("error") {
                Some(error) if !error.is_null() => Err((
                    error["code"].as_i64().unwrap_or_default(),
                    error["message"].as_str().unwrap_or("failed").to_owned(),
                )),
                _ => Ok(message["result"].clone()),
            },
            None => acp_answer(&mut process, 2, &mut None)
                .await
                .map_err(|e| e.to_string())?,
        };
        authenticated.map_err(|(code, said)| auth_error(code, said, method))?;
        // Checked as T3 Code checks it: a session opens, its models kept.
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":cwd,"mcpServers":[]}}))
                .await
                .map_err(|e| e.to_string())?;
        }
        let opened = acp_answer(&mut process, 3, &mut None)
            .await
            .map_err(|e| e.to_string())?
            .map_err(|_| {
                "Antigravity signed in, but could not open a session or list its models".to_owned()
            })?;
        let _ = save_models(
            &models_home,
            offered_models(&opened),
            false,
            process.as_ref(),
        );
        save_plan(&models_home, &opened, true, process.as_ref());
        save_auth_state(&models_home, method, "authenticated");
        drop(process);
        Ok(())
    });
    Ok((reply, pending, None, done))
}

/// Signs the provider out through Antigravity's native ACP `logout` RPC
/// and clears its cached model list.
pub async fn logout(settings: &Value) -> Result<(), String> {
    let home = home(settings).ok_or("No folder for Antigravity")?;
    let method = method(settings);
    let browser = prepare(&home, settings, method).map_err(|e| e.to_string())?;
    let run = home.join("runs").join(crate::state::id());
    std::fs::create_dir_all(&run).map_err(|e| e.to_string())?;
    private(&run, 0o700).map_err(|e| e.to_string())?;
    let _guard = RunDir(Some(run.clone()));
    let given = environment(&home, &run, &browser, method);
    let env: Vec<(&str, &str)> = given
        .iter()
        .map(|(n, v)| (n.as_str(), v.as_str()))
        .collect();
    let args: Vec<String> = [
        "acp",
        "--gemini-dir",
        &home.display().to_string(),
        "--app-data-dir",
        APP_DATA,
    ]
    .map(str::to_owned)
    .into();
    let clean = sanitized_settings(settings, method);
    let cwd = std::env::temp_dir().display().to_string();
    let mut process = Some(
        Process::spawn_without("antigravity", &clean, &cwd, &args, &env, REMOVED)
            .map_err(|e| e.to_string())?,
    );
    if let Some(p) = process.as_mut() {
        p.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,
            "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
            "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}}))
            .await
            .map_err(|e| e.to_string())?;
    }
    let started = tokio::time::timeout(
        Duration::from_secs(90),
        acp_answer(&mut process, 1, &mut None),
    )
    .await
    .map_err(|_| "Antigravity sign-out timed out".to_owned())?
    .map_err(|e| e.to_string())?
    .map_err(|(_, said)| said)?;
    let can_logout = !started["agentCapabilities"]["auth"]["logout"].is_null()
        && started["agentCapabilities"]["auth"]["logout"] != false;
    if !can_logout {
        return Err(
            "This Antigravity version does not support sign-out. Update it first.".to_owned(),
        );
    }
    if let Some(p) = process.as_mut() {
        p.send(&json!({"jsonrpc":"2.0","id":2,"method":"logout","params":{}}))
            .await
            .map_err(|e| e.to_string())?;
    }
    tokio::time::timeout(
        Duration::from_secs(30),
        acp_answer(&mut process, 2, &mut None),
    )
    .await
    .map_err(|_| "Antigravity sign-out timed out".to_owned())?
    .map_err(|e| e.to_string())?
    .map_err(|(_, said)| said)?;
    forget_account(&home);
    save_auth_state(&home, method, "unauthenticated");
    drop(process);
    Ok(())
}

/// What a request of ours was, for when its answer comes.
enum Sent {
    Prompt,
    Other,
}

/// A select option of the session (`configOptions`): its id, value and
/// choices.
#[derive(Clone, Default)]
struct Choice {
    id: String,
    current: String,
    values: Vec<(String, String)>,
}

impl Choice {
    /// The session's option of `category` (or with that id), flattening
    /// both direct options and grouped option lists.
    fn of(opened: &Value, category: &str) -> Option<Choice> {
        let option = opened["configOptions"].as_array()?.iter().find(|option| {
            let id = option["id"]
                .as_str()
                .or_else(|| option["configId"].as_str());
            option["category"] == category || id == Some(category)
        })?;
        let mut values = Vec::new();
        for entry in option["options"].as_array().into_iter().flatten() {
            if let Some(value) = entry["value"].as_str() {
                let name = entry["name"].as_str().unwrap_or(value).to_owned();
                values.push((value.to_owned(), name));
            } else if let Some(group) = entry["options"].as_array() {
                for choice in group {
                    if let Some(value) = choice["value"].as_str() {
                        let name = choice["name"].as_str().unwrap_or(value).to_owned();
                        values.push((value.to_owned(), name));
                    }
                }
            }
        }
        Some(Choice {
            id: option["id"]
                .as_str()
                .or_else(|| option["configId"].as_str())?
                .to_owned(),
            current: option["currentValue"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            values,
        })
    }
}

fn set_levels(model: &mut Value, level: &Choice) {
    model["thinkingOptions"] = level
        .values
        .iter()
        .map(|(id, label)| json!({"id":id,"label":label}))
        .collect();
    model["defaultThinkingOptionId"] = json!(
        level
            .values
            .iter()
            .find(|(id, _)| id == &level.current)
            .map(|(id, _)| id)
    );
}

fn offered_models_from_choices(
    choices: &[(String, String)],
    current: &str,
    level: Option<&Choice>,
) -> Vec<Value> {
    choices
        .iter()
        .map(|(id, label)| {
            let mut model =
                json!({"id":id,"label":label,"isDefault":id == current,"isSelectable":true});
            if id == current
                && let Some(level) = level
            {
                set_levels(&mut model, level);
            }
            model
        })
        .collect()
}

/// The models a session offers, as the service lists models: its model
/// option's choices (else `models.availableModels`), the one it is on the
/// default, with the thinking levels it offers.
fn offered_models(opened: &Value) -> Vec<Value> {
    let level = Choice::of(opened, "thought_level").unwrap_or_default();
    let (choices, current) = match Choice::of(opened, "model") {
        Some(choice) => (choice.values, choice.current),
        None => (
            opened["models"]["availableModels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|model| {
                    let id = model["modelId"].as_str()?.to_owned();
                    let name = model["name"].as_str().unwrap_or(&id).to_owned();
                    Some((id, name))
                })
                .collect(),
            opened["models"]["currentModelId"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        ),
    };
    offered_models_from_choices(&choices, &current, Some(&level))
}

fn record_probe_options(offered: &mut [Value], options: &Value) {
    let level = Choice::of(options, "thought_level");
    if options["sessionUpdate"] == "config_option_update" && level.is_none() {
        return;
    }
    if let Some(choice) = Choice::of(options, "model")
        && let Some(model) = offered
            .iter_mut()
            .find(|model| model["id"] == choice.current && model["isDefault"] != true)
    {
        set_levels(model, &level.unwrap_or_default());
    }
}

async fn probe_levels(
    process: &mut Option<Process>,
    session: &str,
    choice: &Choice,
    offered: &mut [Value],
    request: &mut u64,
) -> io::Result<()> {
    if offered.len() < 2 || !offered.iter().any(|model| model["isDefault"] == true) {
        return Ok(());
    }
    let select = |id: u64, model: &str| {
        json!({
            "jsonrpc":"2.0", "id":id, "method":"session/set_config_option",
            "params":{"sessionId":session,"configId":choice.id,"value":model}
        })
    };
    let record_update = |models: &mut [Value], params: &Value| {
        if params["sessionId"] == session
            && params["update"]["sessionUpdate"] == "config_option_update"
        {
            record_probe_options(models, &params["update"]);
        }
    };
    let mut incomplete = false;
    let survey = async {
        for (model, _) in &choice.values {
            if model == &choice.current {
                continue;
            }
            *request += 1;
            let cli = process
                .as_mut()
                .ok_or_else(|| io::Error::other("Antigravity stopped"))?;
            cli.send(&select(*request, model)).await?;
            let mut link = None;
            let answer = acp_answer_with_updates(process, *request, &mut link, |params| {
                record_update(offered, params);
            });
            match tokio::time::timeout(Duration::from_secs(3), answer).await {
                Ok(Ok(Ok(result))) => {
                    if let Some(selected) = Choice::of(&result, "model") {
                        if selected.current == *model {
                            record_probe_options(offered, &result);
                        } else {
                            incomplete = true;
                        }
                    }
                }
                Ok(Ok(Err((-32601, _)))) => return Ok(()),
                Ok(Err(error)) => return Err(error),
                _ => incomplete = true,
            }
        }
        Ok::<_, io::Error>(())
    };
    let result = tokio::time::timeout(Duration::from_secs(15), survey).await;
    if let Some(cli) = process.as_mut() {
        *request += 1;
        cli.send(&select(*request, &choice.current)).await?;
        let mut link = None;
        let restored = acp_answer_with_updates(process, *request, &mut link, |params| {
            record_update(offered, params);
        });
        let _ = tokio::time::timeout(Duration::from_secs(2), restored).await;
    }
    result??;
    if incomplete
        || offered
            .iter()
            .any(|model| model["thinkingOptions"].is_null())
    {
        return Err(io::Error::other(
            "Antigravity could not confirm all model options",
        ));
    }
    Ok(())
}

/// Caches `offered` in `<home>/antigravity-acp/aries-models.json` when it is
/// non-empty and differs from what is already stored, returning whether the
/// cached list changed.
///
/// When `keep_default` is true (e.g. a live `config_option_update` or a
/// resumed session), the previously cached default model and each model's
/// default thinking level are preserved if still offered, so switching model
/// or effort in one conversation does not rewrite defaults for new ones.
fn save_models(
    home: &Path,
    mut offered: Vec<Value>,
    keep_default: bool,
    process: Option<&Process>,
) -> io::Result<bool> {
    if offered.is_empty() || process.is_some_and(|process| !process.current()) {
        return Err(io::Error::other(
            "Antigravity did not return a current model list",
        ));
    }
    let dir = home.join(APP_DATA);
    let previous = std::fs::read(dir.join("aries-models.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
        .unwrap_or_default();
    let default = previous
        .iter()
        .find(|model| keep_default && model["isDefault"] == true)
        .filter(|known| offered.iter().any(|model| model["id"] == known["id"]));
    for model in &mut offered {
        if let Some(default) = default {
            model["isDefault"] = json!(model["id"] == default["id"]);
        }
        let known = previous.iter().find(|known| known["id"] == model["id"]);
        if model["thinkingOptions"].is_null() {
            model["thinkingOptions"] = known
                .map(|known| known["thinkingOptions"].clone())
                .unwrap_or_else(|| json!([]));
            model["defaultThinkingOptionId"] = known
                .map(|known| known["defaultThinkingOptionId"].clone())
                .unwrap_or_default();
        } else if keep_default
            && let Some(level) = known.and_then(|known| known["defaultThinkingOptionId"].as_str())
            && model["thinkingOptions"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["id"] == level))
        {
            model["defaultThinkingOptionId"] = json!(level);
        }
    }
    if previous == offered {
        return Ok(false);
    }
    crate::state::write(&dir, "aries-models.json", &serde_json::to_vec(&offered)?)?;
    Ok(true)
}

/// Aries's own UI commands offered alongside Antigravity's ACP slash commands
/// when `/` is typed (handled locally by `slash::native` in the app).
const COMMANDS: [(&str, &str); 7] = [
    ("model", "Choose the model and its reasoning"),
    (
        "permissions",
        "Choose what Antigravity may do without asking",
    ),
    ("mcp", "Manage MCP servers"),
    ("new", "Start a new conversation"),
    ("resume", "Open an earlier conversation"),
    ("status", "Show the model, the mode and the computer"),
    ("memory", "Edit the project's AGENTS.md"),
];

/// Normalizes an ACP `available_commands_update` payload into Aries's slash
/// command list, appending Aries's own UI shortcuts that are not already listed.
pub(super) fn acp_commands(update: &Value, family: &str) -> Option<Value> {
    let entries = update["availableCommands"].as_array()?;
    let mut list = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        let Some(name) = entry["name"]
            .as_str()
            .map(|s| s.trim().trim_start_matches('/'))
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let description = entry["description"].as_str().unwrap_or_default().trim();
        let mut item = json!({"name": name, "description": description});
        if let Some(hint) = entry
            .pointer("/input/hint")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            item["argumentHint"] = json!(hint);
        }
        list.push(item);
    }
    if family == "gemini" {
        return Some(Value::Array(list));
    }
    for (name, description) in COMMANDS {
        if seen.insert(name.to_ascii_lowercase()) {
            list.push(json!({"name": name, "description": description}));
        }
    }
    Some(Value::Array(list))
}

fn default_commands() -> Value {
    Value::Array(
        COMMANDS
            .iter()
            .map(|(name, description)| json!({"name": name, "description": description}))
            .collect(),
    )
}

async fn acp_command_answer(
    process: &mut Option<Process>,
    id: u64,
    found: &mut Option<Value>,
) -> io::Result<Result<Value, (i64, String)>> {
    loop {
        let Some(line) = super::line(process).await else {
            let why = match process.take() {
                Some(p) => p.ended().await,
                None => String::new(),
            };
            return Err(io::Error::other(format!("Antigravity stopped ({why})")));
        };
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            if line.contains("https://accounts.google.com/") {
                return Err(io::Error::other(NOT_SIGNED_IN));
            }
            continue;
        };
        if message["method"] == "session/update" {
            let update = &message["params"]["update"];
            if update["sessionUpdate"] == "available_commands_update"
                && let Some(list) = acp_commands(update, "antigravity")
            {
                *found = Some(list);
            }
            continue;
        }
        if message["id"].as_u64() == Some(id) && message["method"].is_null() {
            return Ok(match message.get("error") {
                Some(error) if !error.is_null() => Err((
                    error["code"].as_i64().unwrap_or_default(),
                    error["message"].as_str().unwrap_or("failed").to_owned(),
                )),
                _ => Ok(message["result"].clone()),
            });
        }
        if !message["method"].is_null() && !message["id"].is_null() {
            let refused = json!({"jsonrpc":"2.0","id":message["id"],"error":{"code":-32601,"message":"Not supported while listing commands"}});
            if let Some(p) = process.as_mut() {
                p.send(&refused).await?;
            }
        }
    }
}

/// The slash commands Antigravity offers in `cwd` (built-in workflows like
/// `/plan`, `/swarm`, `/compact`, global/workspace skills, plus Aries's own
/// UI shortcuts), asked of a short-lived ACP session when none has reported
/// them yet.
pub async fn commands(
    settings: &Value,
    cwd: &str,
    outdated: &crate::models::watch::Outdated,
) -> io::Result<Value> {
    if auth_status(settings)["authStatus"] == "unauthenticated" {
        return Err(io::Error::other(NOT_SIGNED_IN));
    }
    let home = home(settings).ok_or_else(|| io::Error::other("No folder for Antigravity"))?;
    let method = method(settings);
    let browser = prepare(&home, settings, method)?;
    let run = home.join("runs").join(crate::state::id());
    std::fs::create_dir_all(&run)?;
    private(&run, 0o700)?;
    let _guard = RunDir(Some(run.clone()));
    let given = environment(&home, &run, &browser, method);
    let env: Vec<(&str, &str)> = given
        .iter()
        .map(|(n, v)| (n.as_str(), v.as_str()))
        .collect();
    let args: Vec<String> = [
        "acp",
        "--gemini-dir",
        &home.display().to_string(),
        "--app-data-dir",
        APP_DATA,
    ]
    .map(str::to_owned)
    .into();
    let clean = sanitized_settings(settings, method);
    let mut process = Some(Process::spawn_without(
        "antigravity",
        &clean,
        cwd,
        &args,
        &env,
        REMOVED,
    )?);
    let asking = async {
        let mut found: Option<Value> = None;

        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,
                "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
                "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}}))
                .await?;
        }
        let started = acp_command_answer(&mut process, 1, &mut found)
            .await?
            .map_err(|(_, said)| io::Error::other(said))?;
        let version = started["agentInfo"]["version"].as_str().unwrap_or_default();
        if !supported(version) {
            return Err(io::Error::other(format!(
                "Antigravity CLI {version} is not one Aries runs"
            )));
        }
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":method}}))
                .await?;
        }
        acp_command_answer(&mut process, 2, &mut found)
            .await?
            .map_err(|(code, said)| {
                io::Error::other(if needs_sign_in(code, &said) {
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                })
            })?;
        if let Some(p) = process.as_mut() {
            p.send(&json!({"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":cwd,"mcpServers":[]}}))
                .await?;
        }
        let opened = acp_command_answer(&mut process, 3, &mut found)
            .await?
            .map_err(|(code, said)| {
                io::Error::other(if needs_sign_in(code, &said) {
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                })
            })?;
        // `available_commands_update` arrives right after `session/new` returns.
        if found.is_none() {
            let _ = tokio::time::timeout(Duration::from_secs(3), async {
                while let Some(line) = super::line(&mut process).await {
                    let Ok(message) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if message["method"] == "session/update" {
                        let update = &message["params"]["update"];
                        if update["sessionUpdate"] == "available_commands_update"
                            && let Some(list) = acp_commands(update, "antigravity")
                        {
                            found = Some(list);
                            break;
                        }
                    }
                }
            })
            .await;
        }
        if let Some(sid) = opened["sessionId"].as_str().filter(|s| !s.is_empty())
            && let Some(p) = process.as_mut()
        {
            let _ = p
                .send(&json!({"jsonrpc":"2.0","id":4,"method":"session/close","params":{"sessionId":sid}}))
                .await;
        }
        if !outdated.get() {
            let _ = save_models(&home, offered_models(&opened), false, process.as_ref());
            save_plan(&home, &opened, true, process.as_ref());
        }
        Ok(found.unwrap_or_else(default_commands))
    };
    let result = tokio::time::timeout(Duration::from_secs(30), asking)
        .await
        .map_err(|_| io::Error::other("Antigravity did not list commands in time"))?;
    drop(process);
    result
}

/// The models the provider's account offered when a session last opened
/// (kept in its folder): the service lists them for a new conversation.
pub(crate) fn models(settings: &Value) -> Vec<Value> {
    home(settings)
        .and_then(|home| std::fs::read(home.join(APP_DATA).join("aries-models.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
        .unwrap_or_default()
}

/// Where the plan the account is on is kept, by its models.
const PLAN_FILE: &str = "aries-plan.json";

/// The plan the account is on, as `agy acp` tells it when a session opens
/// (`_meta.antigravity.tier`): its name, its id, and where to raise it
/// when it can be raised (its models are the plan's: a free one offers few).
fn offered_plan(opened: &Value) -> Option<Value> {
    let tier = &opened["_meta"]["antigravity"]["tier"];
    let text = |key: &str| {
        tier[key]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
    };
    let mut plan = json!({"name": text("name")?});
    if let Some(id) = text("id") {
        plan["id"] = json!(id);
    }
    if let Some(link) = text("upgradeUri").filter(|link| link.starts_with("https://")) {
        plan["upgradeUri"] = json!(link);
    }
    Some(plan)
}

/// Keeps the plan an opened session told by the models in `home`, saying
/// whether what is kept changed. A new session that tells none clears it;
/// a resumed one that tells none leaves it (it may tell it only when new).
fn save_plan(home: &Path, opened: &Value, new: bool, process: Option<&Process>) -> bool {
    if process.is_some_and(|process| !process.current()) {
        return false;
    }
    let told = offered_plan(opened);
    if (told.is_none() && !new) || told == plan_in(home) {
        return false;
    }
    let dir = home.join(APP_DATA);
    match told {
        Some(plan) => serde_json::to_vec(&plan)
            .is_ok_and(|bytes| crate::state::write(&dir, PLAN_FILE, &bytes).is_ok()),
        None => std::fs::remove_file(dir.join(PLAN_FILE)).is_ok(),
    }
}

fn plan_in(home: &Path) -> Option<Value> {
    std::fs::read(home.join(APP_DATA).join(PLAN_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(|plan| plan["name"].is_string())
}

/// The plan the provider's account was on when a session last opened, if
/// Antigravity told it (kept in its folder, by its models).
pub(crate) fn plan(settings: &Value) -> Option<Value> {
    home(settings).and_then(|home| plan_in(&home))
}

/// Forgets what was kept of the account: its models and its plan.
fn forget_account(home: &Path) {
    let _ = std::fs::remove_file(home.join(APP_DATA).join("aries-models.json"));
    let _ = std::fs::remove_file(home.join(APP_DATA).join(PLAN_FILE));
}

static DISCOVERED_AGENTS_CACHE: std::sync::Mutex<
    Option<HashMap<Vec<PathBuf>, (Vec<crate::models::Revision>, Vec<String>)>>,
> = std::sync::Mutex::new(None);
const MAX_DISCOVERED_AGENTS_CACHE: usize = 64;

/// Discovers custom Antigravity agent profile names from project and profile/global
/// `agents/` folders (`.md`, `.json`, `.yaml`, `.yml`), cached by directory revisions
/// so repeated agent enrichments avoid re-scanning unchanged folders.
pub(crate) fn discover_agents(settings: &Value, cwd: Option<&str>) -> Vec<String> {
    let mut dirs = Vec::new();
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let root = Path::new(dir);
        dirs.push(root.join(".gemini").join("agents"));
        dirs.push(root.join(".antigravity").join("agents"));
    }
    if let Some(profile) = home(settings) {
        dirs.push(profile.join("config").join("agents"));
        dirs.push(profile.join("agents"));
    }
    if let Some(user_home) = std::env::var_os("HOME") {
        let user_gemini = PathBuf::from(user_home).join(".gemini");
        dirs.push(user_gemini.join("config").join("agents"));
        dirs.push(user_gemini.join("agents"));
    }
    let revs: Vec<crate::models::Revision> = dirs
        .iter()
        .map(|d| crate::models::Revision::read(d.clone()))
        .collect();
    {
        let guard = DISCOVERED_AGENTS_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((cached_revs, cached_names)) = guard.as_ref().and_then(|m| m.get(&dirs))
            && *cached_revs == revs
        {
            return cached_names.clone();
        }
    }
    let mut names = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dir in &dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            if !matches!(ext.as_deref(), Some("md" | "json" | "yaml" | "yml")) {
                continue;
            }
            let Some(stem) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && !s.starts_with('.')
                        && !s.eq_ignore_ascii_case("readme")
                        && !s.eq_ignore_ascii_case("default")
                })
            else {
                continue;
            };
            if seen.insert(stem.to_ascii_lowercase()) {
                names.push(stem.to_owned());
            }
        }
    }
    names.sort_by_key(|a| a.to_ascii_lowercase());
    {
        let mut guard = DISCOVERED_AGENTS_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= MAX_DISCOVERED_AGENTS_CACHE && !map.contains_key(&dirs) {
            map.clear();
        }
        map.insert(dirs, (revs, names.clone()));
    }
    names
}

/// Provider-specific switches and choices offered for Antigravity in the model picker:
/// `sandbox` (`--sandbox`) and, when custom agent profiles exist, `agent` (`--agent`).
pub(crate) fn features_with_agents(mut agents: Vec<String>, values: &Value) -> Vec<Value> {
    let mut out = vec![json!({
        "id": "sandbox",
        "label": "Sandbox",
        "description": "Run terminal commands inside Antigravity's sandbox (--sandbox)",
        "type": "toggle",
        "value": values["sandbox"] == true,
        "options": [],
    })];
    let current_agent = values["agent"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default");
    if let Some(current) = current_agent
        && !agents.iter().any(|a| a == current)
    {
        agents.push(current.to_owned());
        agents.sort_by_key(|a| a.to_ascii_lowercase());
    }
    if !agents.is_empty() {
        let mut options = vec![json!({"id": "default", "label": "Default", "description": ""})];
        for name in agents {
            options.push(json!({"id": name, "label": name, "description": ""}));
        }
        out.push(json!({
            "id": "agent",
            "label": "Agent",
            "description": "Start Antigravity with a custom agent profile (--agent)",
            "type": "select",
            "value": current_agent.unwrap_or("default"),
            "options": options,
        }));
    }
    out
}

pub(crate) fn features(settings: &Value, cwd: Option<&str>, values: &Value) -> Vec<Value> {
    features_with_agents(discover_agents(settings, cwd), values)
}

/// The mode Antigravity is put in for this host's `mode`: plan and auto
/// are its own (when its session has them); for the rest it asks, and
/// this host answers ([`answered`]).
fn agent_mode(mode: &str, offered: &[String]) -> String {
    let has = |id: &str| offered.iter().any(|offered| offered == id);
    match mode {
        "plan" if has("plan") => "plan".to_owned(),
        "plan" if has("architect") => "architect".to_owned(),
        "auto" if has("auto") => "auto".to_owned(),
        _ => "default".to_owned(),
    }
}

/// Maps a server-initiated ACP mode change (`current_mode_update` or
/// `config_option_update`) back to Aries's host mode, preserving host-enforced
/// modes (`acceptEdits` / `bypassPermissions`) when Antigravity reports the
/// `"default"` mode Aries already expects for them.
fn host_mode_for_agent_update(
    current_host_mode: &str,
    new_agent_mode: &str,
    offered: &[String],
) -> Option<String> {
    if agent_mode(current_host_mode, offered) == new_agent_mode {
        return None;
    }
    let mapped = match new_agent_mode {
        "plan" | "architect" => "plan",
        "auto" => "auto",
        "default" => "default",
        "acceptEdits" => "acceptEdits",
        "bypassPermissions" => "bypassPermissions",
        _ => return None,
    };
    (mapped != current_host_mode).then(|| mapped.to_owned())
}

/// Attaches `_meta.antigravity.systemPrompt.append` and `additionalDirectories`
/// to `session/new` or `session/resume` params when supported and configured.
fn session_open_params(
    mut params: Value,
    append_prompt: Option<&str>,
    additional_directories: &[String],
) -> Value {
    if let Some(text) = append_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        params["_meta"]["antigravity"]["systemPrompt"]["append"] = json!(text);
    }
    let dirs: Vec<&str> = additional_directories
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if !dirs.is_empty() {
        params["additionalDirectories"] = json!(dirs);
    }
    params
}

fn fallback_prompt_prefix(
    supports_append_prompt: bool,
    append_system_prompt: Option<&str>,
    fallback_context: Option<&str>,
) -> Option<String> {
    if supports_append_prompt {
        None
    } else {
        super::join_instructions(append_system_prompt, fallback_context)
    }
}

fn resume_fallback_prompt_prefix(
    supports_append_prompt: bool,
    append_system_prompt: Option<&str>,
    earlier: Option<&str>,
) -> Option<String> {
    if supports_append_prompt {
        earlier.map(str::to_owned)
    } else {
        super::join_instructions(append_system_prompt, earlier)
    }
}

/// Whether a permission Antigravity asks in `AccessPolicy::Standard` is
/// answered here without asking the person (delegates to the unified
/// [`super::policy`] engine).
#[cfg(test)]
pub(super) fn answered(
    mode: &str,
    call: &Value,
    cwd: &str,
    additional_directories: &[String],
) -> bool {
    let start = Start {
        family: "antigravity",
        cwd: cwd.to_owned(),
        settings: Value::Null,
        session: None,
        model: None,
        thinking: None,
        mode: mode.to_owned(),
        cost: 0.0,
        env: Vec::new(),
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories: additional_directories.to_vec(),
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy: super::AccessPolicy::Standard,
        orchestration: super::OrchestrationContext::default(),
    };
    let shown = row("", call);
    matches!(
        super::policy::evaluate_acp(&start, call, &shown, false),
        super::policy::Decision::Allow
    )
}

fn todo_item(text: &Value, status: Option<&str>) -> Value {
    let completed = matches!(status, Some("done" | "completed"));
    let status = match status {
        Some("done" | "completed") => "completed",
        Some("in_progress" | "inProgress") => "in_progress",
        Some(other) => other,
        None => "pending",
    };
    json!({"text": text, "completed": completed, "status": status})
}

/// A single property of an ACP form elicitation, remembered so the user's
/// answer maps back to the schema's type and option `const` values.
struct ElicitationField {
    key: String,
    answer_key: String,
    kind: String,
    choices: Vec<(String, String)>,
}

/// One pending question asked of the person, by how its answer goes back.
enum Ask {
    /// ACP `session/request_permission` (`options`: offered ACP options).
    Permission { request: Value, options: Value },
    /// ACP `elicitation/create` in form mode.
    Elicitation {
        request: Value,
        fields: Vec<ElicitationField>,
    },
    /// ACP `elicitation/create` in URL mode (out-of-band browser auth/consent).
    UrlElicitation { request: Value },
    /// Fallback `ask_question` tool call that paused a turn without
    /// `elicitation/create`: answered by sending the next `session/prompt`.
    PromptQuestion {
        /// `(id, answer_key, question_text)` for each question, in order.
        questions: Vec<(String, String, String)>,
    },
}

/// Compares strings with embedded numbers in numeric order (`q2` before `q10`).
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut ab, mut bb) = (a.as_bytes(), b.as_bytes());
    while !ab.is_empty() && !bb.is_empty() {
        if ab[0].is_ascii_digit() && bb[0].is_ascii_digit() {
            let an = ab.iter().take_while(|c| c.is_ascii_digit()).count();
            let bn = bb.iter().take_while(|c| c.is_ascii_digit()).count();
            let a_str = std::str::from_utf8(&ab[..an]).unwrap_or_default();
            let b_str = std::str::from_utf8(&bb[..bn]).unwrap_or_default();
            let a_trim = a_str.trim_start_matches('0');
            let b_trim = b_str.trim_start_matches('0');
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim))
                .then_with(|| an.cmp(&bn));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            ab = &ab[an..];
            bb = &bb[bn..];
        } else {
            let ord = ab[0].cmp(&bb[0]);
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            ab = &ab[1..];
            bb = &bb[1..];
        }
    }
    ab.len().cmp(&bb.len())
}

fn is_ask_question(call: &Value) -> bool {
    let title = call["title"].as_str().unwrap_or_default();
    let named = title == "ask_question" || title.ends_with("ask_question");
    named
        && call["rawInput"]["questions"]
            .as_array()
            .is_some_and(|list| !list.is_empty())
}

/// Normalizes Antigravity's `ask_question` `rawInput.questions` for the client's
/// question form, returning `(questions_json, [(id, answer_key, question)])`.
fn ask_question_items(call: &Value) -> (Value, Vec<(String, String, String)>) {
    let mut out = Vec::new();
    let mut meta = Vec::new();
    for (i, q) in call["rawInput"]["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let text = q["question"].as_str().unwrap_or_default().trim().to_owned();
        if text.is_empty() {
            continue;
        }
        let id = q["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("q{}", i + 1));
        let header = q["header"].as_str().unwrap_or_default().trim().to_owned();
        let answer_key = if header.is_empty() {
            text.clone()
        } else {
            header.clone()
        };
        let options: Vec<Value> = q["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|opt| {
                if let Some(label) = opt.as_str() {
                    let label = label.trim();
                    (!label.is_empty()).then(|| json!({"label":label,"description":""}))
                } else {
                    let label = opt["label"].as_str().or_else(|| opt["title"].as_str())?;
                    Some(json!({"label":label,"description":opt["description"].as_str().unwrap_or_default()}))
                }
            })
            .collect();
        let multi = q["is_multi_select"]
            .as_bool()
            .or_else(|| q["multiSelect"].as_bool())
            .unwrap_or(false);
        out.push(json!({
            "id": id,
            "header": header,
            "question": text,
            "options": options,
            "multiSelect": multi,
            "required": true,
            "allowOther": true,
        }));
        meta.push((id, answer_key, text));
    }
    (Value::Array(out), meta)
}

/// Parses an ACP `elicitation/create` (`mode: "form"`) request's `requestedSchema`
/// into the client's question form, returning `(title, questions_json, fields)`.
fn elicitation_form(params: &Value) -> (String, Value, Vec<ElicitationField>) {
    let message = params["message"].as_str().unwrap_or_default().trim();
    let schema = &params["requestedSchema"];
    let required: Vec<String> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let Some(props) = schema["properties"].as_object() else {
        let title = if message.is_empty() {
            "Question"
        } else {
            message
        }
        .to_owned();
        return (title, json!([]), Vec::new());
    };
    let mut keys: Vec<String> = required
        .iter()
        .filter(|k| props.contains_key(*k))
        .cloned()
        .collect();
    let mut rest: Vec<String> = props
        .keys()
        .filter(|k| !keys.contains(k))
        .cloned()
        .collect();
    rest.sort_by(|a, b| natural_cmp(a, b));
    keys.extend(rest);

    let single_field = keys.len() == 1;
    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for key in keys {
        let Some(prop) = props.get(&key) else {
            continue;
        };
        let kind = prop["type"].as_str().unwrap_or("string").to_owned();
        let prop_title = prop["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prop_desc = prop["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (header, question) = match (prop_title, prop_desc) {
            (Some(t), Some(d)) if t != d => (t.to_owned(), d.to_owned()),
            (Some(t), _) => (String::new(), t.to_owned()),
            (None, Some(d)) => (String::new(), d.to_owned()),
            (None, None) => (
                String::new(),
                if single_field && !message.is_empty() {
                    message.to_owned()
                } else {
                    key.clone()
                },
            ),
        };
        let answer_key = if header.is_empty() {
            question.clone()
        } else {
            header.clone()
        };
        let mut choices: Vec<(String, String)> = Vec::new();
        let mut options: Vec<Value> = Vec::new();
        let mut multi = false;
        let mut strict_choices = false;

        let push_titled =
            |list: &[Value], choices: &mut Vec<(String, String)>, options: &mut Vec<Value>| {
                for item in list {
                    let Some(val) = item["const"].as_str() else {
                        continue;
                    };
                    let label = item["title"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(val);
                    let desc = item["description"].as_str().unwrap_or_default();
                    choices.push((label.to_owned(), val.to_owned()));
                    options.push(json!({"label": label, "description": desc}));
                }
            };
        let push_enum = |list: &[Value],
                         names: Option<&Vec<Value>>,
                         choices: &mut Vec<(String, String)>,
                         options: &mut Vec<Value>| {
            for (i, item) in list.iter().enumerate() {
                let Some(val) = item.as_str() else {
                    continue;
                };
                let label = names
                    .and_then(|n| n.get(i))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(val);
                choices.push((label.to_owned(), val.to_owned()));
                options.push(json!({"label": label, "description": ""}));
            }
        };

        if kind == "array" {
            multi = true;
            if let Some(any_of) = prop["items"]["anyOf"].as_array() {
                push_titled(any_of, &mut choices, &mut options);
                strict_choices = !options.is_empty();
            } else if let Some(list) = prop["items"]["enum"].as_array() {
                push_enum(list, None, &mut choices, &mut options);
                strict_choices = !options.is_empty();
            }
        } else if kind == "boolean" {
            choices.push(("Yes".to_owned(), "true".to_owned()));
            choices.push(("No".to_owned(), "false".to_owned()));
            options.push(json!({"label": "Yes", "description": ""}));
            options.push(json!({"label": "No", "description": ""}));
            strict_choices = true;
        } else if let Some(one_of) = prop["oneOf"].as_array() {
            push_titled(one_of, &mut choices, &mut options);
            strict_choices = !options.is_empty();
        } else if let Some(list) = prop["enum"].as_array() {
            push_enum(
                list,
                prop["enumNames"].as_array(),
                &mut choices,
                &mut options,
            );
            strict_choices = !options.is_empty();
        }

        let label_for = |raw: &str| -> String {
            choices
                .iter()
                .find(|(_, val)| val == raw)
                .map(|(label, _)| label.clone())
                .unwrap_or_else(|| raw.to_owned())
        };
        let default = match &prop["default"] {
            Value::String(s) => json!(label_for(s)),
            Value::Bool(b) => json!(if *b { "Yes" } else { "No" }),
            Value::Number(n) => json!(n.to_string()),
            Value::Array(arr) => Value::Array(
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| json!(label_for(s)))
                    .collect(),
            ),
            _ => Value::Null,
        };
        let is_required = required.contains(&key);
        let mut q = json!({
            "id": key,
            "header": header,
            "question": question,
            "options": options,
            "multiSelect": multi,
            "required": is_required,
            "allowOther": !strict_choices,
        });
        if !default.is_null() {
            q["default"] = default;
        }
        questions.push(q);
        fields.push(ElicitationField {
            key,
            answer_key,
            kind,
            choices,
        });
    }

    let schema_title = schema["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = if !message.is_empty() {
        message.to_owned()
    } else if let Some(t) = schema_title {
        t.to_owned()
    } else {
        "Question".to_owned()
    };
    (title, Value::Array(questions), fields)
}

/// Converts the client's question-form response back into ACP `elicitation/create`
/// `content` matching `fields`'s schema types.
fn elicitation_content(fields: &[ElicitationField], response: &Value) -> Value {
    let values = response["updatedInput"]["values"].as_object();
    let answers = response["updatedInput"]["answers"].as_object();
    let mut content = serde_json::Map::new();
    for field in fields {
        let raw = values
            .and_then(|v| v.get(&field.key).or_else(|| v.get(&field.answer_key)))
            .or_else(|| {
                answers.and_then(|a| a.get(&field.answer_key).or_else(|| a.get(&field.key)))
            });
        let Some(raw) = raw else {
            continue;
        };
        let map_choice = |s: &str| -> String {
            field
                .choices
                .iter()
                .find(|(label, val)| label == s || val == s)
                .map(|(_, val)| val.clone())
                .unwrap_or_else(|| s.to_owned())
        };
        match field.kind.as_str() {
            "array" => {
                let picked: Vec<Value> = match raw {
                    Value::Array(list) => list
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| json!(map_choice(s)))
                        .collect(),
                    Value::String(s) => {
                        let s = s.trim();
                        if s.is_empty() {
                            Vec::new()
                        } else if field.choices.iter().any(|(l, v)| l == s || v == s) {
                            vec![json!(map_choice(s))]
                        } else {
                            s.split(", ")
                                .map(str::trim)
                                .filter(|part| !part.is_empty())
                                .map(|part| json!(map_choice(part)))
                                .collect()
                        }
                    }
                    _ => Vec::new(),
                };
                if !picked.is_empty() {
                    content.insert(field.key.clone(), Value::Array(picked));
                }
            }
            "boolean" => {
                let val = match raw {
                    Value::Bool(b) => Some(*b),
                    Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                        "true" | "yes" | "是" | "1" => Some(true),
                        "false" | "no" | "否" | "0" => Some(false),
                        _ => None,
                    },
                    _ => None,
                };
                if let Some(b) = val {
                    content.insert(field.key.clone(), json!(b));
                }
            }
            "integer" => {
                let val = match raw {
                    Value::Number(n) => n.as_i64(),
                    Value::String(s) => s.trim().parse::<i64>().ok(),
                    _ => None,
                };
                if let Some(n) = val {
                    content.insert(field.key.clone(), json!(n));
                }
            }
            "number" => {
                let val = match raw {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
                    _ => None,
                };
                if let Some(n) = val {
                    content.insert(field.key.clone(), json!(n));
                }
            }
            _ => {
                let text = match raw {
                    Value::String(s) => s.trim().to_owned(),
                    Value::Array(list) => list
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", "),
                    _ => String::new(),
                };
                if !text.is_empty() {
                    content.insert(field.key.clone(), json!(map_choice(&text)));
                }
            }
        }
    }
    Value::Object(content)
}

/// Formats answers to a fallback `ask_question` tool call as a clean text prompt.
fn format_question_reply(questions: &[(String, String, String)], response: &Value) -> String {
    let values = response["updatedInput"]["values"].as_object();
    let answers = response["updatedInput"]["answers"].as_object();
    let answer_of = |(id, answer_key, text): &(String, String, String)| -> String {
        let raw = values
            .and_then(|v| {
                v.get(id)
                    .or_else(|| v.get(answer_key))
                    .or_else(|| v.get(text))
            })
            .or_else(|| {
                answers.and_then(|a| {
                    a.get(answer_key)
                        .or_else(|| a.get(text))
                        .or_else(|| a.get(id))
                })
            });
        match raw {
            Some(Value::Array(list)) => list
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", "),
            Some(Value::String(s)) => s.trim().to_owned(),
            _ => String::new(),
        }
    };
    if questions.len() == 1 {
        return answer_of(&questions[0]);
    }
    questions
        .iter()
        .enumerate()
        .map(|(i, q)| format!("{}. {}: {}", i + 1, q.2, answer_of(q)))
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_terminal_call_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("completed" | "failed" | "cancelled" | "canceled")
    )
}

fn is_schedule_call(call: &Value) -> bool {
    let title = call["title"].as_str().unwrap_or_default().trim();
    matches!(title, "Run schedule" | "Running schedule" | "schedule")
        || title.ends_with(":schedule")
}

fn is_daemon_execute(call: &Value) -> bool {
    call["kind"] == "execute"
        && (call["rawInput"]["IsDaemon"] == true
            || call["rawInput"]["is_daemon"] == true
            || call["rawInput"]["isDaemon"] == true)
}

fn is_background_candidate(call: &Value) -> bool {
    call["kind"] == "execute" || is_schedule_call(call)
}

fn call_mentions_background_task(call: &Value) -> bool {
    call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["content"]["text"].as_str())
        .any(|text| text.contains("Tool is running as a background task"))
}

fn background_entry(id: &str, call: &Value) -> Value {
    let input = &call["rawInput"];
    let title = call["title"].as_str().unwrap_or_default().trim();
    if is_schedule_call(call) {
        let prompt = input["Prompt"]
            .as_str()
            .or_else(|| input["prompt"].as_str())
            .map(|s| s.lines().next().unwrap_or_default().trim())
            .filter(|s| !s.is_empty());
        let description = prompt.unwrap_or(if title.is_empty() { "Schedule" } else { title });
        return json!({
            "id": id,
            "kind": "schedule",
            "description": description,
            "canStop": false,
        });
    }
    let command = input["command"]
        .as_str()
        .or_else(|| input["CommandLine"].as_str())
        .or_else(|| input["command_line"].as_str())
        .or_else(|| input["commandLine"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| (!title.is_empty()).then_some(title));
    let summary = input["toolSummary"]
        .as_str()
        .or_else(|| input["description"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let description = summary.or(command).unwrap_or("Command");
    let mut item = json!({
        "id": id,
        "kind": "local_bash",
        "description": description,
        "canStop": false,
    });
    if let Some(cmd) = command {
        item["command"] = json!(cmd);
    }
    item
}

fn is_mcp_tool_call(call: &Value) -> bool {
    call["_meta"]["is_mcp_tool_call"] == true
}

fn swarm_meta_tool(call: &Value) -> Option<&str> {
    call["_meta"]["antigravity"]["swarm"]["tool"].as_str()
}

fn tool_named(call: &Value, expected: &str) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let title = call["title"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('?');
    if title == expected {
        return true;
    }
    for prefix in ["default_api:", "Run ", "Running "] {
        if let Some(rest) = title.strip_prefix(prefix)
            && (rest == expected || rest.strip_prefix("default_api:") == Some(expected))
        {
            return true;
        }
    }
    title.ends_with(&format!(":{expected}"))
}

fn forwarded_child_tool_session_id<'a>(
    tool_call_id: &'a str,
    root_session_id: Option<&str>,
) -> Option<&'a str> {
    let (prefix, rest) = tool_call_id.split_once(':')?;
    if rest.is_empty() || !is_uuid(prefix) || root_session_id == Some(prefix) {
        return None;
    }
    Some(prefix)
}

fn is_invoke_subagent_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let input = &call["rawInput"];
    tool_named(call, "invoke_subagent")
        || tool_named(call, "start_subagent")
        || (input["TypeName"].is_string()
            && input["Role"].is_string()
            && input["Prompt"].is_string())
        || (input["type_name"].is_string()
            && input["role"].is_string()
            && input["prompt"].is_string())
}

fn is_manage_subagents_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let input = &call["rawInput"];
    let title_lc = call["title"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    tool_named(call, "manage_subagents")
        || (input["Action"]
            .as_str()
            .is_some_and(|a| matches!(a, "list" | "kill" | "kill_all"))
            && (input.get("ConversationIds").is_some() || title_lc.contains("subagent")))
}

fn is_send_message_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    let input = &call["rawInput"];
    tool_named(call, "send_message")
        || (input["Recipient"].is_string() && input["Message"].is_string())
}

fn is_swarm_call(call: &Value) -> bool {
    if is_mcp_tool_call(call) {
        return false;
    }
    if swarm_meta_tool(call) == Some("swarm") {
        return true;
    }
    let input = &call["rawInput"];
    let title_lc = call["title"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    tool_named(call, "swarm")
        || (input["action"].as_str().is_some_and(|a| {
            matches!(
                a,
                "status" | "models" | "add" | "model" | "kill" | "title" | "channel" | "join"
            )
        }) && (title_lc.contains("swarm")
            || input.get("brief").is_some()
            || input.get("tasks").is_some()
            || input.get("workspace").is_some()
            || input.get("fork").is_some()))
}

fn is_post_message_call(call: &Value) -> bool {
    !is_mcp_tool_call(call)
        && (swarm_meta_tool(call) == Some("post_message") || tool_named(call, "post_message"))
}

fn is_read_board_call(call: &Value) -> bool {
    !is_mcp_tool_call(call)
        && (swarm_meta_tool(call) == Some("read_board") || tool_named(call, "read_board"))
}

fn is_swarm_wait_call(call: &Value) -> bool {
    !is_mcp_tool_call(call)
        && (swarm_meta_tool(call) == Some("swarm_wait") || tool_named(call, "swarm_wait"))
}

fn is_run_workflow_call(call: &Value) -> bool {
    let input = &call["rawInput"];
    tool_named(call, "run_workflow")
        || ((input["Script"].is_string() || input["ScriptPath"].is_string())
            && input["Description"].is_string())
}

fn handle_run_workflow(id: &str, call: &Value) -> Value {
    let input = &call["rawInput"];
    let status = call_status(call);
    let output = call_output_text(call);
    let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
    let description = input["Description"]
        .as_str()
        .or_else(|| input["description"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            call["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.ends_with("run_workflow"))
        })
        .unwrap_or("Workflow");
    let script_path = input["ScriptPath"]
        .as_str()
        .or_else(|| input["scriptPath"].as_str())
        .or_else(|| input["script_path"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cwd = input["Cwd"]
        .as_str()
        .or_else(|| input["cwd"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut detail = json!({
        "type": "workflow",
        "description": description,
    });
    if let Some(path) = script_path {
        detail["scriptPath"] = json!(path);
    }
    if let Some(dir) = cwd {
        detail["cwd"] = json!(dir);
    }
    if !output.is_empty() {
        detail["output"] = json!(output);
    }
    super::tool(id, "Workflow", status, detail, err)
}

fn call_output_text(call: &Value) -> String {
    let mut parts: Vec<String> = call["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| block["content"]["text"].as_str().map(str::to_owned))
        .collect();
    if parts.is_empty() {
        match &call["rawOutput"] {
            Value::String(s) if !s.is_empty() => parts.push(s.clone()),
            other if !other.is_null() => parts.push(other.to_string()),
            _ => {}
        }
    }
    parts.join("\n")
}

fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &c) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return false;
            }
        } else if !c.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn extract_uuids(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    if bytes.len() < 36 {
        return out;
    }
    let mut i = 0;
    while i + 36 <= bytes.len() {
        let prev_ok = i == 0 || !bytes[i - 1].is_ascii_hexdigit();
        let next_ok = i + 36 == bytes.len() || !bytes[i + 36].is_ascii_hexdigit();
        if prev_ok
            && next_ok
            && let Ok(cand) = std::str::from_utf8(&bytes[i..i + 36])
            && is_uuid(cand)
        {
            let owned = cand.to_owned();
            if !out.contains(&owned) {
                out.push(owned);
            }
            i += 36;
            continue;
        }
        i += 1;
    }
    out
}

fn extract_conversation_id(call: &Value) -> Option<String> {
    for key in [
        "conversationId",
        "conversation_id",
        "sessionId",
        "session_id",
    ] {
        if let Some(id) = call["rawOutput"][key].as_str().filter(|s| is_uuid(s)) {
            return Some(id.to_owned());
        }
    }
    let text = call_output_text(call);
    if let Some(after) = text.split_once("\"conversationId\"").map(|(_, r)| r)
        && let Some(id) = extract_uuids(after).into_iter().next()
    {
        return Some(id);
    }
    extract_uuids(&text).into_iter().next()
}

fn extract_worker_conversation_ids(call: &Value, names: &[String]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if names.is_empty() {
        return map;
    }
    if names.len() == 1 {
        if let Some(cid) = extract_conversation_id(call) {
            map.insert(names[0].clone(), cid);
        }
        return map;
    }
    let text = call_output_text(call);
    for line in text.lines() {
        let uuids = extract_uuids(line);
        if uuids.is_empty() {
            continue;
        }
        for name in names {
            if !map.contains_key(name)
                && (line.contains(&format!("@{name}"))
                    || line.contains(&format!("\"{name}\""))
                    || line.split_whitespace().any(|w| {
                        w.trim_matches(|c: char| {
                            matches!(c, '@' | ':' | ',' | '(' | ')' | '[' | ']' | '`' | '"')
                        }) == name
                    }))
            {
                map.insert(name.clone(), uuids[0].clone());
                break;
            }
        }
    }
    if map.is_empty() {
        let uuids = extract_uuids(&text);
        if uuids.len() == names.len() {
            for (name, cid) in names.iter().zip(uuids) {
                map.insert(name.clone(), cid);
            }
        }
    }
    map
}

fn swarm_added_workers(input: &Value) -> Vec<(String, Option<String>)> {
    let Some(base) = input["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    if let Some(tasks) = input["tasks"].as_array().filter(|list| !list.is_empty()) {
        return tasks
            .iter()
            .enumerate()
            .map(|(i, task)| {
                let label = task
                    .as_str()
                    .map(|s| s.lines().next().unwrap_or_default().trim().to_owned())
                    .filter(|s| !s.is_empty());
                (format!("{base}-{}", i + 1), label)
            })
            .collect();
    }
    if let Some(n) = input["n"].as_u64().filter(|&n| n > 1) {
        return (1..=n).map(|i| (format!("{base}-{i}"), None)).collect();
    }
    vec![(base.to_owned(), None)]
}

fn first_line_trimmed(s: &str, max_chars: usize) -> String {
    let line = s
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or_default()
        .trim();
    if line.chars().count() <= max_chars {
        line.to_owned()
    } else {
        let mut out: String = line.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn call_status(call: &Value) -> &'static str {
    match call["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled" | "canceled") => "canceled",
        _ => "running",
    }
}

#[derive(Clone, Debug)]
enum CachedChildLaunch {
    Found(String, String),
    Missing(Option<std::time::SystemTime>),
}

/// A subagent or swarm worker spawned by this Antigravity session.
#[derive(Clone, Debug)]
struct TrackedSubagent {
    id: String,
    title: String,
    subtitle: String,
    status: String,
    conversation_id: Option<String>,
    model: Option<String>,
    swarm_name: Option<String>,
    swarm_title: Option<String>,
    last_log_len: u64,
    last_seen_file_len: u64,
    log_lines: usize,
    woke_at_lines: usize,
    cursor: crate::history::AntigravityTranscriptCursor,
}

struct Antigravity {
    start: Start,
    outdated: crate::models::watch::Outdated,
    emit: Emit,
    process: Option<Process>,
    /// The folder each run of the CLI unpacks into, removed on close or abort/drop.
    run: Option<RunDir>,
    session: Option<String>,
    /// Whether `open()` has finished: unsolicited updates before that are
    /// startup/resume traffic, not detached background wakeups.
    ready: bool,
    choices_pending: bool,
    busy: bool,
    /// Current turn started from a post-settle wakeup with no open `session/prompt`.
    detached: bool,
    /// When a detached wake turn settles once quiet.
    detached_idle: Option<Instant>,
    stopping: bool,
    /// When a stop that the CLI has not answered gives up on it.
    stop_by: Option<Instant>,
    restart: bool,
    outcome: Outcome,
    next: u64,
    sent: HashMap<u64, Sent>,
    /// Prompts sent and not answered yet: one sent while a turn is
    /// underway goes into it (Antigravity ends the one before with
    /// `end_turn` and goes on), and the turn ends with the last.
    prompts: usize,
    /// Pending permissions, elicitations, or fallback `ask_question` prompts,
    /// by the id the client knows them by.
    asks: HashMap<String, Ask>,
    calls: HashMap<String, Value>,
    /// Forwarded child tool calls (`<child_cid>:<call_id>`) kept only while open
    /// so `session/request_permission` can look up full details without showing
    /// them on the parent timeline.
    child_calls: HashMap<String, Value>,
    /// Active (non-terminal) tool call ids in start order.
    call_order: Vec<String>,
    /// Active background command / schedule call ids surfaced via `Event::Background`.
    background: Vec<String>,
    /// Last `Event::Background` list emitted, to avoid duplicate updates.
    background_sent: Value,
    /// Subagents (`invoke_subagent`) and swarm workers (`swarm add`) tracked by
    /// Aries subagent id (matching `toolCallId` for single spawns).
    subagents: HashMap<String, TrackedSubagent>,
    /// Subagent ids in start order.
    subagent_order: Vec<String>,
    /// Swarm roster name (e.g. `verifier`) -> Aries subagent id.
    swarm_roster: HashMap<String, String>,
    /// Title set via `swarm title` for the current session's swarm board.
    swarm_title: Option<String>,
    /// True once a native Swarm has been seen in this session.
    swarm_active: bool,
    /// Antigravity `conversationId` -> Aries subagent id.
    conv_to_subagent: HashMap<String, String>,
    /// Cached `child_conversation_id` -> launching `(tool_call_id, tool_name)` or
    /// the child inbox `mtime` observed on a negative lookup so unchanged inboxes
    /// are not re-scanned every 2-second poll.
    child_launch_cache: HashMap<String, CachedChildLaunch>,
    /// The `toolCallId` of an active `ask_question` call in this turn, kept
    /// so we can surface its interactive card if the turn pauses without
    /// sending `elicitation/create`.
    pending_question_call: Option<String>,
    /// The last checklist sent in this turn, so `tool_call` and
    /// `tool_call_update` for the same `update_steps` call emit it once.
    last_todo: Option<Value>,
    /// Short leading `⚠ ...` assistant text held until the message completes so
    /// synthetic transient network errors emitted as text (rather than JSON-RPC
    /// errors) are normalized into `Outcome::Failed(TransientNetwork)` instead of
    /// polluting the timeline as a normal reply.
    pending_warning: Option<String>,
    message: Option<String>,
    spoke: bool,
    fresh: bool,
    /// The session's modes, and its options for the model, the thinking
    /// level and the mode.
    modes: Vec<String>,
    model: Option<Choice>,
    thinking: Option<Choice>,
    mode: Option<Choice>,
    agent_mode: String,
    /// Portable parent context prepended once on the first prompt when native
    /// `session/fork` and `_meta.antigravity.systemPrompt.append` are both unavailable.
    pending_context_prefix: Option<String>,
    compaction: super::compaction::AcpCommands,
}

pub async fn run(
    start: Start,
    mut inbox: UnboundedReceiver<Command>,
    emit: Emit,
    outdated: crate::models::watch::Outdated,
) {
    let mut agent = Antigravity {
        session: start.session.clone(),
        start,
        outdated,
        emit,
        process: None,
        run: None,
        ready: false,
        choices_pending: false,
        busy: false,
        detached: false,
        detached_idle: None,
        stopping: false,
        stop_by: None,
        restart: false,
        outcome: Outcome::Completed,
        next: 0,
        sent: HashMap::new(),
        prompts: 0,
        asks: HashMap::new(),
        calls: HashMap::new(),
        child_calls: HashMap::new(),
        call_order: Vec::new(),
        background: Vec::new(),
        background_sent: json!([]),
        subagents: HashMap::new(),
        subagent_order: Vec::new(),
        swarm_roster: HashMap::new(),
        swarm_title: None,
        swarm_active: false,
        conv_to_subagent: HashMap::new(),
        child_launch_cache: HashMap::new(),
        pending_question_call: None,
        last_todo: None,
        pending_warning: None,
        message: None,
        spoke: false,
        fresh: false,
        modes: Vec::new(),
        model: None,
        thinking: None,
        mode: None,
        agent_mode: String::new(),
        pending_context_prefix: None,
        compaction: Default::default(),
    };
    loop {
        let stop_by = agent.stop_by;
        let detached_idle = agent.detached_idle;
        let poll_subs = agent.process.is_some() && agent.has_pollable_subagent();
        tokio::select! {
            command = inbox.recv() => {
                let Some(command) = command else { break };
                if let Err(error) = agent.command(command).await {
                    agent.fail(error.to_string());
                }
            }
            line = super::line(&mut agent.process) => match line {
                Some(line) => {
                    if let Err(error) = agent.read(&line).await {
                        agent.fail(error.to_string());
                    }
                }
                None => agent.stopped().await,
            },
            // A stop the CLI did not answer in time: it is ended.
            _ = async { tokio::time::sleep_until(stop_by.unwrap().into()).await }, if stop_by.is_some() => {
                agent.close();
                agent.busy = true;
                agent.outcome = Outcome::Canceled;
                agent.idle();
            }
            // A detached post-settle wakeup turn has gone quiet: finish it.
            _ = async { tokio::time::sleep_until(detached_idle.unwrap().into()).await }, if detached_idle.is_some() => {
                agent.detached_idle = None;
                if agent.detached
                    && agent.busy
                    && agent.prompts == 0
                    && agent.asks.is_empty()
                    && !agent.has_foreground_active_call()
                {
                    agent.idle();
                }
            }
            // Watch tracked subagent/swarm `transcript.jsonl` files for completion or wakeups.
            _ = tokio::time::sleep(SUBAGENT_POLL), if poll_subs => {
                agent.poll_subagents();
            }
            // Keep the CLI alive while background commands/schedules or subagents are still running:
            // closing kills them.
            _ = tokio::time::sleep(IDLE), if agent.process.is_some() && !agent.busy && agent.background.is_empty() && !agent.has_running_subagent() => agent.close(),
        }
    }
    agent.close();
}

impl Antigravity {
    fn item(&mut self, item: Value) {
        (self.emit)(Event::Item(item));
    }

    fn todo(&mut self, items: Vec<Value>) {
        let items = Value::Array(items);
        if self.last_todo.as_ref() == Some(&items) {
            return;
        }
        self.last_todo = Some(items.clone());
        self.item(json!({"type":"todo","items":items,"tasks":true}));
    }

    fn reply(&mut self, text: &str) {
        // A reply's words after a call or a thought begin a reply of
        // their own.
        if self.fresh && self.spoke {
            self.item(json!({"type":"assistant_message","text":"\n\n"}));
        }
        self.fresh = false;
        self.spoke = true;
        self.item(json!({"type":"assistant_message","text":text}));
    }

    fn flush_pending_warning(&mut self) {
        if let Some(text) = self.pending_warning.take() {
            self.reply(&text);
        }
    }

    /// Resolves any buffered leading `⚠ ...` line at turn completion: if it is a
    /// synthetic transient network error, converts the turn outcome to a typed
    /// network failure without emitting a fake reply; otherwise flushes it as text.
    fn resolve_pending_warning(&mut self) {
        let Some(text) = self.pending_warning.take() else {
            return;
        };
        if !self.stopping
            && matches!(self.outcome, Outcome::Completed)
            && let Some(err) = super::synthetic_network_warning(&text)
        {
            self.outcome = Outcome::failed_with(FailureKind::TransientNetwork, err);
            return;
        }
        self.reply(&text);
    }

    async fn send(&mut self, message: Value) -> io::Result<()> {
        match self.process.as_mut() {
            Some(process) => process.send(&message).await,
            None => Err(io::Error::other("Antigravity is not running")),
        }
    }

    async fn request(&mut self, method: &str, params: Value, sent: Sent) -> io::Result<u64> {
        self.next += 1;
        let id = self.next;
        self.sent.insert(id, sent);
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        Ok(id)
    }

    /// A request answered before anything else is done: its result, or
    /// the error's code and words. What comes meanwhile (the session's
    /// updates as it loads) is taken as it comes.
    async fn call(
        &mut self,
        method: &str,
        params: Value,
    ) -> io::Result<Result<Value, (i64, String)>> {
        if matches!(method, "session/resume" | "session/new" | "session/fork") {
            self.compaction.reset(&mut self.emit);
        }
        let id = self.request(method, params, Sent::Other).await?;
        loop {
            let Some(line) = super::line(&mut self.process).await else {
                let why = match self.process.take() {
                    Some(process) => process.ended().await,
                    None => String::new(),
                };
                if why.contains(LINK_MARK) {
                    return Err(io::Error::other(NOT_SIGNED_IN));
                }
                return Err(io::Error::other(format!("Antigravity stopped ({why})")));
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                // A sign-in link said to the terminal: never shown.
                if line.contains("https://accounts.google.com/") {
                    return Err(io::Error::other(NOT_SIGNED_IN));
                }
                continue;
            };
            if message["id"].as_u64() == Some(id) && message["method"].is_null() {
                self.sent.remove(&id);
                return Ok(match message.get("error") {
                    Some(error) if !error.is_null() => Err((
                        error["code"].as_i64().unwrap_or_default(),
                        error["message"].as_str().unwrap_or("failed").to_owned(),
                    )),
                    _ => Ok(message["result"].clone()),
                });
            }
            self.read(&line).await?;
        }
    }

    fn emit_background(&mut self) {
        let list = Value::Array(
            self.background
                .iter()
                .filter_map(|id| self.calls.get(id).map(|call| background_entry(id, call)))
                .collect(),
        );
        if list == self.background_sent {
            return;
        }
        self.background_sent = list.clone();
        (self.emit)(Event::Background(list));
    }

    fn track_background(&mut self, id: &str) {
        if !self.background.iter().any(|existing| existing == id) {
            self.background.push(id.to_owned());
        }
        self.emit_background();
    }

    fn untrack_background(&mut self, id: &str) {
        let before = self.background.len();
        self.background.retain(|existing| existing != id);
        if self.background.len() != before {
            self.emit_background();
        }
    }

    fn clear_background(&mut self) {
        self.background.clear();
        self.emit_background();
    }

    fn emit_subagent(&mut self, sub: &TrackedSubagent) {
        let mut payload = json!({
            "id": sub.id,
            "title": sub.title,
            "subtitle": sub.subtitle,
            "status": sub.status,
            "conversationId": sub.conversation_id,
        });
        if let Some(model) = sub.model.as_deref().filter(|s| !s.is_empty()) {
            payload["model"] = json!(model);
        }
        if sub.swarm_name.is_some() {
            payload["swarm"] = json!(true);
            if let Some(title) = sub.swarm_title.as_deref().filter(|s| !s.is_empty()) {
                payload["swarmTitle"] = json!(title);
            }
        }
        (self.emit)(Event::Subagent(payload));
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_subagent_with_model(
        &mut self,
        id: &str,
        title: Option<String>,
        subtitle: Option<String>,
        status: Option<&str>,
        conversation_id: Option<String>,
        swarm_name: Option<String>,
        model: Option<String>,
    ) {
        let is_new = !self.subagents.contains_key(id);
        let mut changed = is_new;
        let current_swarm_title = self.swarm_title.clone();
        let entry = self
            .subagents
            .entry(id.to_owned())
            .or_insert_with(|| TrackedSubagent {
                id: id.to_owned(),
                title: title.clone().unwrap_or_else(|| "Subagent".to_owned()),
                subtitle: subtitle.clone().unwrap_or_default(),
                status: status.unwrap_or("running").to_owned(),
                conversation_id: None,
                model: None,
                swarm_name: None,
                swarm_title: None,
                last_log_len: 0,
                last_seen_file_len: 0,
                log_lines: 0,
                woke_at_lines: 0,
                cursor: Default::default(),
            });
        if is_new {
            self.subagent_order.push(id.to_owned());
        }
        if let Some(title) = title.filter(|s| !s.is_empty())
            && entry.title != title
        {
            entry.title = title;
            changed = true;
        }
        if let Some(subtitle) = subtitle
            && !subtitle.is_empty()
            && entry.subtitle != subtitle
        {
            entry.subtitle = subtitle;
            changed = true;
        }
        if let Some(status) = status
            && entry.status != status
        {
            entry.status = status.to_owned();
            changed = true;
        }
        if let Some(cid) = conversation_id.filter(|s| !s.is_empty()) {
            if entry.conversation_id.as_deref() != Some(cid.as_str()) {
                entry.conversation_id = Some(cid.clone());
                changed = true;
            }
            self.conv_to_subagent.insert(cid, id.to_owned());
        }
        if let Some(model) = model.filter(|s| !s.is_empty())
            && entry.model.as_deref() != Some(model.as_str())
        {
            entry.model = Some(model);
            changed = true;
        }
        if let Some(name) = swarm_name.filter(|s| !s.is_empty()) {
            if entry.swarm_name.as_deref() != Some(name.as_str()) {
                entry.swarm_name = Some(name.clone());
                changed = true;
            }
            if entry.swarm_title != current_swarm_title {
                entry.swarm_title = current_swarm_title;
                changed = true;
            }
            self.swarm_roster.insert(name, id.to_owned());
        }
        if changed {
            let snapshot = entry.clone();
            self.emit_subagent(&snapshot);
        }
    }

    fn upsert_subagent(
        &mut self,
        id: &str,
        title: Option<String>,
        subtitle: Option<String>,
        status: Option<&str>,
        conversation_id: Option<String>,
        swarm_name: Option<String>,
    ) {
        self.upsert_subagent_with_model(
            id,
            title,
            subtitle,
            status,
            conversation_id,
            swarm_name,
            None,
        );
    }

    fn has_running_subagent(&self) -> bool {
        self.subagents.values().any(|sub| sub.status == "running")
    }

    fn has_pollable_subagent(&self) -> bool {
        self.subagents.values().any(|sub| {
            sub.status == "running"
                || (sub.conversation_id.is_none()
                    && !matches!(sub.status.as_str(), "failed" | "canceled"))
                || (sub.swarm_name.is_some() && sub.status != "canceled")
        })
    }

    /// Resolves missing child `conversationId`s and syncs Swarm roster / killed flags
    /// from Antigravity's read-only local files (`swarm/members.json`, `subagents/*.json`,
    /// and child inbox launch metadata).
    ///
    /// When `adopt_unseen` is false (e.g. mid-turn while `swarm add` tool calls may still
    /// be in flight on ACP), only already-tracked entries are enriched so we never create
    /// a duplicate `swarm:<cid>` entry ahead of its `swarm add` `toolCallId`.
    fn sync_subagents_from_disk(&mut self, adopt_unseen: bool) {
        let Some(root_session) = self.session.clone() else {
            return;
        };
        let settings = self.start.settings.clone();

        if let Some(roster) = crate::history::antigravity_swarm_roster(&settings, &root_session) {
            self.swarm_active = true;
            if let Some(title) = roster.title.filter(|t| !t.is_empty())
                && self.swarm_title.as_deref() != Some(title.as_str())
            {
                self.swarm_title = Some(title.clone());
                let ids = self.subagent_order.clone();
                for sub_id in ids {
                    let updated = if let Some(entry) = self.subagents.get_mut(&sub_id)
                        && entry.swarm_name.is_some()
                        && entry.swarm_title.as_deref() != Some(title.as_str())
                    {
                        entry.swarm_title = Some(title.clone());
                        Some(entry.clone())
                    } else {
                        None
                    };
                    if let Some(snapshot) = updated {
                        self.emit_subagent(&snapshot);
                    }
                }
            }
            for member in roster.members {
                let existing_id = self
                    .swarm_roster
                    .get(&member.name)
                    .or_else(|| self.conv_to_subagent.get(&member.conversation_id))
                    .cloned();
                let sub_id = match existing_id {
                    Some(id) => id,
                    None if adopt_unseen => format!("swarm:{}", member.conversation_id),
                    None => continue,
                };
                let has_transcript =
                    crate::history::antigravity_has_transcript(&settings, &member.conversation_id);
                let next_status = if member.killed_or_stopped {
                    Some("canceled")
                } else if !has_transcript {
                    if member.parked {
                        Some("completed")
                    } else if member.working {
                        Some("running")
                    } else {
                        None
                    }
                } else {
                    None
                };
                let existing = self.subagents.get(&sub_id);
                let title = if existing.is_some() {
                    None
                } else {
                    Some(format!("@{}", member.name))
                };
                let subtitle = if existing.is_none_or(|s| s.subtitle.is_empty()) {
                    let mut parts = vec!["swarm".to_owned()];
                    if let Some(m) = member.model.as_deref() {
                        parts.push(m.to_owned());
                    }
                    if member.role != "worker" && !member.role.is_empty() {
                        parts.push(member.role.clone());
                    }
                    Some(parts.join(" · "))
                } else {
                    None
                };
                self.upsert_subagent_with_model(
                    &sub_id,
                    title,
                    subtitle,
                    next_status,
                    Some(member.conversation_id),
                    Some(member.name),
                    member.model,
                );
            }
        }

        // Direct O(active_children) killed-state check without scanning `subagents/`.
        let active_known: Vec<(String, String)> = self
            .subagents
            .values()
            .filter_map(|s| {
                (s.status != "canceled")
                    .then(|| {
                        s.conversation_id
                            .as_ref()
                            .map(|cid| (s.id.clone(), cid.clone()))
                    })
                    .flatten()
            })
            .collect();
        for (sub_id, cid) in active_known {
            if crate::history::antigravity_subagent_is_killed(&settings, &root_session, &cid) {
                self.upsert_subagent(&sub_id, None, None, Some("canceled"), None, None);
            }
        }

        let need_resolution = self.subagents.values().any(|s| {
            s.conversation_id.is_none() && !matches!(s.status.as_str(), "failed" | "canceled")
        });
        if !need_resolution {
            return;
        }
        let detached = crate::history::antigravity_detached_subagents(&settings, &root_session);
        for child in detached {
            if self.conv_to_subagent.contains_key(&child.conversation_id) {
                continue;
            }
            let cached = match self.child_launch_cache.get(&child.conversation_id) {
                Some(CachedChildLaunch::Found(call_id, tool_name)) => {
                    Some((call_id.clone(), tool_name.clone()))
                }
                Some(CachedChildLaunch::Missing(prev_mtime)) => {
                    let cur_mtime = crate::history::antigravity_child_inbox_mtime(
                        &settings,
                        &child.conversation_id,
                    );
                    if cur_mtime == *prev_mtime {
                        None
                    } else {
                        let fresh = crate::history::antigravity_child_launch_call(
                            &settings,
                            &root_session,
                            &child.conversation_id,
                        );
                        let next_cache = match &fresh {
                            Some((cid, name)) => {
                                CachedChildLaunch::Found(cid.clone(), name.clone())
                            }
                            None => CachedChildLaunch::Missing(cur_mtime),
                        };
                        self.child_launch_cache
                            .insert(child.conversation_id.clone(), next_cache);
                        fresh
                    }
                }
                None => {
                    let cur_mtime = crate::history::antigravity_child_inbox_mtime(
                        &settings,
                        &child.conversation_id,
                    );
                    let fresh = crate::history::antigravity_child_launch_call(
                        &settings,
                        &root_session,
                        &child.conversation_id,
                    );
                    let next_cache = match &fresh {
                        Some((cid, name)) => CachedChildLaunch::Found(cid.clone(), name.clone()),
                        None => CachedChildLaunch::Missing(cur_mtime),
                    };
                    self.child_launch_cache
                        .insert(child.conversation_id.clone(), next_cache);
                    fresh
                }
            };
            let Some((launch_call_id, launch_tool_name)) = cached else {
                continue;
            };
            let target_id = if launch_tool_name == "swarm" {
                child
                    .swarm_name
                    .as_deref()
                    .and_then(|name| {
                        self.swarm_roster.get(name).cloned().or_else(|| {
                            let multi = format!("{launch_call_id}:{name}");
                            self.subagents.contains_key(&multi).then_some(multi)
                        })
                    })
                    .or_else(|| {
                        self.subagents
                            .contains_key(&launch_call_id)
                            .then_some(launch_call_id)
                    })
            } else {
                self.subagents
                    .contains_key(&launch_call_id)
                    .then_some(launch_call_id)
            };
            if let Some(sub_id) = target_id {
                let status = child.killed.then_some("canceled");
                self.upsert_subagent(
                    &sub_id,
                    None,
                    None,
                    status,
                    Some(child.conversation_id),
                    child.swarm_name,
                );
            }
        }
    }

    fn note_forwarded_child_activity(&mut self, child_cid: &str) {
        if !self.conv_to_subagent.contains_key(child_cid) {
            self.sync_subagents_from_disk(!self.busy);
        }
        if let Some(sub_id) = self.conv_to_subagent.get(child_cid).cloned()
            && self
                .subagents
                .get(&sub_id)
                .is_some_and(|s| s.status == "completed")
        {
            self.upsert_subagent(&sub_id, None, None, Some("running"), None, None);
        }
    }

    fn poll_subagents(&mut self) {
        self.sync_subagents_from_disk(!self.busy);
        let ids = self.subagent_order.clone();
        for id in ids {
            let Some(sub) = self.subagents.get(&id) else {
                continue;
            };
            let poll =
                sub.status == "running" || (sub.swarm_name.is_some() && sub.status != "canceled");
            let Some(cid) = sub.conversation_id.clone().filter(|_| poll) else {
                continue;
            };
            let Some(read_chunk) = crate::history::read_antigravity_transcript_chunk(
                &self.start.settings,
                &cid,
                sub.last_log_len,
                sub.last_seen_file_len,
            ) else {
                continue;
            };
            let (base_lines, woke_at, mut cursor) = if read_chunk.rewound {
                (
                    0usize,
                    0usize,
                    crate::history::AntigravityTranscriptCursor::default(),
                )
            } else {
                (sub.log_lines, sub.woke_at_lines, sub.cursor.clone())
            };
            let actual_end = read_chunk.start_offset + read_chunk.bytes.len() as u64;
            let (consumed, total_lines, next_state) =
                crate::history::antigravity_transcript_step_with_cursor(
                    &read_chunk.bytes,
                    base_lines,
                    woke_at,
                    &mut cursor,
                );
            let mut updated = None;
            if let Some(entry) = self.subagents.get_mut(&id) {
                let mut changed = false;
                if read_chunk.rewound {
                    entry.woke_at_lines = 0;
                }
                entry.last_log_len = read_chunk.start_offset + consumed as u64;
                entry.last_seen_file_len = actual_end;
                entry.log_lines = total_lines;
                if let Some(model) = cursor.last_model.as_deref()
                    && entry.model.as_deref() != Some(model)
                {
                    entry.model = Some(model.to_owned());
                    changed = true;
                }
                entry.cursor = cursor;
                if let Some(next) = next_state
                    && entry.status != next
                {
                    entry.status = next.to_owned();
                    changed = true;
                }
                if changed {
                    updated = Some(entry.clone());
                }
            }
            if let Some(snapshot) = updated {
                self.emit_subagent(&snapshot);
            }
        }
    }

    fn settle_subagents(&mut self, ended: &str) {
        if ended == "completed" {
            self.poll_subagents();
            let ids = self.subagent_order.clone();
            for id in ids {
                let should_complete = self.subagents.get(&id).is_some_and(|sub| {
                    if sub.status != "running" || sub.swarm_name.is_some() {
                        return false;
                    }
                    // If the subagent has an on-disk transcript that still shows an
                    // in-progress step, keep watching it; otherwise `agy acp` 1.5.15+
                    // already waited for non-daemon subagents before `end_turn`.
                    match &sub.conversation_id {
                        Some(cid) => {
                            !crate::history::antigravity_has_transcript(&self.start.settings, cid)
                        }
                        None => true,
                    }
                });
                if should_complete {
                    self.upsert_subagent(&id, None, None, Some("completed"), None, None);
                }
            }
            return;
        }
        let ids = self.subagent_order.clone();
        for id in ids {
            if self
                .subagents
                .get(&id)
                .is_some_and(|sub| sub.status == "running")
            {
                self.upsert_subagent(&id, None, None, Some(ended), None, None);
            }
        }
    }

    fn handle_invoke_subagent(&mut self, id: &str, call: &Value) -> Value {
        let input = &call["rawInput"];
        let role = input["Role"]
            .as_str()
            .or_else(|| input["role"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let type_name = input["TypeName"]
            .as_str()
            .or_else(|| input["type_name"].as_str())
            .or_else(|| input["typeName"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prompt = input["Prompt"]
            .as_str()
            .or_else(|| input["prompt"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let model = input["Model"]
            .as_str()
            .or_else(|| input["model"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "inherit");
        let title = role
            .or(type_name)
            .map(str::to_owned)
            .unwrap_or_else(|| "Subagent".to_owned());
        let subtitle = match (type_name, model) {
            (Some(t), Some(m)) => format!("{t} · {m}"),
            (Some(t), None) => t.to_owned(),
            (None, Some(m)) => m.to_owned(),
            (None, None) => String::new(),
        };
        let status = call_status(call);
        let conv_id = extract_conversation_id(call);
        let should_track = input.is_object()
            || conv_id.is_some()
            || is_terminal_call_status(call["status"].as_str());
        if should_track {
            let sub_status = match status {
                "failed" => Some("failed"),
                "canceled" => Some("canceled"),
                _ => {
                    // Don't regress a subagent that already settled via `poll_subagents`.
                    if self.subagents.contains_key(id) {
                        None
                    } else {
                        Some("running")
                    }
                }
            };
            self.upsert_subagent_with_model(
                id,
                Some(title.clone()),
                Some(subtitle),
                sub_status,
                conv_id.clone(),
                None,
                model.map(str::to_owned),
            );
            if conv_id.is_none() && status == "completed" {
                self.sync_subagents_from_disk(false);
            }
        }
        let desc = match (role, prompt) {
            (Some(r), _) => r.to_owned(),
            (None, Some(p)) => first_line_trimmed(p, 160),
            (None, None) => title,
        };
        let output = call_output_text(call);
        let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
        super::tool(
            id,
            "Subagent",
            status,
            json!({
                "type": "sub_agent",
                "subAgentType": type_name.unwrap_or_default(),
                "description": desc,
                "log": "",
            }),
            err,
        )
    }

    fn sync_swarm_status(&mut self, output: &str) {
        let roster: Vec<(String, String)> = self
            .swarm_roster
            .iter()
            .map(|(name, id)| (name.clone(), id.clone()))
            .collect();
        for line in output.lines() {
            let lower = line.to_ascii_lowercase();
            let next_status = if lower.contains("working") {
                Some("running")
            } else if lower.contains("killed") {
                Some("canceled")
            } else if lower.contains("waiting") || lower.contains("stopped") {
                Some("completed")
            } else {
                None
            };
            let Some(next_status) = next_status else {
                continue;
            };
            let line_uuid = extract_uuids(line).into_iter().next();
            for (name, sub_id) in &roster {
                let matched = line.contains(&format!("@{name}"))
                    || line.contains(&format!("\"{name}\""))
                    || line.split_whitespace().any(|w| {
                        w.trim_matches(|c: char| {
                            matches!(
                                c,
                                '@' | ':' | ',' | '(' | ')' | '[' | ']' | '`' | '"' | '|' | '*'
                            )
                        }) == name
                    });
                if matched {
                    self.upsert_subagent(
                        sub_id,
                        None,
                        None,
                        Some(next_status),
                        line_uuid.clone(),
                        None,
                    );
                }
            }
        }
    }

    fn handle_swarm(&mut self, id: &str, call: &Value) -> Value {
        self.swarm_active = true;
        let input = &call["rawInput"];
        let action = call["_meta"]["antigravity"]["swarm"]["action"]
            .as_str()
            .or_else(|| input["action"].as_str())
            .unwrap_or_default()
            .trim();
        let status = call_status(call);
        let output = call_output_text(call);
        let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
        let shown = match action {
            "add" => {
                let workers = swarm_added_workers(input);
                let names: Vec<String> = workers.iter().map(|(n, _)| n.clone()).collect();
                let cids = extract_worker_conversation_ids(call, &names);
                let model = call["rawOutput"]["model"]
                    .as_str()
                    .or_else(|| input["model"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let brief = input["brief"]
                    .as_str()
                    .map(|s| first_line_trimmed(s, 140))
                    .filter(|s| !s.is_empty());
                for (wname, wtask) in &workers {
                    let sub_id = self.swarm_roster.get(wname).cloned().unwrap_or_else(|| {
                        if workers.len() == 1 {
                            id.to_owned()
                        } else {
                            format!("{id}:{wname}")
                        }
                    });
                    let sub_title = format!("@{wname}");
                    let mut parts = vec!["swarm".to_owned()];
                    if let Some(m) = model {
                        parts.push(m.to_owned());
                    }
                    if let Some(task) = wtask {
                        parts.push(first_line_trimmed(task, 80));
                    }
                    let sub_subtitle = parts.join(" · ");
                    let sub_status = match status {
                        "failed" => Some("failed"),
                        "canceled" => Some("canceled"),
                        _ if self.subagents.contains_key(&sub_id) => None,
                        _ => Some("running"),
                    };
                    self.upsert_subagent_with_model(
                        &sub_id,
                        Some(sub_title),
                        Some(sub_subtitle),
                        sub_status,
                        cids.get(wname).cloned(),
                        Some(wname.clone()),
                        model.map(str::to_owned),
                    );
                }
                let who = names
                    .iter()
                    .map(|n| format!("@{n}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let desc = match (who.is_empty(), brief) {
                    (false, Some(b)) => format!("{who} — {b}"),
                    (false, None) => who,
                    (true, Some(b)) => b,
                    (true, None) => "Add swarm worker".to_owned(),
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({
                        "type": "sub_agent",
                        "subAgentType": "swarm",
                        "description": desc,
                        "log": "",
                    }),
                    err,
                )
            }
            "kill" => {
                let name = input["name"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .trim_start_matches('@');
                if status != "failed"
                    && let Some(sub_id) = self.swarm_roster.get(name).cloned()
                {
                    self.upsert_subagent(&sub_id, None, None, Some("canceled"), None, None);
                }
                let text = if name.is_empty() {
                    "Remove swarm worker".to_owned()
                } else {
                    format!("Remove @{name}")
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "model" => {
                let name = input["name"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .trim_start_matches('@');
                let model = input["model"].as_str().unwrap_or_default().trim();
                if status != "failed"
                    && !model.is_empty()
                    && let Some(sub_id) = self.swarm_roster.get(name).cloned()
                {
                    self.upsert_subagent_with_model(
                        &sub_id,
                        None,
                        Some(format!("swarm · {model}")),
                        None,
                        None,
                        None,
                        Some(model.to_owned()),
                    );
                }
                let text = match (name.is_empty(), model.is_empty()) {
                    (false, false) => format!("Switch @{name} to {model}"),
                    (_, false) => format!("Switch swarm model to {model}"),
                    _ => "Switch swarm model".to_owned(),
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "status" => {
                if status == "completed" && !output.is_empty() {
                    self.sync_swarm_status(&output);
                }
                let text = if status == "completed" && !output.is_empty() {
                    output.clone()
                } else {
                    "Check swarm status".to_owned()
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "title" => {
                let title = input["title"].as_str().unwrap_or_default().trim();
                if status != "failed" && !title.is_empty() {
                    self.swarm_title = Some(title.to_owned());
                    let ids = self.subagent_order.clone();
                    for sub_id in ids {
                        let updated = if let Some(entry) = self.subagents.get_mut(&sub_id)
                            && entry.swarm_name.is_some()
                            && entry.swarm_title.as_deref() != Some(title)
                        {
                            entry.swarm_title = Some(title.to_owned());
                            Some(entry.clone())
                        } else {
                            None
                        };
                        if let Some(snapshot) = updated {
                            self.emit_subagent(&snapshot);
                        }
                    }
                }
                let text = if title.is_empty() {
                    "Set swarm title".to_owned()
                } else {
                    title.to_owned()
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "channel" => {
                let op = input["op"].as_str().unwrap_or_default().trim();
                let ch = input["channel"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .trim_start_matches('#');
                let text = match (op.is_empty(), ch.is_empty()) {
                    (false, false) => format!("Swarm channel {op} #{ch}"),
                    (false, true) => format!("Swarm channel {op}"),
                    _ => "Manage swarm channels".to_owned(),
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            "join" => {
                let swarm = input["swarm"].as_str().unwrap_or_default().trim();
                let text = if swarm.is_empty() {
                    "Join swarm".to_owned()
                } else {
                    format!("Join swarm {swarm}")
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
            _ => {
                let text = if !output.is_empty() {
                    output.clone()
                } else if !action.is_empty() {
                    format!("swarm {action}")
                } else {
                    "Swarm".to_owned()
                };
                super::tool(
                    id,
                    "Swarm",
                    status,
                    json!({"type":"plain_text","text":text}),
                    err,
                )
            }
        };
        if status == "completed" {
            self.sync_subagents_from_disk(false);
        }
        shown
    }

    fn handle_swarm_board_tool(&mut self, id: &str, call: &Value, kind: &str) -> Value {
        self.swarm_active = true;
        let input = &call["rawInput"];
        let status = call_status(call);
        let output = call_output_text(call);
        let err = (status == "failed" && !output.is_empty()).then_some(output.as_str());
        fn clean_channel(v: &Value) -> Option<&str> {
            v.as_str()
                .map(|s| s.trim().trim_start_matches('#'))
                .filter(|s| !s.is_empty())
        }
        let (name, text) = match kind {
            "post_message" => {
                let ch = clean_channel(&input["channel"]).filter(|c| *c != "main");
                let label = match ch {
                    Some(c) => format!("Post to #{c}"),
                    None => "Post to swarm board".to_owned(),
                };
                let body = input["text"]
                    .as_str()
                    .or_else(|| input["message"].as_str())
                    .or_else(|| input["Message"].as_str())
                    .or_else(|| input["content"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or_else(|| (!output.is_empty()).then_some(output.clone()))
                    .unwrap_or_else(|| label.clone());
                (label, body)
            }
            "read_board" => {
                let label = if input["status"] == true {
                    "Read swarm status".to_owned()
                } else if let Some(c) =
                    clean_channel(&input["channel"]).filter(|c| *c != "main" && *c != "*")
                {
                    format!("Read #{c}")
                } else {
                    "Read swarm board".to_owned()
                };
                let body = if status == "completed" && !output.is_empty() {
                    output.clone()
                } else {
                    label.clone()
                };
                (label, body)
            }
            _ => {
                let label = "Wait for swarm board".to_owned();
                let body = input["for"]
                    .as_str()
                    .or_else(|| input["mode"].as_str())
                    .or_else(|| input["reason"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or_else(|| (!output.is_empty()).then_some(output.clone()))
                    .unwrap_or_else(|| label.clone());
                (label, body)
            }
        };
        if status == "completed" {
            self.sync_subagents_from_disk(false);
        }
        super::tool(
            id,
            &name,
            status,
            json!({"type":"plain_text","text":text}),
            err,
        )
    }

    fn handle_manage_subagents(&mut self, call: &Value) {
        if call_status(call) == "failed" {
            return;
        }
        let input = &call["rawInput"];
        match input["Action"]
            .as_str()
            .or_else(|| input["action"].as_str())
        {
            Some("kill") => {
                let cids: Vec<&str> = input["ConversationIds"]
                    .as_array()
                    .or_else(|| input["conversation_ids"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                if cids
                    .iter()
                    .any(|cid| !self.conv_to_subagent.contains_key(*cid))
                {
                    self.sync_subagents_from_disk(false);
                }
                for cid in cids {
                    if let Some(sub_id) = self.conv_to_subagent.get(cid).cloned() {
                        self.upsert_subagent(&sub_id, None, None, Some("canceled"), None, None);
                    }
                }
            }
            Some("kill_all") => {
                let ids = self.subagent_order.clone();
                for id in ids {
                    if self
                        .subagents
                        .get(&id)
                        .is_some_and(|s| s.status == "running" && s.swarm_name.is_none())
                    {
                        self.upsert_subagent(&id, None, None, Some("canceled"), None, None);
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_send_message(&mut self, call: &Value) {
        if call_status(call) == "failed" {
            return;
        }
        let input = &call["rawInput"];
        let Some(recipient) = input["Recipient"]
            .as_str()
            .or_else(|| input["recipient"].as_str())
        else {
            return;
        };
        if !self.conv_to_subagent.contains_key(recipient) {
            self.sync_subagents_from_disk(false);
        }
        let Some(sub_id) = self.conv_to_subagent.get(recipient).cloned() else {
            return;
        };
        if self
            .subagents
            .get(&sub_id)
            .is_some_and(|entry| entry.status != "running")
        {
            let (prev_offset, prev_seen, prev_lines, prev_cursor) = self
                .subagents
                .get(&sub_id)
                .map(|entry| {
                    (
                        entry.last_log_len,
                        entry.last_seen_file_len,
                        entry.log_lines,
                        entry.cursor.clone(),
                    )
                })
                .unwrap_or_default();
            let (new_offset, new_seen_len, line_count, new_cursor) =
                match crate::history::read_antigravity_transcript_chunk(
                    &self.start.settings,
                    recipient,
                    prev_offset,
                    u64::MAX,
                ) {
                    Some(read_chunk) => {
                        let (base_lines, mut cursor) = if read_chunk.rewound {
                            (
                                0usize,
                                crate::history::AntigravityTranscriptCursor::default(),
                            )
                        } else {
                            (prev_lines, prev_cursor)
                        };
                        let actual_end = read_chunk.start_offset + read_chunk.bytes.len() as u64;
                        let (consumed, total_lines, _) =
                            crate::history::antigravity_transcript_step_with_cursor(
                                &read_chunk.bytes,
                                base_lines,
                                0,
                                &mut cursor,
                            );
                        (
                            read_chunk.start_offset + consumed as u64,
                            actual_end,
                            total_lines,
                            cursor,
                        )
                    }
                    None => (prev_offset, prev_seen, prev_lines, prev_cursor),
                };
            if let Some(entry) = self.subagents.get_mut(&sub_id) {
                entry.woke_at_lines = line_count;
                entry.log_lines = line_count;
                entry.last_log_len = new_offset;
                entry.last_seen_file_len = new_seen_len;
                entry.cursor = new_cursor;
            }
            self.upsert_subagent(&sub_id, None, None, Some("running"), None, None);
        }
    }

    fn promote_running_background(&mut self, include_pending: bool) {
        let mut added = false;
        for id in &self.call_order {
            if self.background.iter().any(|existing| existing == id) {
                continue;
            }
            let Some(call) = self.calls.get(id) else {
                continue;
            };
            if !is_background_candidate(call) {
                continue;
            }
            let status = call["status"].as_str();
            let active = if include_pending {
                !is_terminal_call_status(status)
            } else {
                status == Some("in_progress")
            };
            if active {
                self.background.push(id.clone());
                added = true;
            }
        }
        if added {
            self.emit_background();
        }
    }

    fn has_foreground_active_call(&self) -> bool {
        self.call_order.iter().any(|id| {
            if self.background.iter().any(|bg| bg == id) {
                return false;
            }
            self.calls
                .get(id)
                .is_some_and(|call| !is_terminal_call_status(call["status"].as_str()))
        })
    }

    fn wake_if_detached(&mut self) {
        if self.ready && !self.busy && self.prompts == 0 {
            self.begin();
            self.detached = true;
        }
    }

    fn schedule_detached_idle(&mut self, wait: Duration) {
        if !self.detached || !self.busy || self.prompts > 0 {
            return;
        }
        if !self.asks.is_empty() || self.has_foreground_active_call() {
            self.detached_idle = None;
        } else {
            self.detached_idle = Some(Instant::now() + wait);
        }
    }

    fn close(&mut self) {
        self.compaction.reset(&mut self.emit);
        self.process = None;
        self.ready = false;
        self.choices_pending = false;
        self.model = None;
        self.thinking = None;
        self.detached = false;
        self.detached_idle = None;
        self.sent.clear();
        self.calls.clear();
        self.child_calls.clear();
        self.call_order.clear();
        self.clear_background();
        self.settle_subagents("canceled");
        self.subagents.clear();
        self.subagent_order.clear();
        self.swarm_roster.clear();
        self.swarm_title = None;
        self.swarm_active = false;
        self.conv_to_subagent.clear();
        self.child_launch_cache.clear();
        self.pending_question_call = None;
        self.last_todo = None;
        self.pending_warning = None;
        self.prompts = 0;
        self.restart = false;
        self.stop_by = None;
        self.run = None;
    }

    /// Starts the CLI in the provider's folder and opens the conversation's
    /// session in it: the one it had (resumed), else a new one.
    async fn open(&mut self) -> io::Result<()> {
        if self.process.is_some() {
            return Ok(());
        }
        let settings = self.start.settings.clone();
        let home = home(&settings).ok_or_else(|| io::Error::other("No folder for Antigravity"))?;
        let method = method(&settings);
        let browser = prepare(&home, &settings, method)?;
        let run = home.join("runs").join(crate::state::id());
        std::fs::create_dir_all(&run)?;
        private(&run, 0o700)?;
        let run_guard = RunDir(Some(run.clone()));
        let given = environment(&home, &run, &browser, method);
        let env: Vec<(&str, &str)> = given
            .iter()
            .chain(self.start.env.iter())
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        let mut args: Vec<String> = vec![
            "acp".to_owned(),
            "--gemini-dir".to_owned(),
            home.display().to_string(),
            "--app-data-dir".to_owned(),
            APP_DATA.to_owned(),
        ];
        if self.start.features["sandbox"] == true {
            args.push("--sandbox".to_owned());
        }
        if let Some(agent_name) = self.start.features["agent"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "default")
        {
            args.push("--agent".to_owned());
            args.push(agent_name.to_owned());
        }
        let mut extra_dirs_all: Vec<String> = Vec::new();
        let mut push_extra_dir = |dir: &str| {
            let trimmed = dir.trim();
            if !trimmed.is_empty()
                && trimmed != self.start.cwd.trim()
                && !extra_dirs_all.iter().any(|existing| existing == trimmed)
            {
                extra_dirs_all.push(trimmed.to_owned());
            }
        };
        for dir in &self.start.additional_directories {
            push_extra_dir(dir);
        }
        if let super::AccessPolicy::IsolatedDir {
            run_dir,
            workspace_dir,
            board_shared_dir,
            git_dir,
            ..
        } = &self.start.access_policy
        {
            if git_dir.is_none() && !workspace_dir.is_empty() && workspace_dir != run_dir {
                push_extra_dir(workspace_dir);
            }
            if let Some(shared) = board_shared_dir.as_deref() {
                push_extra_dir(shared);
            }
        }
        for dir in &extra_dirs_all {
            args.push("--add-dir".to_owned());
            args.push(dir.clone());
        }
        let clean = sanitized_settings(&settings, method);
        self.process = Some(Process::spawn_without(
            "antigravity",
            &clean,
            &self.start.cwd,
            &args,
            &env,
            REMOVED,
        )?);
        self.run = Some(run_guard);
        let cwd = self.start.cwd.clone();
        let wanted = self.session.clone();
        let opening = async {
            let started = self
                .call(
                    "initialize",
                    json!({"protocolVersion":1,
                        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"elicitation":{"form":{},"url":{}},"session":{"compaction":{}}},
                        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}}),
                )
                .await?
                .map_err(|(_, said)| io::Error::other(said))?;
            let version = started["agentInfo"]["version"].as_str().unwrap_or_default();
            if !supported(version) {
                return Err(io::Error::other(format!(
                    "Antigravity CLI {version} is not one Aries runs: update it to 1.5.1 or later (brew upgrade --cask antigravity-cli, or agy update)"
                )));
            }
            let resumes = !started["agentCapabilities"]["sessionCapabilities"]["resume"].is_null();
            let supports_fork = started
                .pointer("/agentCapabilities/sessionCapabilities/fork")
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
            let supports_additional_dirs = started
                .pointer("/agentCapabilities/sessionCapabilities/additionalDirectories")
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
            let supports_http = started.pointer("/agentCapabilities/mcpCapabilities/http")
                == Some(&Value::Bool(true));
            let supports_sse = started.pointer("/agentCapabilities/mcpCapabilities/sse")
                == Some(&Value::Bool(true));
            let mcp_servers = session_mcp_servers_for(&self.start, supports_http, supports_sse);
            let supports_append_prompt = started
                .pointer("/agentCapabilities/_meta/antigravity/systemPrompt/append")
                == Some(&Value::Bool(true));
            let append_prompt = supports_append_prompt
                .then(|| self.start.append_system_prompt.clone())
                .flatten();
            let fallback_context = self.start.fork_fallback_context.clone();
            let fallback_append = if supports_append_prompt {
                super::join_instructions(append_prompt.as_deref(), fallback_context.as_deref())
            } else {
                append_prompt.clone()
            };
            let fallback_prefix = fallback_prompt_prefix(
                supports_append_prompt,
                self.start.append_system_prompt.as_deref(),
                fallback_context.as_deref(),
            );
            let extra_dirs = if supports_additional_dirs {
                extra_dirs_all.clone()
            } else {
                Vec::new()
            };
            // Signed in as the provider's folder says, before any session.
            if let Err((code, said)) = self
                .call("authenticate", json!({"methodId":method}))
                .await?
            {
                return Err(io::Error::other(if needs_sign_in(code, &said) {
                    self.signed_out(&home, method);
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                }));
            }
            let fresh_with_fallback = session_open_params(
                json!({"cwd":cwd,"mcpServers":mcp_servers}),
                fallback_append.as_deref(),
                &extra_dirs,
            );
            let fresh_plain = session_open_params(
                json!({"cwd":cwd,"mcpServers":mcp_servers}),
                append_prompt.as_deref(),
                &extra_dirs,
            );
            let opened = match wanted.as_deref().filter(|_| resumes) {
                Some(session) => {
                    let resumed = self
                        .call(
                            "session/resume",
                            session_open_params(
                                json!({"sessionId":session,"cwd":cwd,"mcpServers":mcp_servers}),
                                append_prompt.as_deref(),
                                &extra_dirs,
                            ),
                        )
                        .await?;
                    match resumed {
                        Ok(result) => Ok((session.to_owned(), result, true, None, None)),
                        // A session it no longer has: a new one, told what was said before.
                        Err((code, said)) if !needs_sign_in(code, &said) => {
                            eprintln!(
                                "antigravity: session {session} could not be resumed ({said}): a new one"
                            );
                            let earlier = self
                                .start
                                .record
                                .as_deref()
                                .and_then(|record| super::earlier(record, 60_000))
                                .map(|earlier| {
                                    format!(
                                        "This conversation began in a session that is no longer there. What was said in it, for context (do not answer it; answer the message after it):\n\n<earlier_conversation>\n{earlier}\n</earlier_conversation>"
                                    )
                                });
                            let resume_prefix = resume_fallback_prompt_prefix(
                                supports_append_prompt,
                                self.start.append_system_prompt.as_deref(),
                                earlier.as_deref(),
                            );
                            self.call("session/new", fresh_plain).await?.map(|result| {
                                (
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    false,
                                    None,
                                    resume_prefix,
                                )
                            })
                        }
                        Err(error) => Err(error),
                    }
                }
                None => {
                    if let Some(parent) = self.start.fork_from.clone().filter(|_| supports_fork) {
                        let forked = self
                            .call(
                                "session/fork",
                                session_open_params(
                                    json!({"sessionId":parent,"cwd":cwd,"mcpServers":mcp_servers}),
                                    append_prompt.as_deref(),
                                    &extra_dirs,
                                ),
                            )
                            .await?;
                        match forked {
                            Ok(result) => Ok((
                                result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                result,
                                false,
                                Some("fork"),
                                None,
                            )),
                            Err((code, said)) if !needs_sign_in(code, &said) => {
                                eprintln!(
                                    "antigravity: session/fork from {parent} failed ({said}); falling back to portable context"
                                );
                                let mode = fallback_context.is_some().then_some("brief");
                                self.call("session/new", fresh_with_fallback)
                                    .await?
                                    .map(|result| {
                                        (
                                            result["sessionId"]
                                                .as_str()
                                                .unwrap_or_default()
                                                .to_owned(),
                                            result,
                                            false,
                                            mode,
                                            fallback_prefix,
                                        )
                                    })
                            }
                            Err(error) => Err(error),
                        }
                    } else {
                        let mode = fallback_context.is_some().then_some("brief");
                        self.call("session/new", fresh_with_fallback)
                            .await?
                            .map(|result| {
                                (
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    false,
                                    mode,
                                    fallback_prefix,
                                )
                            })
                    }
                }
            };
            opened.map_err(|(code, said)| {
                io::Error::other(if needs_sign_in(code, &said) {
                    self.signed_out(&home, method);
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                })
            })
        };
        // Each start unpacks its runtime, which may take a minute.
        let (session, opened, resumed_existing, context_mode, pending_prefix) =
            tokio::time::timeout(Duration::from_secs(120), opening)
                .await
                .map_err(|_| io::Error::other("Antigravity did not start in time"))??;
        if session.is_empty() {
            return Err(io::Error::other("Antigravity opened no session"));
        }
        self.start.fork_from = None;
        self.start.fork_fallback_context = None;
        self.pending_context_prefix = pending_prefix;
        if let Some(mode) = context_mode {
            (self.emit)(Event::ContextMode(mode.to_owned()));
        }
        if self.start.session.as_deref() != Some(session.as_str()) {
            self.start.session = Some(session.clone());
            (self.emit)(Event::Session(session.clone()));
        }
        self.session = Some(session);
        self.modes = opened["modes"]["availableModes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|mode| mode["id"].as_str().map(str::to_owned))
            .collect();
        self.agent_mode = opened["modes"]["currentModeId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        self.model = Choice::of(&opened, "model");
        self.thinking = Choice::of(&opened, "thought_level");
        self.mode = Choice::of(&opened, "mode");
        if let Some(mode) = &self.mode {
            self.modes = mode.values.iter().map(|(id, _)| id.clone()).collect();
            self.agent_mode = mode.current.clone();
        }
        // What the account offers, for a new conversation's choice.
        if !self.outdated.get() {
            let models = offered_models(&opened);
            let models_changed =
                save_models(&home, models, resumed_existing, self.process.as_ref());
            // Kept as told: a resumed or forked session may not tell it.
            let plan_changed = save_plan(&home, &opened, false, self.process.as_ref());
            save_auth_state(&home, method, "authenticated");
            if matches!(models_changed, Ok(true)) || plan_changed {
                (self.emit)(Event::ProviderModels);
            }
        }
        self.choose().await?;
        self.ready = true;
        if resumed_existing {
            self.poll_subagents();
        }
        Ok(())
    }

    fn signed_out(&mut self, home: &Path, method: &str) {
        if !self.outdated.get() && self.process.as_ref().is_some_and(Process::current) {
            forget_account(home);
            save_auth_state(home, method, "unauthenticated");
            (self.emit)(Event::ProviderModels);
        }
    }

    fn apply_choices(&mut self, model: Option<Choice>, thinking: Option<Choice>) {
        if model.is_none() && thinking.is_none() {
            return;
        }
        if let Some(model) = model {
            if self
                .model
                .as_ref()
                .is_none_or(|old| old.current != model.current)
            {
                self.thinking = None;
            }
            self.model = Some(model);
        }
        if !self.outdated.get()
            && let Some(model) = &self.model
            && let Some(home) = home(&self.start.settings)
        {
            let offered =
                offered_models_from_choices(&model.values, &model.current, thinking.as_ref());
            if matches!(
                save_models(&home, offered, true, self.process.as_ref()),
                Ok(true)
            ) {
                (self.emit)(Event::ProviderModels);
            }
        }
        if thinking.is_some() {
            self.thinking = thinking;
        }
    }

    fn report_choices(&mut self, model: bool, thinking: bool) {
        for (choice, field, event) in [
            (
                self.model.as_ref().filter(|_| model),
                &mut self.start.model,
                Event::Model as fn(String) -> Event,
            ),
            (
                self.thinking.as_ref().filter(|_| thinking),
                &mut self.start.thinking,
                Event::Thinking,
            ),
        ] {
            if let Some(choice) = choice
                && !choice.current.is_empty()
                && field.as_deref() != Some(&choice.current)
            {
                *field = Some(choice.current.clone());
                (self.emit)(event(choice.current.clone()));
            }
        }
    }

    async fn wait_for_levels(&mut self) -> io::Result<()> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        while self.thinking.is_none() {
            let Ok(line) = tokio::time::timeout_at(deadline, super::line(&mut self.process)).await
            else {
                break;
            };
            let line =
                line.ok_or_else(|| io::Error::other("Antigravity stopped while switching models"))?;
            self.read(&line).await?;
        }
        Ok(())
    }

    async fn choose(&mut self) -> io::Result<()> {
        for (kind, wanted) in [
            ("model", self.start.model.clone()),
            ("thought_level", self.start.thinking.clone()),
        ] {
            let choice = if kind == "model" {
                &self.model
            } else {
                &self.thinking
            };
            let (Some(choice), Some(value)) = (choice, wanted.filter(|value| !value.is_empty()))
            else {
                continue;
            };
            if choice.current == value || !choice.values.iter().any(|(id, _)| *id == value) {
                continue;
            }
            let mut selected = choice.clone();
            selected.current = value;
            self.choices_pending = true;
            let set = self
                .call(
                    "session/set_config_option",
                    json!({"sessionId":self.session,"configId":selected.id,"value":selected.current}),
                )
                .await?;
            match set {
                Ok(result) => {
                    let model = Choice::of(&result, "model");
                    let thinking = Choice::of(&result, "thought_level");
                    if kind == "model" {
                        self.apply_choices(model.or(Some(selected)), thinking);
                        if self.start.thinking.is_some() && self.thinking.is_none() {
                            self.wait_for_levels().await?;
                        }
                    } else {
                        self.apply_choices(model, thinking.or(Some(selected)));
                    }
                }
                Err((_, said)) => self.item(json!({"type":"notification",
                    "message":format!("Antigravity kept its choice: {said}")})),
            }
        }
        self.choices_pending = false;
        self.report_choices(true, true);
        self.set_mode().await
    }

    async fn set_mode(&mut self) -> io::Result<()> {
        if self.session.is_none() {
            return Ok(());
        }
        let wanted = agent_mode(&self.start.mode, &self.modes);
        if wanted == self.agent_mode || !self.modes.contains(&wanted) {
            return Ok(());
        }
        let params = match &self.mode {
            Some(option) => json!({"sessionId":self.session,"configId":option.id,"value":wanted}),
            None => json!({"sessionId":self.session,"modeId":wanted}),
        };
        let method = if self.mode.is_some() {
            "session/set_config_option"
        } else {
            "session/set_mode"
        };
        self.agent_mode = wanted;
        self.request(method, params, Sent::Other).await.map(drop)
    }

    fn begin(&mut self) {
        self.busy = true;
        self.detached = false;
        self.detached_idle = None;
        self.stopping = false;
        self.outcome = Outcome::Completed;
        self.message = None;
        self.pending_question_call = None;
        self.last_todo = None;
        self.pending_warning = None;
        (self.emit)(Event::Busy);
    }

    fn idle(&mut self) {
        if !self.busy {
            return;
        }
        self.resolve_pending_warning();
        self.busy = false;
        self.detached = false;
        self.detached_idle = None;
        self.spoke = false;
        self.stop_by = None;
        self.pending_question_call = None;
        for id in std::mem::take(&mut self.asks).into_keys() {
            (self.emit)(Event::Settled(id));
        }
        let outcome = std::mem::replace(&mut self.outcome, Outcome::Completed);
        let ended = match &outcome {
            Outcome::Completed => "completed",
            Outcome::Canceled => "canceled",
            Outcome::Failed { .. } => "failed",
        };
        self.settle_subagents(ended);
        if !matches!(outcome, Outcome::Completed) {
            self.call_order.clear();
            self.clear_background();
        }
        (self.emit)(Event::Idle(outcome));
        if self.restart {
            self.close();
        }
    }

    fn fail(&mut self, error: String) {
        self.close();
        self.busy = true;
        self.outcome = Outcome::failed(error);
        self.idle();
    }

    async fn stopped(&mut self) {
        let Some(process) = self.process.take() else {
            return;
        };
        let why = process.ended().await;
        self.close();
        if self.busy {
            self.outcome = if self.stopping {
                Outcome::Canceled
            } else if why.contains(LINK_MARK) {
                Outcome::failed_with(FailureKind::Auth, NOT_SIGNED_IN)
            } else {
                Outcome::failed(format!("Antigravity stopped ({why})"))
            };
            self.idle();
        }
    }

    /// `prompt` to the session: a turn of its own, or into the one
    /// underway (Antigravity ends that prompt and goes on with this).
    async fn prompt(&mut self, mut prompt: Value) -> io::Result<()> {
        self.open().await?;
        if let Some(prefix) = self.pending_context_prefix.take()
            && let Some(parts) = prompt.as_array_mut()
        {
            parts.insert(0, json!({"type": "text", "text": prefix}));
        }
        self.last_todo = None;
        self.detached = false;
        self.detached_idle = None;
        if !self.busy {
            // A model or thinking level chosen during the last turn.
            self.choose().await?;
            self.begin();
        }
        self.prompts += 1;
        if self.compaction.requested(&prompt) {
            self.item(super::compaction::manual());
        }
        let params = json!({"sessionId":self.session,"prompt":prompt});
        self.request("session/prompt", params, Sent::Prompt)
            .await
            .map(drop)
    }

    async fn command(&mut self, command: Command) -> io::Result<()> {
        match command {
            Command::KeepAlive => Ok(()),
            Command::Prompt { text, images, .. } => {
                // If a fallback `ask_question` card was waiting, a direct message settles it.
                let prompt_asks: Vec<String> = self
                    .asks
                    .iter()
                    .filter_map(|(id, ask)| {
                        matches!(ask, Ask::PromptQuestion { .. }).then(|| id.clone())
                    })
                    .collect();
                for id in prompt_asks {
                    self.asks.remove(&id);
                    (self.emit)(Event::Settled(id));
                }
                self.pending_question_call = None;
                // Words and pictures in the order they were written.
                let mut prompt = Vec::new();
                for piece in super::pieces(&text, &images) {
                    prompt.push(match piece {
                        super::Piece::Text(words) => json!({"type":"text","text":words}),
                        super::Piece::Image(image) => {
                            let (mime, _, data) = super::image(image)?;
                            json!({"type":"image","data":data,"mimeType":mime})
                        }
                    });
                }
                if prompt.is_empty() {
                    prompt.push(json!({"type":"text","text":text}));
                }
                self.prompt(json!(prompt)).await
            }
            Command::Interrupt => {
                if !self.busy {
                    return Ok(());
                }
                self.stopping = true;
                self.pending_question_call = None;
                for (id, ask) in std::mem::take(&mut self.asks) {
                    (self.emit)(Event::Settled(id));
                    match ask {
                        Ask::Permission { request, .. } => {
                            self.send(json!({"jsonrpc":"2.0","id":request,
                                "result":{"outcome":{"outcome":"cancelled"}}}))
                                .await?;
                        }
                        Ask::Elicitation { request, .. } | Ask::UrlElicitation { request } => {
                            self.send(json!({"jsonrpc":"2.0","id":request,
                                "result":{"action":"cancel"}}))
                                .await?;
                        }
                        Ask::PromptQuestion { .. } => {}
                    }
                }
                if self.prompts == 0 {
                    if self.detached {
                        let session = self.session.clone();
                        let _ = self
                            .send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}}))
                            .await;
                    }
                    self.outcome = Outcome::Canceled;
                    self.idle();
                    return Ok(());
                }
                let session = self.session.clone();
                self.stop_by = Some(Instant::now() + STOP_WAIT);
                self.send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}}))
                    .await
            }
            Command::Answer { id, response } => {
                let Some(ask) = self.asks.remove(&id) else {
                    return Ok(());
                };
                match ask {
                    Ask::Permission { request, options } => {
                        let options: Vec<&Value> =
                            options.as_array().into_iter().flatten().collect();
                        let picked = response["selectedActionId"].as_str();
                        // A question's answer is its option, picked by its id.
                        let asked = options
                            .iter()
                            .find(|option| {
                                option["optionId"].as_str() == picked && picked.is_some()
                            })
                            .and_then(|option| option["optionId"].as_str());
                        let chosen = match (asked, response["behavior"] == "allow") {
                            (Some(option), true) => Some(option),
                            (_, allowed) => {
                                let wanted = match (allowed, picked) {
                                    (false, _) => ["reject_once", "reject_always"],
                                    (true, Some("allow_always")) => ["allow_always", "allow_once"],
                                    (true, _) => ["allow_once", "allow_always"],
                                };
                                wanted
                                    .iter()
                                    .find_map(|kind| {
                                        options.iter().find(|option| option["kind"] == *kind)
                                    })
                                    .and_then(|option| option["optionId"].as_str())
                            }
                        };
                        let outcome = match chosen {
                            Some(option) => json!({"outcome":"selected","optionId":option}),
                            None => json!({"outcome":"cancelled"}),
                        };
                        (self.emit)(Event::Settled(id));
                        self.send(
                            json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}),
                        )
                        .await?;
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                        Ok(())
                    }
                    Ask::Elicitation { request, fields } => {
                        (self.emit)(Event::Settled(id));
                        let result = if response["behavior"] == "allow" {
                            let content = elicitation_content(&fields, &response);
                            json!({"action":"accept","content":content})
                        } else {
                            json!({"action":"cancel"})
                        };
                        self.send(json!({"jsonrpc":"2.0","id":request,"result":result}))
                            .await?;
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                        Ok(())
                    }
                    Ask::UrlElicitation { request } => {
                        (self.emit)(Event::Settled(id));
                        let action = if response["behavior"] == "allow" {
                            "accept"
                        } else if response["selectedActionId"].as_str() == Some("decline") {
                            "decline"
                        } else {
                            "cancel"
                        };
                        self.send(json!({"jsonrpc":"2.0","id":request,"result":{"action":action}}))
                            .await?;
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                        Ok(())
                    }
                    Ask::PromptQuestion { questions } => {
                        (self.emit)(Event::Settled(id));
                        self.pending_question_call = None;
                        if response["autoResolved"] == true {
                            return self
                                .prompt(json!([{"type":"text","text":super::UNANSWERED}]))
                                .await;
                        }
                        if response["behavior"] != "allow" {
                            self.idle();
                            return Ok(());
                        }
                        let reply = format_question_reply(&questions, &response);
                        if reply.trim().is_empty() {
                            self.idle();
                            return Ok(());
                        }
                        self.prompt(json!([{"type":"text","text":reply}])).await
                    }
                }
            }
            Command::Mode(mode) => {
                self.start.sync_mode(&mode);
                (self.emit)(Event::Mode(mode));
                if self.process.is_some() {
                    self.set_mode().await?;
                }
                Ok(())
            }
            Command::Model(model) => {
                self.start.model = model;
                self.choices_pending = true;
                if self.process.is_some() && !self.busy {
                    self.choose().await?;
                }
                Ok(())
            }
            Command::Thinking(thinking) => {
                self.start.thinking = thinking;
                self.choices_pending = true;
                if self.process.is_some() && !self.busy {
                    self.choose().await?;
                }
                Ok(())
            }
            Command::StopTask(_) => Ok(()),
            Command::Rewind { .. } => {
                (self.emit)(Event::Rewound(Err(
                    "Antigravity cannot go back in a conversation from here".into(),
                )));
                Ok(())
            }
        }
    }

    async fn read(&mut self, line: &str) -> io::Result<()> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            // A sign-in link said to the terminal: the session is not
            // signed in (the link is never shown or opened).
            if line.contains("https://accounts.google.com/") {
                return Err(io::Error::other(NOT_SIGNED_IN));
            }
            return Ok(());
        };
        let params = &message["params"];
        match (message["method"].as_str(), message["id"].is_null()) {
            (Some(method), false) => self.asked(method, &message["id"], params).await,
            (Some("session/update"), true) => {
                self.update(&params["update"]);
                Ok(())
            }
            (Some(_), true) => Ok(()),
            (None, _) => {
                let Some(sent) = message["id"].as_u64().and_then(|id| self.sent.remove(&id)) else {
                    return Ok(());
                };
                let Sent::Prompt = sent else { return Ok(()) };
                self.prompts = self.prompts.saturating_sub(1);
                let error = message["error"]["message"].as_str();
                let code = message["error"]["code"].as_i64().unwrap_or_default();
                match (error, message["result"]["stopReason"].as_str()) {
                    (Some(error), _) if needs_sign_in(code, error) => {
                        self.outcome = Outcome::failed_with(FailureKind::Auth, NOT_SIGNED_IN);
                    }
                    (Some(error), _) => self.outcome = Outcome::failed(error),
                    (None, Some("cancelled")) => self.outcome = Outcome::Canceled,
                    (None, Some("refusal")) => {
                        self.outcome = Outcome::failed_with(
                            FailureKind::RateLimited,
                            "Antigravity did not go on: the account's quota may be used up",
                        );
                    }
                    _ if self.stopping => self.outcome = Outcome::Canceled,
                    _ => {}
                }
                // A prompt sent into this turn is still underway.
                if self.prompts == 0 {
                    self.resolve_pending_warning();
                    if !self.stopping && matches!(self.outcome, Outcome::Completed) {
                        // Any execute/schedule call still open outlives this prompt
                        // (e.g. a daemon dev server or scheduled timer): surface it
                        // in background work and keep the process alive.
                        self.promote_running_background(true);
                    }
                    // Fallback: if `agy acp` ended the turn with an unfinished
                    // `ask_question` call (without sending `elicitation/create`),
                    // surface the interactive question card so the user can pick
                    // options and submit.
                    if !self.stopping
                        && matches!(self.outcome, Outcome::Completed)
                        && self.asks.is_empty()
                        && let Some(call_id) = self.pending_question_call.clone()
                        && let Some(call) = self.calls.get(&call_id)
                        && is_ask_question(call)
                    {
                        let (questions, meta) = ask_question_items(call);
                        if !meta.is_empty() {
                            let asked = crate::state::id();
                            let mut payload = json!({
                                "id": asked,
                                "provider": "antigravity",
                                "name": "ask_question",
                                "kind": "question",
                                "title": "Question",
                                "input": {"questions": questions},
                                "detail": Value::Null,
                                "actions": []
                            });
                            // Its turn is over already: unanswered, it is
                            // told to go on, outside plan mode.
                            if self.start.mode != "plan" {
                                payload["autoResolveAt"] = json!(super::auto_resolve_at());
                            }
                            (self.emit)(Event::Asked(payload));
                            self.asks
                                .insert(asked, Ask::PromptQuestion { questions: meta });
                            return Ok(());
                        }
                    }
                    self.idle();
                }
                Ok(())
            }
        }
    }

    /// A request of Antigravity's: an ACP form elicitation (`elicitation/create`),
    /// a permission (`session/request_permission`, answered here as the mode
    /// says, else shown), or a question (its `interaction_` calls, shown
    /// with their options); anything else is refused, so it does not wait.
    async fn asked(&mut self, method: &str, request: &Value, params: &Value) -> io::Result<()> {
        if method == "elicitation/create" {
            match params["mode"].as_str() {
                Some("form") => {
                    self.wake_if_detached();
                    self.detached_idle = None;
                    let (title, questions, fields) = elicitation_form(params);
                    let asked = crate::state::id();
                    let mut payload = json!({
                        "id": asked,
                        "provider": "antigravity",
                        "name": "ask_question",
                        "kind": "question",
                        "title": title,
                        "input": {"questions": questions},
                        "detail": Value::Null,
                        "actions": []
                    });
                    // Outside plan mode it goes on unanswered after a while
                    // (cancelled, as a dismissed form is), as Codex's do.
                    if self.start.mode != "plan" {
                        payload["autoResolveAt"] = json!(super::auto_resolve_at());
                    }
                    (self.emit)(Event::Asked(payload));
                    self.asks.insert(
                        asked,
                        Ask::Elicitation {
                            request: request.clone(),
                            fields,
                        },
                    );
                    return Ok(());
                }
                Some("url") => {
                    let Some(url) = params["url"]
                        .as_str()
                        .map(str::trim)
                        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
                    else {
                        return self
                            .send(json!({"jsonrpc":"2.0","id":request,
                                "error":{"code":-32602,"message":"URL elicitation requires an http or https URL"}}))
                            .await;
                    };
                    self.wake_if_detached();
                    self.detached_idle = None;
                    let message = params["message"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Complete this step in your browser, then continue.");
                    let title = params["title"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Authorization required");
                    let asked = crate::state::id();
                    (self.emit)(Event::Asked(json!({
                        "id": asked,
                        "provider": "antigravity",
                        "name": "elicitation_url",
                        "kind": "url",
                        "title": title,
                        "description": message,
                        "input": {
                            "url": url,
                            "message": message,
                            "elicitationId": params["elicitationId"],
                        },
                        "detail": {"type": "fetch", "url": url},
                        "actions": [
                            {"id": "accept", "label": "I've completed it", "behavior": "allow"},
                            {"id": "decline", "label": "Decline", "behavior": "deny"}
                        ]
                    })));
                    self.asks.insert(
                        asked,
                        Ask::UrlElicitation {
                            request: request.clone(),
                        },
                    );
                    return Ok(());
                }
                _ => {
                    return self
                        .send(json!({"jsonrpc":"2.0","id":request,
                            "error":{"code":-32602,"message":"Only form and url elicitation are supported"}}))
                        .await;
                }
            }
        }
        if method != "session/request_permission" {
            return self
                .send(json!({"jsonrpc":"2.0","id":request,
                    "error":{"code":-32601,"message":"Not supported by this host"}}))
                .await;
        }
        self.wake_if_detached();
        let call = &params["toolCall"];
        let id = call["toolCallId"].as_str().unwrap_or_default();
        let child_label = forwarded_child_tool_session_id(id, self.session.as_deref())
            .map(str::to_owned)
            .and_then(|child_cid| {
                self.note_forwarded_child_activity(&child_cid);
                self.conv_to_subagent
                    .get(&child_cid)
                    .and_then(|sub_id| self.subagents.get(sub_id))
                    .map(|sub| sub.title.clone())
            });
        let mut known = self
            .calls
            .get(id)
            .or_else(|| self.child_calls.get(id))
            .cloned()
            .unwrap_or_else(|| json!({}));
        if let (Some(known), Some(update)) = (known.as_object_mut(), call.as_object()) {
            for (key, value) in update {
                if !value.is_null() {
                    known.insert(key.clone(), value.clone());
                }
            }
        }
        let options = params["options"].clone();
        let question = id.starts_with("interaction_") || is_ask_question(&known);
        let shown = row(id, &known);
        if !question {
            match super::policy::evaluate_acp(&self.start, &known, &shown, false) {
                super::policy::Decision::Allow => {
                    let pick = ["allow_once", "allow_always"].iter().find_map(|kind| {
                        options
                            .as_array()?
                            .iter()
                            .find(|option| option["kind"] == *kind)?["optionId"]
                            .as_str()
                    });
                    let outcome = match pick {
                        Some(option) => json!({"outcome":"selected","optionId":option}),
                        None => json!({"outcome":"cancelled"}),
                    };
                    return self
                        .send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                        .await;
                }
                super::policy::Decision::Deny { message } => {
                    (self.emit)(Event::PolicyDenied {
                        tool: shown["name"]
                            .as_str()
                            .or_else(|| known["title"].as_str())
                            .unwrap_or("unknown")
                            .to_owned(),
                        reason: "policy_denied".to_owned(),
                        message,
                    });
                    let pick = ["reject_once", "reject_always"].iter().find_map(|kind| {
                        options
                            .as_array()?
                            .iter()
                            .find(|option| option["kind"] == *kind)?["optionId"]
                            .as_str()
                    });
                    let outcome = match pick {
                        Some(option) => json!({"outcome":"selected","optionId":option}),
                        None => json!({"outcome":"cancelled"}),
                    };
                    return self
                        .send(json!({"jsonrpc":"2.0","id":request,"result":{"outcome":outcome}}))
                        .await;
                }
                super::policy::Decision::Ask => {}
            }
        }
        self.detached_idle = None;
        let input = &known["rawInput"];
        let asked = crate::state::id();
        // What Antigravity warns of with its options.
        let warning = options
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|option| option["_meta"]["agy.security.warning"].as_str())
            .map(str::to_owned);
        let actions: Vec<Value> = if question {
            options
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    let id = option["optionId"].as_str()?;
                    Some(json!({"id":id,"label":option["name"].as_str().unwrap_or(id),"behavior":"allow"}))
                })
                .collect()
        } else {
            let always = options
                .as_array()
                .into_iter()
                .flatten()
                .any(|option| option["kind"] == "allow_always");
            let mut actions = vec![json!({"id":"allow","label":"Allow","behavior":"allow"})];
            if always {
                actions
                    .push(json!({"id":"allow_always","label":"Always allow","behavior":"allow"}));
            }
            actions.push(json!({"id":"deny","label":"Deny","behavior":"deny"}));
            actions
        };
        let mut description = known["title"].as_str().unwrap_or_default().to_owned();
        if let Some(label) = child_label.as_deref().filter(|s| !s.is_empty())
            && !description.starts_with(&format!("[{label}]"))
        {
            description = if description.is_empty() {
                format!("[{label}]")
            } else {
                format!("[{label}] {description}")
            };
        }
        if let Some(warn) = warning.as_deref() {
            description = format!("{description}\n\n⚠ {warn}");
        }
        let mut payload = json!({"id":asked,"provider":"antigravity","name":shown["name"],
            "kind":if question { "question" } else { "tool" },
            "input":if input.is_object() && !question { input.clone() } else { json!({"description":description}) },
            "detail":shown["detail"],"actions":actions});
        if let Some(warn) = warning {
            payload["warning"] = json!(warn);
        }
        (self.emit)(Event::Asked(payload));
        self.asks.insert(
            asked,
            Ask::Permission {
                request: request.clone(),
                options,
            },
        );
        Ok(())
    }

    fn update(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk") => {
                let message = update["messageId"].as_str().map(str::to_owned);
                if message.is_some() && message != self.message {
                    self.flush_pending_warning();
                    self.fresh = true;
                    self.message = message;
                }
                if let Some(text) = update["content"]["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                {
                    self.wake_if_detached();
                    // A reply chunk arriving while an execute/schedule call is still
                    // `in_progress` means that call was moved to the background and
                    // unblocked the planner (e.g. `run_command` past `WaitMsBeforeAsync`).
                    self.promote_running_background(false);
                    if let Some(buf) = self.pending_warning.as_mut() {
                        buf.push_str(text);
                        if buf.contains('\n') || buf.chars().count() > 300 {
                            self.flush_pending_warning();
                        }
                    } else if ((self.fresh || !self.spoke)
                        && text.trim_start().starts_with('⚠')
                        && !text.contains('\n')
                        && text.chars().count() <= 300)
                        || super::synthetic_network_warning(text).is_some()
                    {
                        self.pending_warning = Some(text.to_owned());
                    } else {
                        self.reply(text);
                    }
                    self.schedule_detached_idle(DETACHED_QUIET);
                }
            }
            Some("agent_thought_chunk") => {
                let Some(text) = update["content"]["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                else {
                    return;
                };
                self.flush_pending_warning();
                self.wake_if_detached();
                self.promote_running_background(false);
                self.fresh = true;
                self.item(json!({"type":"reasoning","text":text}));
                self.schedule_detached_idle(DETACHED_TOOL_WAIT);
            }
            Some(kind @ ("tool_call" | "tool_call_update")) => {
                let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
                    return;
                };
                // `agy acp` forwards child subagent / swarm worker tool calls onto the root
                // stream as `<childConversationId>:<toolCallId>`. Their own `transcript.jsonl`
                // projects their full work into the subagent view, so keep the parent timeline
                // clean while still tracking open child calls for permission prompts and wakeups.
                if let Some(child_cid) =
                    forwarded_child_tool_session_id(&id, self.session.as_deref())
                {
                    let child_cid = child_cid.to_owned();
                    let entry = self
                        .child_calls
                        .entry(id.clone())
                        .or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *entry = json!({});
                    }
                    if let (Some(map), Some(upd)) = (entry.as_object_mut(), update.as_object()) {
                        for (key, value) in upd {
                            if !value.is_null() && key != "sessionUpdate" {
                                map.insert(key.clone(), value.clone());
                            }
                        }
                    }
                    if is_terminal_call_status(entry["status"].as_str()) {
                        self.child_calls.remove(&id);
                    }
                    self.note_forwarded_child_activity(&child_cid);
                    return;
                }
                self.flush_pending_warning();
                let is_new = kind == "tool_call" && !self.calls.contains_key(&id);
                if is_new {
                    self.wake_if_detached();
                }
                let done = {
                    let call = self.calls.entry(id.clone()).or_insert_with(|| json!({}));
                    if kind == "tool_call" {
                        *call = json!({});
                    }
                    if let (Some(call), Some(update)) = (call.as_object_mut(), update.as_object()) {
                        for (key, value) in update {
                            if !value.is_null() && key != "sessionUpdate" {
                                call.insert(key.clone(), value.clone());
                            }
                        }
                    }
                    is_terminal_call_status(call["status"].as_str())
                };
                let call_snapshot = if done {
                    self.calls.remove(&id).unwrap_or(Value::Null)
                } else {
                    self.calls[&id].clone()
                };
                let title = call_snapshot["title"].as_str().unwrap_or_default();
                if done {
                    self.call_order.retain(|existing| existing != &id);
                    self.untrack_background(&id);
                } else {
                    if !title.ends_with("update_steps")
                        && !self.call_order.iter().any(|existing| existing == &id)
                    {
                        self.call_order.push(id.clone());
                    }
                    if self.background.iter().any(|existing| existing == &id) {
                        self.emit_background();
                    } else if is_daemon_execute(&call_snapshot)
                        || is_schedule_call(&call_snapshot)
                        || call_mentions_background_task(&call_snapshot)
                    {
                        self.track_background(&id);
                    }
                }
                if self.detached {
                    if done {
                        self.schedule_detached_idle(DETACHED_TOOL_WAIT);
                    } else if !title.ends_with("update_steps") {
                        self.detached_idle = None;
                    }
                }
                if title.ends_with("update_steps") {
                    if let Some(steps) = call_snapshot["rawInput"]["steps"].as_array() {
                        let items: Vec<_> = steps
                            .iter()
                            .map(|step| todo_item(&step["title"], step["status"].as_str()))
                            .collect();
                        self.todo(items);
                    }
                    return;
                }
                if is_ask_question(&call_snapshot) {
                    if done {
                        if self.pending_question_call.as_deref() == Some(id.as_str()) {
                            self.pending_question_call = None;
                        }
                    } else {
                        self.pending_question_call = Some(id.clone());
                    }
                    let summary = call_snapshot["rawInput"]["questions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|q| q["question"].as_str().map(str::trim))
                        .filter(|q| !q.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let status = match call_snapshot["status"].as_str() {
                        Some("completed") => "completed",
                        Some("failed") => "failed",
                        Some("cancelled" | "canceled") => "canceled",
                        _ => "running",
                    };
                    let shown = super::tool(
                        &id,
                        "Ask question",
                        status,
                        json!({"type":"plain_text","text":summary}),
                        None,
                    );
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_invoke_subagent_call(&call_snapshot) {
                    let shown = self.handle_invoke_subagent(&id, &call_snapshot);
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_swarm_call(&call_snapshot) {
                    let shown = self.handle_swarm(&id, &call_snapshot);
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_post_message_call(&call_snapshot) {
                    let shown = self.handle_swarm_board_tool(&id, &call_snapshot, "post_message");
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_read_board_call(&call_snapshot) {
                    let shown = self.handle_swarm_board_tool(&id, &call_snapshot, "read_board");
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_swarm_wait_call(&call_snapshot) {
                    let shown = self.handle_swarm_board_tool(&id, &call_snapshot, "swarm_wait");
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_run_workflow_call(&call_snapshot) {
                    let shown = handle_run_workflow(&id, &call_snapshot);
                    self.fresh = true;
                    self.item(shown);
                    return;
                }
                if is_manage_subagents_call(&call_snapshot) {
                    self.handle_manage_subagents(&call_snapshot);
                } else if is_send_message_call(&call_snapshot) {
                    self.handle_send_message(&call_snapshot);
                }
                let shown = row(&id, &call_snapshot);
                self.fresh = true;
                self.item(shown);
            }
            Some("available_commands_update") => {
                if let Some(list) = acp_commands(update, "antigravity") {
                    self.compaction.set(&list);
                    (self.emit)(Event::SessionCommands(Some(list)));
                }
            }
            Some("compaction_update" | "compaction_summary_chunk") if self.ready => {
                if let Some(item) = self.compaction.update(update) {
                    self.item(item);
                }
            }
            Some("plan") => {
                let items: Vec<_> = update["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| todo_item(&entry["content"], entry["status"].as_str()))
                    .collect();
                self.todo(items);
            }
            Some("current_mode_update") => {
                if let Some(mode) = update["currentModeId"].as_str() {
                    self.agent_mode = mode.to_owned();
                    if self.ready
                        && self.start.access_policy != super::AccessPolicy::ReadOnly
                        && let Some(next) =
                            host_mode_for_agent_update(&self.start.mode, mode, &self.modes)
                    {
                        self.start.sync_mode(&next);
                        (self.emit)(Event::Mode(next));
                    }
                }
            }
            Some("config_option_update") => {
                let model = Choice::of(update, "model");
                let thinking = Choice::of(update, "thought_level");
                if model.is_some() || thinking.is_some() {
                    let changed = (model.is_some(), thinking.is_some());
                    self.apply_choices(model, thinking);
                    if self.ready && !self.choices_pending {
                        self.report_choices(changed.0, changed.1);
                    }
                }
                if let Some(mode) = Choice::of(update, "mode") {
                    self.modes = mode.values.iter().map(|(id, _)| id.clone()).collect();
                    let current = mode.current.clone();
                    self.agent_mode = current.clone();
                    self.mode = Some(mode);
                    if self.ready
                        && self.start.access_policy != super::AccessPolicy::ReadOnly
                        && let Some(next) =
                            host_mode_for_agent_update(&self.start.mode, &current, &self.modes)
                    {
                        self.start.sync_mode(&next);
                        (self.emit)(Event::Mode(next));
                    }
                }
            }
            Some("session_info_update") => {
                if let Some(title) = update["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    (self.emit)(Event::Title(title.to_owned()));
                }
            }
            Some("usage_update") => {
                (self.emit)(Event::Usage(
                    json!({"contextWindowUsedTokens":update["used"],"contextWindowMaxTokens":update["size"]}),
                ));
                self.schedule_detached_idle(DETACHED_SETTLE);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sign_in_link_is_google_s_coming_back_to_this_host() {
        let link = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=x&state=s%201x&redirect_uri=http%3A%2F%2F127.0.0.1%3A47123%2F&scope=a+b";
        assert_eq!(sign_in_link(link), None, "a state with a space");
        let link = link.replace("s%201x", "s1");
        let pending = sign_in_link(&link).unwrap();
        assert_eq!(
            pending,
            Pending::Loopback {
                redirect: "http://127.0.0.1:47123/".into(),
                state: "s1".into()
            }
        );
        for wrong in [
            link.replace("accounts.google.com", "accounts.example.com"),
            link.replace("accounts.google.com", "u@accounts.google.com"),
            link.replace("response_type=code", "response_type=token"),
            link.replace("127.0.0.1%3A47123", "evil.example%3A47123"),
            link.replace("47123", "80"),
            format!("{link}&state=s2"),
            format!("{link}#x"),
        ] {
            assert_eq!(sign_in_link(&wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_code_sign_in_link_matches_agy_login_and_accepts_code_or_url() {
        let link = "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=login-state";
        let pending = code_sign_in_link(link).unwrap();
        assert_eq!(
            pending,
            Pending::Code {
                redirect: "https://antigravity.google/oauth-callback".into(),
                state: "login-state".into(),
            }
        );
        assert_eq!(sign_in_link(link), None, "code link is not loopback");
        for wrong in [
            link.replace("antigravity.google", "antigravity.google.example.invalid"),
            link.replace("/o/oauth2/auth", "/o/oauth2/v2/auth"),
            link.replace("accounts.google.com", "user@accounts.google.com"),
            format!("{link}#frag"),
        ] {
            assert_eq!(code_sign_in_link(&wrong), None, "{wrong}");
        }
        let page = "https://antigravity.google/oauth-callback?state=login-state&code=4%2F0Ab-c";
        assert_eq!(
            reply_for(&pending, " 4/0Ab-code_1.x~ "),
            Ok("4/0Ab-code_1.x~".to_owned())
        );
        assert_eq!(reply_for(&pending, page), Ok(page.to_owned()));
        for invalid in [
            "",
            "4/0Ab code",
            "4/0Ab\nsecond line",
            &page.replace("login-state", "other-state"),
            &page.replace("antigravity.google", "evil.example"),
            &page.replace("&code=4%2F0Ab-c", ""),
            &format!("{page}&code=again"),
        ] {
            assert!(reply_for(&pending, invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn a_pasted_reply_is_this_sign_in_s() {
        let pending = Pending::Loopback {
            redirect: "http://127.0.0.1:47123/".into(),
            state: "s1".into(),
        };
        let reply = "http://127.0.0.1:47123/?state=s1&code=4%2F0abc&scope=x&iss=https%3A%2F%2Faccounts.google.com";
        assert_eq!(
            reply_for(&pending, &format!(" {reply} ")),
            Ok(reply.to_owned())
        );
        assert!(
            reply_for(
                &pending,
                "http://127.0.0.1:47123/?state=s1&error=access_denied"
            )
            .is_ok()
        );
        for wrong in [
            "http://127.0.0.1:47123/?state=s2&code=c",
            "http://127.0.0.1:47124/?state=s1&code=c",
            "http://127.0.0.1:47123/x?state=s1&code=c",
            "http://127.0.0.1:47123/?state=s1",
            "http://127.0.0.1:47123/?state=s1&code=c&error=e",
            "http://127.0.0.1:47123/?state=s1&code=c&iss=https%3A%2F%2Fevil.example",
            "http://127.0.0.1:47123/?state=s1&code=c&iss=https%3A%2F%2Faccounts.google.com&iss=https%3A%2F%2Faccounts.google.com",
            "https://example.com/?state=s1&code=c",
        ] {
            assert!(reply_for(&pending, wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn only_versions_from_1_5_1_below_2_are_driven() {
        for version in ["1.5.1", "1.5.14", "agy_acp_server_1.6.0", "1.9.0-rc1"] {
            assert!(supported(version), "{version}");
        }
        for version in ["1.5.0", "1.4.9", "2.0.0", "", "unknown"] {
            assert!(!supported(version), "{version}");
        }
    }

    #[test]
    fn the_sign_in_is_named_by_the_settings_else_by_the_key_they_give() {
        assert_eq!(method(&json!({})), "oauth-personal");
        assert_eq!(
            method(&json!({"env":{"GEMINI_API_KEY":"k"}})),
            "gemini-api-key"
        );
        assert_eq!(
            method(&json!({"env":{"GOOGLE_API_KEY":"k"}})),
            "agent-platform"
        );
        assert_eq!(
            method(&json!({"authMethod":"oauth-business","env":{"GEMINI_API_KEY":"k"}})),
            "oauth-business"
        );
        assert_eq!(method(&json!({"authMethod":"made-up"})), "oauth-personal");
    }

    #[test]
    fn its_settings_say_how_it_signs_in_and_never_a_credential() {
        let said = profile_settings(
            &json!({"env":{"GEMINI_API_KEY":"secret"},"gcp":{"project":"p","location":"l"}}),
            "gemini-api-key",
        );
        assert_eq!(
            said,
            json!({"auth":{"type":"gemini-api-key"},"gcp":{"project":"p","location":"l"}})
        );
        assert!(!said.to_string().contains("secret"));
    }

    #[test]
    fn oauth_personal_sets_ssh_connection_and_disables_auto_update() {
        let personal = environment(
            Path::new("/h"),
            Path::new("/h/runs/1"),
            Path::new("/h/browser"),
            "oauth-personal",
        );
        fn get<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
            env.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
        }
        assert_eq!(get(&personal, "GEMINI_HOME"), Some("/h"));
        assert_eq!(get(&personal, "AGY_ACP_FORCE_FILE_STORAGE"), Some("1"));
        assert_eq!(
            get(&personal, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
            Some("1")
        );
        assert_eq!(get(&personal, "AGY_CLI_DISABLE_AUTO_UPDATE"), Some("true"));
        assert_eq!(get(&personal, "TMPDIR"), Some("/h/runs/1"));
        assert_eq!(get(&personal, "BROWSER"), Some("/h/browser"));
        assert!(get(&personal, "SSH_CONNECTION").is_some());

        // Only `oauth-personal` has `--login` and forces per-profile file storage.
        for other in ["oauth-business", "gemini-api-key", "agent-platform"] {
            let env = environment(
                Path::new("/h"),
                Path::new("/h/runs/1"),
                Path::new("/h/browser"),
                other,
            );
            assert_eq!(get(&env, "SSH_CONNECTION"), None, "{other}");
            assert_eq!(
                get(&env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
                None,
                "{other}"
            );
            assert_eq!(
                get(&env, "AGY_CLI_DISABLE_AUTO_UPDATE"),
                Some("true"),
                "{other}"
            );
        }
    }

    #[test]
    fn sanitized_settings_keeps_only_the_active_methods_credential() {
        let raw = json!({
            "env": {
                "GEMINI_HOME": "/h",
                "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "0",
                "GEMINI_API_KEY": "g-key",
                "GOOGLE_API_KEY": "v-key",
                "CUSTOM": "keep"
            }
        });
        assert_eq!(
            sanitized_settings(&raw, "oauth-personal")["env"],
            json!({"CUSTOM": "keep"})
        );
        assert_eq!(
            sanitized_settings(&raw, "gemini-api-key")["env"],
            json!({"GEMINI_API_KEY": "g-key", "CUSTOM": "keep"})
        );
        assert_eq!(
            sanitized_settings(&raw, "agent-platform")["env"],
            json!({"GOOGLE_API_KEY": "v-key", "CUSTOM": "keep"})
        );
    }

    #[test]
    fn auth_status_tracks_verified_unchecked_and_signed_out_per_method() {
        let dir = tempfile::tempdir().unwrap();
        let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
        let initial = auth_status(&settings);
        assert_eq!(
            (&initial["loggedIn"], &initial["authStatus"]),
            (&json!(false), &json!("unknown"))
        );
        let app = dir.path().join(APP_DATA);
        std::fs::create_dir_all(&app).unwrap();
        // Token files (both 1.5 and legacy) count as authenticated.
        std::fs::write(app.join("antigravity-oauth-token"), "{}").unwrap();
        assert_eq!(auth_status(&settings)["authStatus"], "authenticated");
        std::fs::remove_file(app.join("antigravity-oauth-token")).unwrap();
        std::fs::write(app.join("acp_token.json"), "{}").unwrap();
        assert_eq!(auth_status(&settings)["authStatus"], "authenticated");
        std::fs::remove_file(app.join("acp_token.json")).unwrap();
        // Empty token files do not count as authenticated.
        std::fs::write(app.join("antigravity-oauth-token"), "").unwrap();
        assert_eq!(auth_status(&settings)["authStatus"], "unknown");
        std::fs::remove_file(app.join("antigravity-oauth-token")).unwrap();
        // Legacy Keychain-era `oauth-personal` marker with no local token file
        // requires signing in again into isolated file storage.
        save_auth_state(dir.path(), "oauth-personal", "authenticated");
        assert_eq!(
            (
                &auth_status(&settings)["loggedIn"],
                &auth_status(&settings)["authStatus"]
            ),
            (&json!(false), &json!("unauthenticated"))
        );
        // Explicit sign-out wins even when a stale token file exists.
        std::fs::write(app.join("antigravity-oauth-token"), "{}").unwrap();
        save_auth_state(dir.path(), "oauth-personal", "unauthenticated");
        assert_eq!(
            (
                &auth_status(&settings)["loggedIn"],
                &auth_status(&settings)["authStatus"]
            ),
            (&json!(false), &json!("unauthenticated"))
        );
        std::fs::remove_file(app.join("antigravity-oauth-token")).unwrap();
        // `oauth-business` may store credentials in the OS keyring without a local token file.
        let business = json!({"authMethod":"oauth-business","env":{"GEMINI_HOME":dir.path()}});
        assert_eq!(auth_status(&business)["authStatus"], "unknown");
        save_auth_state(dir.path(), "oauth-business", "authenticated");
        assert_eq!(
            (
                &auth_status(&business)["loggedIn"],
                &auth_status(&business)["authStatus"]
            ),
            (&json!(true), &json!("authenticated"))
        );
        save_auth_state(dir.path(), "oauth-business", "unauthenticated");
        assert_eq!(
            (
                &auth_status(&business)["loggedIn"],
                &auth_status(&business)["authStatus"]
            ),
            (&json!(false), &json!("unauthenticated"))
        );
        // Switching authMethod ignores another method's marker.
        let key_missing = json!({"authMethod":"gemini-api-key","env":{"GEMINI_HOME":dir.path()}});
        assert_eq!(auth_status(&key_missing)["authStatus"], "unauthenticated");
        let key_present = json!({"authMethod":"gemini-api-key","env":{"GEMINI_HOME":dir.path(),"GEMINI_API_KEY":"k"}});
        assert_eq!(auth_status(&key_present)["authStatus"], "unknown");
        save_auth_state(dir.path(), "gemini-api-key", "authenticated");
        assert_eq!(auth_status(&key_present)["authStatus"], "authenticated");
    }

    #[cfg(unix)]
    #[test]
    fn global_gemini_rules_and_skills_link_into_profile_without_replacing_own() {
        let root = tempfile::tempdir().unwrap();
        let user_gemini = root.path().join("home/.gemini");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(user_gemini.join("config/skills/review")).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(user_gemini.join("AGENTS.md"), "global").unwrap();
        std::fs::write(user_gemini.join("GEMINI.md"), "global-g").unwrap();
        std::fs::write(user_gemini.join("config/skills.json"), "{}").unwrap();
        // Profile owns its own GEMINI.md; empty skills placeholder is replaced.
        std::fs::write(profile.join("GEMINI.md"), "own").unwrap();
        std::fs::create_dir_all(profile.join("config/skills")).unwrap();

        link_user_config(&profile, &user_gemini);
        assert_eq!(
            std::fs::read_link(profile.join("AGENTS.md")).unwrap(),
            user_gemini.join("AGENTS.md")
        );
        assert_eq!(
            std::fs::read_to_string(profile.join("GEMINI.md")).unwrap(),
            "own"
        );
        assert_eq!(
            std::fs::read_link(profile.join("config/skills")).unwrap(),
            user_gemini.join("config/skills")
        );
        assert_eq!(
            std::fs::read_link(profile.join("config/skills.json")).unwrap(),
            user_gemini.join("config/skills.json")
        );
        // Removing target cleans up the dangling symlink on next prepare.
        std::fs::remove_file(user_gemini.join("AGENTS.md")).unwrap();
        link_user_config(&profile, &user_gemini);
        assert!(profile.join("AGENTS.md").symlink_metadata().is_err());
    }

    #[test]
    fn a_mode_it_lacks_is_its_default() {
        let offered = ["default".to_owned(), "plan".to_owned()];
        assert_eq!(agent_mode("plan", &offered), "plan");
        assert_eq!(agent_mode("auto", &offered), "default");
        assert_eq!(agent_mode("bypassPermissions", &offered), "default");
        assert_eq!(agent_mode("plan", &["architect".to_owned()]), "architect");
    }

    #[test]
    fn what_is_answered_here_is_what_the_mode_lets_through() {
        let read = json!({"kind":"read"});
        let edit_in = json!({"kind":"edit","locations":[{"path":"/w/a.rs"}]});
        let edit_extra = json!({"kind":"edit","locations":[{"path":"/extra/b.rs"}]});
        let edit_out = json!({"kind":"edit","locations":[{"path":"/etc/hosts"}]});
        let sneaking = json!({"kind":"edit","locations":[{"path":"/w/../etc/hosts"}]});
        let command = json!({"kind":"execute"});
        let extra = vec!["/extra".to_owned()];
        assert!(answered("default", &read, "/w", &[]));
        assert!(!answered("default", &edit_in, "/w", &[]));
        assert!(answered("acceptEdits", &edit_in, "/w", &[]));
        assert!(!answered("acceptEdits", &edit_extra, "/w", &[]));
        assert!(answered("acceptEdits", &edit_extra, "/w", &extra));
        assert!(!answered("acceptEdits", &edit_out, "/w", &extra));
        assert!(!answered("acceptEdits", &sneaking, "/w", &extra));
        assert!(!answered("acceptEdits", &command, "/w", &[]));
        assert!(answered("bypassPermissions", &command, "/w", &[]));
        assert!(!answered("auto", &command, "/w", &[]));
    }

    #[test]
    fn the_models_are_the_session_s_model_option_with_its_thinking_levels() {
        let opened = json!({"configOptions":[
            {"id":"model","category":"model","type":"select","currentValue":"gemini-3-pro",
             "options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"},{"value":"claude-sonnet","name":"Claude Sonnet"}]},
            {"id":"effort","category":"thought_level","type":"select","currentValue":"high",
             "options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]}]});
        let models = offered_models(&opened);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0]["isDefault"], true);
        assert_eq!(models[1]["label"], "Claude Sonnet");
        assert_eq!(models[0]["thinkingOptions"][1]["id"], "high");
        assert!(models[1]["thinkingOptions"].is_null());
        assert_eq!(models[0]["defaultThinkingOptionId"], "high");
        let listed = json!({"models":{"currentModelId":"m2","availableModels":[{"modelId":"m1","name":"One"},{"modelId":"m2"}]}});
        let models = offered_models(&listed);
        assert_eq!(
            (models[1]["id"].as_str(), models[1]["isDefault"].as_bool()),
            (Some("m2"), Some(true))
        );
    }

    fn test_agent(emit: Emit) -> Antigravity {
        // Point at a unique non-existent temp path so unit tests never read or
        // overwrite the developer's real `~/.aries/providers/antigravity/default`.
        let isolated = std::env::temp_dir().join(format!(
            "aries-antigravity-test-unused-{}",
            crate::state::id()
        ));
        Antigravity {
            outdated: Default::default(),
            start: Start {
                family: "antigravity",
                cwd: "/w".into(),
                settings: json!({"env": {"GEMINI_HOME": isolated.display().to_string()}}),
                session: Some("s1".into()),
                model: None,
                thinking: None,
                mode: "default".into(),
                cost: 0.0,
                env: Vec::new(),
                plugins: Vec::new(),
                record: None,
                append_system_prompt: None,
                additional_directories: Vec::new(),
                features: Value::Null,
                fork_from: None,
                fork_fallback_context: None,
                access_policy: super::super::AccessPolicy::Standard,
                orchestration: super::super::OrchestrationContext::default(),
            },
            emit,
            process: None,
            run: None,
            session: Some("s1".into()),
            ready: true,
            choices_pending: false,
            busy: true,
            detached: false,
            detached_idle: None,
            stopping: false,
            stop_by: None,
            restart: false,
            outcome: Outcome::Completed,
            next: 0,
            sent: HashMap::new(),
            prompts: 1,
            asks: HashMap::new(),
            calls: HashMap::new(),
            child_calls: HashMap::new(),
            call_order: Vec::new(),
            background: Vec::new(),
            background_sent: json!([]),
            subagents: HashMap::new(),
            subagent_order: Vec::new(),
            swarm_roster: HashMap::new(),
            swarm_title: None,
            swarm_active: false,
            conv_to_subagent: HashMap::new(),
            child_launch_cache: HashMap::new(),
            pending_question_call: None,
            last_todo: None,
            pending_warning: None,
            message: None,
            spoke: false,
            fresh: false,
            modes: Vec::new(),
            model: None,
            thinking: None,
            mode: None,
            agent_mode: String::new(),
            pending_context_prefix: None,
            compaction: Default::default(),
        }
    }

    #[test]
    fn synthetic_network_warning_reply_becomes_transient_network_failure() {
        let events = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Event>::new()));
        let sink = events.clone();
        let mut agent = test_agent(Box::new(move |event| sink.borrow_mut().push(event)));
        agent.update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "⚠ There was a network issue "}
        }));
        agent.update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "connecting to the server, please try again."}
        }));
        // Still buffered — no synthetic assistant_message emitted.
        assert!(events.borrow().is_empty());
        agent.idle();
        let captured = events.borrow();
        assert_eq!(captured.len(), 1);
        match &captured[0] {
            Event::Idle(Outcome::Failed { kind, message }) => {
                assert_eq!(*kind, FailureKind::TransientNetwork);
                assert_eq!(
                    message,
                    "There was a network issue connecting to the server, please try again."
                );
            }
            other => panic!(
                "expected transient network Idle failure, got {:?}",
                std::mem::discriminant(other)
            ),
        }
    }

    #[test]
    fn normal_warning_reply_is_flushed_as_assistant_message() {
        let events = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Event>::new()));
        let sink = events.clone();
        let mut agent = test_agent(Box::new(move |event| sink.borrow_mut().push(event)));
        agent.update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "⚠ Note: check your migration before deploying."}
        }));
        agent.idle();
        let captured = events.borrow();
        assert_eq!(captured.len(), 2);
        assert!(matches!(&captured[0], Event::Item(item) if item["type"] == "assistant_message"));
        assert!(matches!(&captured[1], Event::Idle(Outcome::Completed)));
    }

    #[test]
    fn update_steps_emits_once_per_change_and_keeps_status() {
        let emitted = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = emitted.clone();
        let mut agent = test_agent(Box::new(move |event| {
            if let Event::Item(item) = event {
                sink.borrow_mut().push(item);
            }
        }));

        // `tool_call` before `rawInput` arrives: emits neither a tool row nor an empty todo.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "c1",
            "title": "default_api:update_steps",
            "status": "pending"
        }));
        assert!(emitted.borrow().is_empty());

        // `tool_call_update` carries the steps: emits once with `tasks: true` and `status`.
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "c1",
            "status": "in_progress",
            "rawInput": {"steps": [
                {"title": "Rebase", "status": "done"},
                {"title": "Open PR", "status": "in_progress"},
                {"title": "Merge", "status": "pending"}
            ]}
        }));
        // Completion update for the same call does not emit a duplicate todo.
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "c1",
            "status": "completed",
            "content": [{"type": "content", "content": {"type": "text", "text": "OK"}}]
        }));
        // A duplicate `plan` notification with the same entries is also ignored.
        agent.update(&json!({
            "sessionUpdate": "plan",
            "entries": [
                {"content": "Rebase", "status": "completed"},
                {"content": "Open PR", "status": "in_progress"},
                {"content": "Merge", "status": "pending"}
            ]
        }));
        assert_eq!(emitted.borrow().len(), 1);
        assert_eq!(
            emitted.borrow()[0],
            json!({
                "type": "todo",
                "tasks": true,
                "items": [
                    {"text": "Rebase", "completed": true, "status": "completed"},
                    {"text": "Open PR", "completed": false, "status": "in_progress"},
                    {"text": "Merge", "completed": false, "status": "pending"}
                ]
            })
        );

        // A later `update_steps` call with changed progress emits once (not twice).
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "c2",
            "title": "default_api:update_steps",
            "status": "pending",
            "rawInput": {"steps": [
                {"title": "Rebase", "status": "done"},
                {"title": "Open PR", "status": "done"},
                {"title": "Merge", "status": "done"}
            ]}
        }));
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "c2",
            "status": "completed"
        }));
        assert_eq!(emitted.borrow().len(), 2);
        assert_eq!(emitted.borrow()[1]["items"][2]["completed"], true);

        // Next turn clears `last_todo`, so even an identical list emits for the new turn.
        agent.begin();
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "c3",
            "title": "update_steps",
            "rawInput": {"steps": [
                {"title": "Rebase", "status": "done"},
                {"title": "Open PR", "status": "done"},
                {"title": "Merge", "status": "done"}
            ]}
        }));
        assert_eq!(emitted.borrow().len(), 3);
    }

    #[test]
    fn elicitation_form_maps_acp_schema_and_answers_back_to_typed_content() {
        let params = json!({
            "sessionId": "s1",
            "mode": "form",
            "message": "Clarify details",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q10": {
                        "type": "string",
                        "title": "Extra note"
                    },
                    "q2": {
                        "type": "array",
                        "title": "Pick targets",
                        "items": {
                            "anyOf": [
                                {"const": "mac", "title": "Mac, desktop"},
                                {"const": "ios", "title": "iPhone"}
                            ]
                        }
                    },
                    "q1": {
                        "type": "string",
                        "title": "Display style",
                        "oneOf": [
                            {"const": "top", "title": "Top bar"},
                            {"const": "bottom", "title": "Bottom footer"}
                        ],
                        "default": "top"
                    },
                    "confirm": {
                        "type": "boolean",
                        "title": "Include backend?",
                        "default": true
                    },
                    "gap": {
                        "type": "integer",
                        "title": "Minutes"
                    }
                },
                "required": ["q1", "q2"]
            }
        });
        let (title, questions, fields) = elicitation_form(&params);
        assert_eq!(title, "Clarify details");
        let list = questions.as_array().unwrap();
        // Required keys come first in `required` order, then remaining in natural order (`confirm`, `gap`, `q10`).
        let ids: Vec<_> = list.iter().map(|q| q["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["q1", "q2", "confirm", "gap", "q10"]);
        assert_eq!(list[0]["default"], "Top bar");
        assert_eq!(list[0]["required"], true);
        assert_eq!(list[0]["allowOther"], false);
        assert_eq!(list[1]["multiSelect"], true);
        assert_eq!(list[2]["default"], "Yes");
        assert_eq!(list[2]["required"], false);
        assert_eq!(list[4]["allowOther"], true);

        let content = elicitation_content(
            &fields,
            &json!({
                "behavior": "allow",
                "updatedInput": {
                    "values": {
                        "q1": "Top bar",
                        "q2": ["Mac, desktop", "iPhone"],
                        "confirm": "Yes",
                        "gap": "5",
                        "q10": ""
                    }
                }
            }),
        );
        assert_eq!(
            content,
            json!({
                "q1": "top",
                "q2": ["mac", "ios"],
                "confirm": true,
                "gap": 5
            })
        );
    }

    #[test]
    fn ask_question_tool_call_normalizes_and_tracks_pending_question() {
        let emitted = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = emitted.clone();
        let mut agent = test_agent(Box::new(move |event| {
            if let Event::Item(item) = event {
                sink.borrow_mut().push(item);
            }
        }));

        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_q1",
            "title": "Run ask_question",
            "status": "in_progress",
            "rawInput": {
                "questions": [
                    {"question": "Pick one?", "options": ["Opt A", "Opt B"], "is_multi_select": false},
                    {"question": "Pick many?", "options": ["X", "Y"], "is_multi_select": true}
                ]
            }
        }));
        assert_eq!(agent.pending_question_call.as_deref(), Some("call_q1"));
        assert_eq!(emitted.borrow().len(), 1);
        assert_eq!(emitted.borrow()[0]["name"], "Ask question");
        assert_eq!(emitted.borrow()[0]["detail"]["type"], "plain_text");

        let (questions, meta) = ask_question_items(&agent.calls["call_q1"]);
        assert_eq!(questions[0]["multiSelect"], false);
        assert_eq!(questions[0]["options"][0]["label"], "Opt A");
        assert_eq!(questions[1]["multiSelect"], true);

        let reply = format_question_reply(
            &meta,
            &json!({"updatedInput":{"values":{"q1":"Opt A","q2":["X","Y"]}}}),
        );
        assert_eq!(reply, "1. Pick one?: Opt A\n2. Pick many?: X, Y");

        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_q1",
            "status": "completed"
        }));
        assert_eq!(agent.pending_question_call, None);
    }

    #[test]
    fn background_work_promotes_only_backgrounded_daemons_and_schedules() {
        let backgrounds = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = backgrounds.clone();
        let mut agent = test_agent(Box::new(move |event| {
            if let Event::Background(list) = event {
                sink.borrow_mut().push(list);
            }
        }));

        // 1. A synchronous foreground command never flashes BackgroundWorkLine.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "sync1",
            "kind": "execute",
            "title": "git status",
            "status": "in_progress",
            "rawInput": {"CommandLine": "git status"}
        }));
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "sync1",
            "status": "completed"
        }));
        assert!(backgrounds.borrow().is_empty());

        // 2. A command still `in_progress` when the model emits a reply chunk
        //    is promoted to background work (like `gh pr checks --watch`) and cleared on completion.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "watch1",
            "kind": "execute",
            "title": "gh pr checks 194 --watch",
            "status": "in_progress",
            "rawInput": {
                "CommandLine": "gh pr checks 194 --watch",
                "toolSummary": "Watch PR 194 CI checks"
            }
        }));
        assert!(backgrounds.borrow().is_empty());
        agent.update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "Monitoring CI in background."}
        }));
        assert_eq!(backgrounds.borrow().len(), 1);
        assert_eq!(
            backgrounds.borrow()[0],
            json!([{
                "id": "watch1",
                "kind": "local_bash",
                "description": "Watch PR 194 CI checks",
                "command": "gh pr checks 194 --watch",
                "canStop": false
            }])
        );
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "watch1",
            "status": "completed"
        }));
        assert_eq!(backgrounds.borrow().len(), 2);
        assert_eq!(backgrounds.borrow()[1], json!([]));

        // 3. A daemon command and a schedule immediately appear and survive `idle(Completed)`.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "dev1",
            "kind": "execute",
            "title": "npm run dev",
            "status": "in_progress",
            "rawInput": {"CommandLine": "npm run dev", "IsDaemon": true}
        }));
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "sched1",
            "kind": "other",
            "title": "Run schedule",
            "status": "in_progress",
            "rawInput": {"Prompt": "Check deployment status"}
        }));
        assert_eq!(agent.background, vec!["dev1", "sched1"]);
        agent.prompts = 0;
        agent.idle();
        // Normal `end_turn` preserves active background work and keeps the process alive.
        assert_eq!(agent.background, vec!["dev1", "sched1"]);
        assert_eq!(
            backgrounds.borrow().last().unwrap(),
            &json!([
                {
                    "id": "dev1",
                    "kind": "local_bash",
                    "description": "npm run dev",
                    "command": "npm run dev",
                    "canStop": false
                },
                {
                    "id": "sched1",
                    "kind": "schedule",
                    "description": "Check deployment status",
                    "canStop": false
                }
            ])
        );

        // 4. Closing the process clears background work.
        agent.close();
        assert!(agent.background.is_empty());
        assert_eq!(backgrounds.borrow().last().unwrap(), &json!([]));
    }

    #[test]
    fn detached_wakeup_starts_busy_and_schedules_settle_on_usage_update() {
        let states = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = states.clone();
        let mut agent = test_agent(Box::new(move |event| match event {
            Event::Busy => sink.borrow_mut().push("busy"),
            Event::Idle(_) => sink.borrow_mut().push("idle"),
            _ => {}
        }));
        agent.busy = false;
        agent.prompts = 0;

        // Pre-existing background command finishing alone does not flip to busy.
        agent.calls.insert(
            "dev1".into(),
            json!({"kind":"execute","title":"npm run dev","status":"in_progress","rawInput":{"IsDaemon":true}}),
        );
        agent.call_order.push("dev1".into());
        agent.track_background("dev1");
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "dev1",
            "status": "completed"
        }));
        assert!(!agent.busy);
        assert!(agent.background.is_empty());
        assert!(states.borrow().is_empty());

        // When the model wakes up with no open prompt, the agent enters a detached busy turn.
        agent.update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "messageId": "wake1",
            "content": {"type": "text", "text": "Dev server stopped."}
        }));
        assert!(agent.busy);
        assert!(agent.detached);
        assert!(agent.detached_idle.is_some());
        assert_eq!(*states.borrow(), vec!["busy"]);

        // A new foreground tool call pauses detached auto-idle until it completes.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "check1",
            "kind": "read",
            "title": "Read log",
            "status": "in_progress"
        }));
        assert!(agent.detached_idle.is_none());
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "check1",
            "status": "completed"
        }));
        assert!(agent.detached_idle.is_some());

        // `usage_update` schedules the short settle timer.
        agent.update(&json!({
            "sessionUpdate": "usage_update",
            "used": 1000,
            "size": 100000
        }));
        assert!(agent.detached_idle.is_some());

        // Settling ends the detached turn cleanly.
        agent.idle();
        assert!(!agent.busy);
        assert!(!agent.detached);
        assert_eq!(*states.borrow(), vec!["busy", "idle"]);
    }

    #[test]
    fn replayed_compactions_wait_for_a_result_without_showing_a_live_spinner() {
        let mut replay = SessionReplay::default();
        let chunk = json!({"sessionUpdate":"compaction_summary_chunk","compactionId":"one",
            "content":{"type":"text","text":"summary"}});
        replay.apply(&chunk);
        replay.apply(&json!({"sessionUpdate":"compaction_update","compactionId":"two","status":"in_progress"}));
        replay.apply(
            &json!({"sessionUpdate":"compaction_update","compactionId":"one","status":"completed"}),
        );
        replay.apply(&chunk);
        assert_eq!(replay.items.len(), 2);
        assert_eq!(replay.items[0]["status"], "completed");
        assert_eq!(replay.items[1]["status"], "unconfirmed");
        assert!(replay.items[0].get("content").is_none());
    }

    #[test]
    fn available_commands_update_normalizes_and_merges_native_shortcuts() {
        let cmds = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = cmds.clone();
        let mut agent = test_agent(Box::new(move |event| {
            if let Event::SessionCommands(list) = event {
                sink.borrow_mut().push(list);
            }
        }));
        agent.update(&json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                {"name": "/plan", "description": "Plan first", "input": {"hint": "<task>"}},
                {"name": "swarm", "description": "Run a swarm"},
                {"name": "PLAN", "description": "Duplicate ignored"},
                {"name": "model", "description": "Pick a model"}
            ]
        }));
        assert_eq!(cmds.borrow().len(), 1);
        let list = cmds.borrow()[0]
            .as_ref()
            .unwrap()
            .as_array()
            .unwrap()
            .clone();
        let names: Vec<&str> = list.iter().filter_map(|c| c["name"].as_str()).collect();
        assert_eq!(
            names,
            [
                "plan",
                "swarm",
                "model",
                "permissions",
                "mcp",
                "new",
                "resume",
                "status",
                "memory"
            ]
        );
        assert_eq!(list[0]["argumentHint"], "<task>");
        assert_eq!(list[2]["description"], "Pick a model");
        agent.close();
        assert!(matches!(cmds.borrow().last(), Some(None)));
    }

    #[test]
    fn invoke_subagent_and_swarm_track_subagents_and_sync_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let subs = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let items = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let s_sink = subs.clone();
        let i_sink = items.clone();
        let mut agent = test_agent(Box::new(move |event| match event {
            Event::Subagent(v) => s_sink.borrow_mut().push(v),
            Event::Item(v) => i_sink.borrow_mut().push(v),
            _ => {}
        }));
        agent.start.settings = json!({"env": {"GEMINI_HOME": dir.path()}});

        let sub_cid = "94bf1a09-a58e-4669-b9d5-23407369b217";
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_sub1",
            "title": "default_api:invoke_subagent",
            "status": "in_progress",
            "rawInput": {
                "TypeName": "research",
                "Role": "Mobile UI Inspector",
                "Prompt": "Check mobile subagent UI",
                "Model": "flash"
            }
        }));
        assert_eq!(
            items.borrow().last().unwrap()["detail"]["type"],
            "sub_agent"
        );
        assert_eq!(subs.borrow().last().unwrap()["id"], "call_sub1");
        assert_eq!(
            subs.borrow().last().unwrap()["title"],
            "Mobile UI Inspector"
        );
        assert_eq!(
            subs.borrow().last().unwrap()["subtitle"],
            "research · flash"
        );
        assert_eq!(subs.borrow().last().unwrap()["status"], "running");

        // Completing `invoke_subagent` records `conversationId` and keeps subagent `running`.
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_sub1",
            "status": "completed",
            "content": [{"type": "content", "content": {"type": "text", "text": format!(
                "Created the following subagent:\n{{\n  \"conversationId\": \"{sub_cid}\"\n}}"
            )}}]
        }));
        assert_eq!(subs.borrow().last().unwrap()["conversationId"], sub_cid);
        assert_eq!(subs.borrow().last().unwrap()["status"], "running");

        // Writing a finished transcript transitions the subagent to `completed` on poll.
        let log_dir = dir
            .path()
            .join("antigravity-acp/brain")
            .join(sub_cid)
            .join(".system_generated/logs");
        std::fs::create_dir_all(&log_dir).unwrap();
        std::fs::write(
            log_dir.join("transcript.jsonl"),
            format!(
                "{}\n",
                json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","content":"All done."})
            ),
        )
        .unwrap();
        agent.poll_subagents();
        assert_eq!(subs.borrow().last().unwrap()["status"], "completed");

        // `send_message` wakes the subagent back to `running`, and `manage_subagents(kill)` cancels it.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_msg1",
            "title": "default_api:send_message",
            "status": "completed",
            "rawInput": {"Recipient": sub_cid, "Message": "Check one more file"}
        }));
        assert_eq!(subs.borrow().last().unwrap()["status"], "running");

        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_kill1",
            "title": "default_api:manage_subagents",
            "status": "completed",
            "rawInput": {"Action": "kill", "ConversationIds": [sub_cid]}
        }));
        assert_eq!(subs.borrow().last().unwrap()["status"], "canceled");

        // `swarm(action="add")` tracks multiple workers, `model` updates subtitle, `status` syncs states, `kill` cancels.
        let w1_cid = "11111111-2222-3333-4444-555555555555";
        let w2_cid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_sw1",
            "title": "default_api:swarm",
            "status": "completed",
            "rawInput": {
                "action": "add",
                "name": "fix",
                "brief": "Repair failing tests",
                "tasks": ["Fix parser tests", "Fix router tests"]
            },
            "content": [{"type":"content","content":{"type":"text","text": format!(
                "@fix-1 ({w1_cid})\n@fix-2 ({w2_cid})"
            )}}]
        }));
        assert_eq!(
            items.borrow().last().unwrap()["detail"]["type"],
            "sub_agent"
        );
        assert_eq!(
            agent.subagents["call_sw1:fix-1"].conversation_id.as_deref(),
            Some(w1_cid)
        );
        assert_eq!(
            agent.subagents["call_sw1:fix-2"].conversation_id.as_deref(),
            Some(w2_cid)
        );

        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_sw2",
            "title": "default_api:swarm",
            "status": "completed",
            "rawInput": {"action": "status"},
            "content": [{"type":"content","content":{"type":"text","text": "@fix-1: waiting\n@fix-2: working"}}]
        }));
        assert_eq!(agent.subagents["call_sw1:fix-1"].status, "completed");
        assert_eq!(agent.subagents["call_sw1:fix-2"].status, "running");

        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_sw3",
            "title": "default_api:swarm",
            "status": "completed",
            "rawInput": {"action": "kill", "name": "fix-2"}
        }));
        assert_eq!(agent.subagents["call_sw1:fix-2"].status, "canceled");
    }

    #[test]
    fn session_open_params_attaches_extra_system_prompt_and_additional_dirs() {
        let plain = session_open_params(json!({"cwd":"/w","mcpServers":[]}), None, &[]);
        assert!(plain.get("_meta").is_none());
        assert!(plain.get("additionalDirectories").is_none());

        let blank = session_open_params(
            json!({"cwd":"/w","mcpServers":[]}),
            Some("   "),
            &["  ".into()],
        );
        assert!(blank.get("_meta").is_none());
        assert!(blank.get("additionalDirectories").is_none());

        let with_both = session_open_params(
            json!({"cwd":"/w","mcpServers":[]}),
            Some("  Answer in Chinese.  "),
            &["/extra/a".into(), "/extra/b".into()],
        );
        assert_eq!(
            with_both.pointer("/_meta/antigravity/systemPrompt/append"),
            Some(&json!("Answer in Chinese."))
        );
        assert_eq!(
            with_both["additionalDirectories"],
            json!(["/extra/a", "/extra/b"])
        );
    }

    #[test]
    fn fallback_prompt_prefixes_preserve_root_system_prompt_when_meta_append_unavailable() {
        assert_eq!(
            fallback_prompt_prefix(true, Some("root hint"), Some("brief")),
            None
        );
        assert_eq!(
            fallback_prompt_prefix(false, Some("  root hint  "), None).as_deref(),
            Some("root hint")
        );
        assert_eq!(
            fallback_prompt_prefix(false, Some("root hint"), Some("brief")).as_deref(),
            Some("root hint\n\nbrief")
        );
        assert_eq!(fallback_prompt_prefix(false, Some("   "), None), None);

        assert_eq!(
            resume_fallback_prompt_prefix(true, Some("root hint"), Some("earlier")).as_deref(),
            Some("earlier")
        );
        assert_eq!(
            resume_fallback_prompt_prefix(false, Some("root hint"), None).as_deref(),
            Some("root hint")
        );
        assert_eq!(
            resume_fallback_prompt_prefix(false, Some("root hint"), Some("earlier")).as_deref(),
            Some("root hint\n\nearlier")
        );
    }

    #[test]
    fn live_mode_config_and_title_updates_sync_without_clobbering_host_modes() {
        use std::cell::RefCell;
        use std::rc::Rc;

        let modes = Rc::new(RefCell::new(Vec::<String>::new()));
        let models = Rc::new(RefCell::new(Vec::<String>::new()));
        let thinkings = Rc::new(RefCell::new(Vec::<String>::new()));
        let titles = Rc::new(RefCell::new(Vec::<String>::new()));
        let (m1, m2, m3, m4) = (
            modes.clone(),
            models.clone(),
            thinkings.clone(),
            titles.clone(),
        );
        let mut agent = test_agent(Box::new(move |event| match event {
            Event::Mode(v) => m1.borrow_mut().push(v),
            Event::Model(v) => m2.borrow_mut().push(v),
            Event::Thinking(v) => m3.borrow_mut().push(v),
            Event::Title(v) => m4.borrow_mut().push(v),
            _ => {}
        }));
        agent.modes = vec!["default".into(), "plan".into(), "auto".into()];
        agent.start.mode = "acceptEdits".into();

        // Host-enforced `acceptEdits` runs on Antigravity's `default` mode: must NOT be clobbered.
        agent.update(&json!({"sessionUpdate":"current_mode_update","currentModeId":"default"}));
        assert_eq!(agent.start.mode, "acceptEdits");
        assert!(modes.borrow().is_empty());

        // Switching into `plan` from the server DOES sync to host mode `plan`.
        agent.update(&json!({"sessionUpdate":"current_mode_update","currentModeId":"plan"}));
        assert_eq!(agent.start.mode, "plan");
        assert_eq!(*modes.borrow(), vec!["plan"]);

        // Exiting `plan` back to `default` syncs back to `default`.
        agent.update(&json!({"sessionUpdate":"current_mode_update","currentModeId":"default"}));
        assert_eq!(agent.start.mode, "default");
        assert_eq!(*modes.borrow(), vec!["plan", "default"]);

        // `config_option_update` syncs model, thinking level, and mode when ready.
        agent.update(&json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id":"model","category":"model","currentValue":"gemini-3-pro","options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"}]},
                {"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"high","name":"High"}]},
                {"id":"mode","category":"mode","currentValue":"auto","options":[{"value":"default","name":"Default"},{"value":"auto","name":"Auto"}]}
            ]
        }));
        assert_eq!(*models.borrow(), vec!["gemini-3-pro"]);
        assert_eq!(*thinkings.borrow(), vec!["high"]);
        assert_eq!(*modes.borrow(), vec!["plan", "default", "auto"]);

        // Before `ready`, `config_option_update` updates local state without clobbering user's Start choices.
        agent.ready = false;
        agent.update(&json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id":"model","category":"model","currentValue":"gemini-2.5-flash","options":[{"value":"gemini-2.5-flash","name":"Flash"}]}
            ]
        }));
        assert_eq!(agent.start.model.as_deref(), Some("gemini-3-pro"));
        assert_eq!(models.borrow().len(), 1);

        // `session_info_update` emits trimmed non-empty titles.
        agent.update(&json!({"sessionUpdate":"session_info_update","title":"  Fix OAuth flow  "}));
        assert_eq!(*titles.borrow(), vec!["Fix OAuth flow"]);
    }

    #[tokio::test]
    async fn updates_while_busy_keep_the_choices_queued_for_the_next_turn() {
        let mut agent = test_agent(Box::new(|event| {
            assert!(!matches!(event, Event::Thinking(_) | Event::Model(_)));
        }));
        let model = json!({"id":"model","currentValue":"first","options":[{"value":"first"},{"value":"next"}]});
        let thinking = json!({"id":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"high"}]});
        let config = json!({"configOptions":[model,thinking]});
        agent.model = Choice::of(&config, "model");
        agent.thinking = Choice::of(&config, "thought_level");
        agent.start.model = Some("first".into());
        agent
            .command(Command::Thinking(Some("low".into())))
            .await
            .unwrap();
        agent.update(&json!({"sessionUpdate":"config_option_update","configOptions":[model]}));
        assert_eq!(agent.start.thinking.as_deref(), Some("low"));
        agent
            .command(Command::Model(Some("next".into())))
            .await
            .unwrap();
        agent.update(
            &json!({"sessionUpdate":"config_option_update","configOptions":[model,thinking]}),
        );
        assert_eq!(agent.start.thinking.as_deref(), Some("low"));
        assert_eq!(agent.start.model.as_deref(), Some("next"));
    }

    #[test]
    fn a_complete_catalog_clears_removed_levels_but_a_partial_update_keeps_them() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();
        let settings = json!({"env":{"GEMINI_HOME":dir.path()}});
        let mut options = json!({"configOptions":[
            {"id":"model","currentValue":"one","options":[{"value":"one"},{"value":"two"}]},
            {"id":"thought_level","currentValue":"high","options":[{"value":"high"}]}
        ]});
        let mut previous = offered_models(&options);
        options["configOptions"][0]["currentValue"] = json!("two");
        record_probe_options(&mut previous, &options);
        assert!(save_models(dir.path(), previous, false, None).unwrap());
        options["configOptions"].as_array_mut().unwrap().pop();
        let mut next = offered_models(&options);
        options["configOptions"][0]["currentValue"] = json!("one");
        options["sessionUpdate"] = json!("config_option_update");
        record_probe_options(&mut next, &options);
        assert!(save_models(dir.path(), next.clone(), false, None).unwrap());
        let cached = models(&settings);
        assert_eq!(cached[0]["defaultThinkingOptionId"], "high");
        assert_eq!(cached[1]["thinkingOptions"], json!([]));
        options.as_object_mut().unwrap().remove("sessionUpdate");
        record_probe_options(&mut next, &options);
        assert!(save_models(dir.path(), next, false, None).unwrap());
        let cached = models(&settings);
        assert!(
            cached
                .iter()
                .all(|model| model["thinkingOptions"] == json!([])
                    && model["defaultThinkingOptionId"].is_null())
        );
    }

    #[test]
    fn the_plan_a_session_tells_is_kept_and_listed_with_the_provider() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();
        let settings = json!({"extends":"antigravity","env":{"GEMINI_HOME":dir.path()}});
        let free = json!({"sessionId":"s","_meta":{"antigravity":{"tier":{
            "name":"Antigravity Starter Quota","id":"free-tier",
            "upgradeUri":"https://antigravity.google/g1-upgrade"}}}});
        assert!(save_plan(dir.path(), &free, true, None));
        assert_eq!(
            plan(&settings),
            Some(json!({"name":"Antigravity Starter Quota","id":"free-tier",
                "upgradeUri":"https://antigravity.google/g1-upgrade"}))
        );
        // Told again as it was, nothing changes.
        assert!(!save_plan(dir.path(), &free, true, None));
        let config = json!({"providers":{"work":settings}});
        let listed = || {
            crate::provider::snapshot(&config)["entries"]
                .as_array()
                .unwrap()
                .iter()
                .find(|entry| entry["provider"] == "work")
                .cloned()
                .unwrap()
        };
        let listed = listed();
        assert_eq!(listed["plan"]["name"], "Antigravity Starter Quota");
        assert_eq!(
            listed["plan"]["upgradeUri"],
            "https://antigravity.google/g1-upgrade"
        );
        // A resumed session that tells none leaves it; a new one clears it.
        assert!(!save_plan(
            dir.path(),
            &json!({"sessionId":"s"}),
            false,
            None
        ));
        assert!(plan(&settings).is_some());
        assert!(save_plan(dir.path(), &json!({"sessionId":"s"}), true, None));
        assert_eq!(plan(&settings), None);
        assert!(
            crate::provider::snapshot(&config)["entries"]
                .as_array()
                .unwrap()
                .iter()
                .all(|entry| entry["plan"].is_null())
        );
        // Signing out forgets it with the models.
        save_plan(dir.path(), &free, true, None);
        forget_account(dir.path());
        assert_eq!(plan(&settings), None);
    }

    #[test]
    fn a_plan_is_its_name_and_only_a_secure_link_to_raise_it() {
        let tier = |tier: Value| json!({"_meta":{"antigravity":{"tier":tier}}});
        assert_eq!(
            offered_plan(&tier(
                json!({"name":" Pro ","id":"","upgradeUri":"http://x"})
            )),
            Some(json!({"name":"Pro"}))
        );
        assert_eq!(offered_plan(&tier(json!({"id":"free-tier"}))), None);
        assert_eq!(offered_plan(&json!({"sessionId":"s"})), None);
    }

    #[test]
    fn changing_models_does_not_change_the_levels_available_to_other_conversations() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();
        let mut agent = test_agent(Box::new(|_| {}));
        agent.start.settings = json!({"env":{"GEMINI_HOME":dir.path()}});
        let model = |current: &str| {
            json!({"id":"model","currentValue":current,"options":[
                {"value":"gemini-4-neon"},{"value":"claude-opus-5-5"}
            ]})
        };
        let levels = |values: &[&str]| {
            json!({"id":"thought_level","currentValue":"high",
            "options":values.iter().map(|value| json!({"value":value})).collect::<Vec<_>>()})
        };
        let gemini = json!({"sessionUpdate":"config_option_update","configOptions":[
            model("gemini-4-neon"), levels(&["low","medium","high","xhigh"])
        ]});
        let opus = json!({"sessionUpdate":"config_option_update","configOptions":[
            model("claude-opus-5-5"), levels(&["low","medium","high"])
        ]});
        agent.update(&gemini);
        agent.update(&opus);
        let cached = models(&agent.start.settings);
        assert_eq!(cached[0]["thinkingOptions"][3]["id"], "xhigh");
        assert_eq!(cached[1]["thinkingOptions"].as_array().unwrap().len(), 3);
        agent.update(&json!({"sessionUpdate":"config_option_update","configOptions":[model("gemini-4-neon")]}));
        assert!(agent.thinking.is_none());
        assert_eq!(models(&agent.start.settings), cached);
        agent.update(&gemini);
        assert_eq!(models(&agent.start.settings), cached);
        assert!(!save_models(dir.path(), offered_models(&opus), true, None).unwrap());
        assert!(!save_models(dir.path(), offered_models(&gemini), false, None).unwrap());
        assert_eq!(models(&agent.start.settings), cached);
    }

    #[test]
    fn config_option_update_caches_models_preserves_thinking_and_defaults_and_emits_provider_models()
     {
        use std::cell::RefCell;
        use std::rc::Rc;

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(APP_DATA)).unwrap();

        let provider_model_events = Rc::new(RefCell::new(0usize));
        let counter = provider_model_events.clone();
        let mut agent = test_agent(Box::new(move |event| {
            if matches!(event, Event::ProviderModels) {
                *counter.borrow_mut() += 1;
            }
        }));
        // `test_agent` itself must never default to the user's real profile folder.
        if let Some(user_home) = std::env::var_os("HOME").map(PathBuf::from) {
            assert_ne!(
                home(&agent.start.settings),
                Some(user_home.join(DEFAULT_HOME))
            );
        }
        agent.start.settings = json!({"env": {"GEMINI_HOME": dir.path().display().to_string()}});

        // Seed cache from an initial session open.
        let initial_opened = json!({"configOptions": [
            {"id":"model","category":"model","currentValue":"gemini-4-neon","options":[
                {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"}
            ]},
            {"id":"thought_level","category":"thought_level","currentValue":"high","options":[
                {"value":"low","name":"Low"},
                {"value":"high","name":"High"}
            ]}
        ]});
        agent.model = Choice::of(&initial_opened, "model");
        agent.thinking = Choice::of(&initial_opened, "thought_level");
        assert!(save_models(dir.path(), offered_models(&initial_opened), false, None).unwrap());

        let switched = json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id":"model","category":"model","currentValue":"claude-sonnet-5-5","options":[
                    {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                    {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"}
                ]},
                {"id":"thought_level","category":"thought_level","currentValue":"low","options":[
                    {"value":"low","name":"Low"},
                    {"value":"high","name":"High"}
                ]}
            ]
        });
        agent.update(&switched);
        agent.update(&switched);
        assert_eq!(*provider_model_events.borrow(), 1);
        let cached = models(&agent.start.settings);
        assert_eq!(cached[0]["id"], "gemini-4-neon");
        assert_eq!(cached[0]["isDefault"], true);
        assert_eq!(cached[1]["isDefault"], false);
        assert_eq!(cached[0]["defaultThinkingOptionId"], "high");
        assert_eq!(cached[1]["defaultThinkingOptionId"], "low");

        // A partial `config_option_update` with only `model` (omitting `thought_level`)
        // preserves `self.thinking` options instead of wiping `thinkingOptions` to `[]`,
        // updates the model list, and emits `Event::ProviderModels`.
        agent.update(&json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id":"model","category":"model","currentValue":"claude-sonnet-5-5","options":[
                    {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                    {"value":"gemini-4-carbon","name":"Gemini 4 Carbon"},
                    {"value":"claude-sonnet-5-5","name":"Claude Sonnet 5.5"}
                ]}
            ]
        }));
        assert_eq!(*provider_model_events.borrow(), 2);
        let cached = models(&agent.start.settings);
        assert_eq!(cached.len(), 3);
        assert_eq!(cached[0]["isDefault"], true);
        assert_eq!(cached[1]["id"], "gemini-4-carbon");
        assert_eq!(cached[1]["thinkingOptions"], json!([]));
        assert_eq!(cached[2]["thinkingOptions"].as_array().unwrap().len(), 2);
        assert_eq!(cached[0]["defaultThinkingOptionId"], "high");

        // A partial `config_option_update` with only `thought_level` refreshes cached
        // thinking options and emits `Event::ProviderModels`.
        agent.update(&json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id":"thought_level","category":"thought_level","currentValue":"xhigh","options":[
                    {"value":"low","name":"Low"},
                    {"value":"high","name":"High"},
                    {"value":"xhigh","name":"Extra"}
                ]}
            ]
        }));
        assert_eq!(*provider_model_events.borrow(), 3);
        let cached = models(&agent.start.settings);
        assert_eq!(cached[0]["thinkingOptions"].as_array().unwrap().len(), 2);
        assert_eq!(cached[1]["thinkingOptions"], json!([]));
        assert_eq!(cached[2]["thinkingOptions"][2]["id"], "xhigh");
        assert_eq!(cached[2]["defaultThinkingOptionId"], "low");
        assert_eq!(cached[0]["defaultThinkingOptionId"], "high");

        // A `mode`-only update does not touch cached models or emit `Event::ProviderModels`.
        agent.update(&json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id":"mode","category":"mode","currentValue":"plan","options":[
                    {"value":"default","name":"Default"},
                    {"value":"plan","name":"Plan"}
                ]}
            ]
        }));
        assert_eq!(*provider_model_events.borrow(), 3);
    }

    #[test]
    fn mcp_config_mutates_profile_and_formats_project_acp_servers() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        let project = dir.path().join("project");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let settings = json!({"env":{"GEMINI_HOME": profile.display().to_string()}});
        let cwd = project.display().to_string();

        // Project `.mcp.json` with one stdio server, one HTTP server, and one disabled server.
        std::fs::write(
            project.join(".mcp.json"),
            serde_json::to_vec_pretty(&json!({
                "mcpServers": {
                    "proj-fs": {"command": "npx", "args": ["-y", "fs-mcp"], "env": {"ROOT": "/w"}},
                    "proj-http": {"serverUrl": "https://mcp.example.com", "headers": {"Authorization": "Bearer k"}},
                    "proj-off": {"command": "echo", "disabled": true}
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // Add profile servers and verify toggle/remove.
        let added = mutate_mcp_server(
            &settings,
            "add",
            &json!({"name": "my-api", "target": "https://api.example.com/mcp"}),
            Some(&cwd),
        )
        .unwrap();
        assert!(
            added.iter().any(|s| s["name"] == "my-api"
                && s["scope"] == "profile"
                && s["status"] == "enabled")
        );
        assert!(
            added.iter().any(|s| s["name"] == "proj-fs"
                && s["scope"] == "project"
                && s["editable"] == false)
        );

        let toggled = mutate_mcp_server(
            &settings,
            "toggle",
            &json!({"name": "my-api", "enabled": false}),
            Some(&cwd),
        )
        .unwrap();
        assert!(
            toggled
                .iter()
                .any(|s| s["name"] == "my-api" && s["status"] == "disabled")
        );

        // ACP `session_mcp_servers` includes project servers with EnvVariable/HttpHeader arrays and respects capabilities.
        let acp_stdio_only = session_mcp_servers(&settings, &cwd, false, false);
        assert_eq!(acp_stdio_only.len(), 1);
        assert_eq!(acp_stdio_only[0]["name"], "proj-fs");
        assert_eq!(
            acp_stdio_only[0]["env"],
            json!([{"name":"ROOT","value":"/w"}])
        );

        let acp_all = session_mcp_servers(&settings, &cwd, true, true);
        assert_eq!(acp_all.len(), 2);
        let http = acp_all.iter().find(|s| s["name"] == "proj-http").unwrap();
        assert_eq!(http["type"], "http");
        assert_eq!(http["url"], "https://mcp.example.com");
        assert_eq!(
            http["headers"],
            json!([{"name":"Authorization","value":"Bearer k"}])
        );

        // Removing profile server leaves project servers intact.
        let after_rm =
            mutate_mcp_server(&settings, "remove", &json!({"name": "my-api"}), Some(&cwd)).unwrap();
        assert!(!after_rm.iter().any(|s| s["name"] == "my-api"));

        // Host-managed `aries_orch` MCP server is injected ONLY when `can_orchestrate` is true
        // and never pollutes `list_mcp_servers`.
        let mut start = Start {
            family: "antigravity",
            cwd: cwd.clone(),
            settings: settings.clone(),
            session: None,
            model: None,
            thinking: None,
            mode: "default".into(),
            cost: 0.0,
            env: vec![
                ("ARIES_AGENT_TOKEN".into(), "tok-1".into()),
                ("ARIES_AGENT_ID".into(), "ag-1".into()),
                ("ARIES_SERVICE_HOME".into(), "/tmp/aries-svc".into()),
            ],
            plugins: Vec::new(),
            record: None,
            append_system_prompt: None,
            additional_directories: Vec::new(),
            features: Value::Null,
            fork_from: None,
            fork_fallback_context: None,
            access_policy: super::super::AccessPolicy::Standard,
            orchestration: super::super::OrchestrationContext {
                can_orchestrate: false,
                can_message: false,
                aries_home: Some(PathBuf::from("/tmp/aries-svc")),
                memory: false,
                todo: false,
                computer: None,
                skydive: None,
                borrowed: false,
            },
        };
        let without_orch = session_mcp_servers_for(&start, false, false);
        assert!(!without_orch.iter().any(|s| s["name"] == "aries_orch"));
        assert!(!without_orch.iter().any(|s| s["name"] == "cua-driver"));
        start.orchestration.computer = Some(PathBuf::from("/opt/aries/cua-driver"));
        let with_computer = session_mcp_servers_for(&start, false, false);
        let computer = with_computer
            .iter()
            .find(|s| s["name"] == "cua-driver")
            .expect("injected cua-driver");
        assert_eq!(computer["command"], "/opt/aries/cua-driver");
        assert_eq!(computer["args"], json!(crate::computer::args()));
        assert_eq!(
            computer["env"][0],
            json!({"name": "CUA_DRIVER_RS_TELEMETRY_ENABLED", "value": "false"})
        );
        assert!(!with_computer.iter().any(|s| s["name"] == "openskydive"));
        start.orchestration.skydive = Some(PathBuf::from("/opt/aries/openskydive"));
        assert!(
            session_mcp_servers_for(&start, false, false).contains(&json!({
                "name": "openskydive",
                "command": "/opt/aries/openskydive",
                "args": ["mcp"],
                "env": [],
            }))
        );
        start.orchestration.computer = None;
        start.orchestration.skydive = None;

        start.orchestration.can_message = true;
        let messages = session_mcp_servers_for(&start, false, false);
        let messages = messages.iter().find(|s| s["name"] == "aries_orch").unwrap();
        assert_eq!(
            messages["args"],
            json!(["mcp-orch", "--home", "/tmp/aries-svc", "--messages-only"])
        );

        start.orchestration.can_orchestrate = true;
        let with_orch = session_mcp_servers_for(&start, false, false);
        let orch = with_orch
            .iter()
            .find(|s| s["name"] == "aries_orch")
            .expect("injected aries_orch");
        assert_eq!(orch["command"], "/tmp/aries-svc/bin/aries");
        assert_eq!(
            orch["args"],
            json!(["mcp-orch", "--home", "/tmp/aries-svc"])
        );
        assert_eq!(
            orch["env"],
            json!([
                {"name": "ARIES_AGENT_TOKEN", "value": "tok-1"},
                {"name": "ARIES_AGENT_ID", "value": "ag-1"},
                {"name": "ARIES_SERVICE_HOME", "value": "/tmp/aries-svc"}
            ])
        );
        assert!(
            !list_mcp_servers(&settings, Some(&cwd))
                .iter()
                .any(|s| s["name"] == "aries_orch")
        );
    }

    #[test]
    fn session_replay_collects_chunks_tools_and_plans() {
        let mut replay = SessionReplay::default();
        replay.apply(&json!({"sessionUpdate":"user_message_chunk","content":{"text":"Fix "}}));
        replay.apply(&json!({"sessionUpdate":"user_message_chunk","content":{"text":"bug"}}));
        replay.apply(
            &json!({"sessionUpdate":"agent_thought_chunk","content":{"text":"checking..."}}),
        );
        replay.apply(&json!({"sessionUpdate":"tool_call","toolCallId":"t1","title":"run_command","kind":"execute","status":"in_progress","rawInput":{"CommandLine":"cargo test"}}));
        replay.apply(&json!({"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"ok"}}]}));
        replay
            .apply(&json!({"sessionUpdate":"agent_message_chunk","content":{"text":"All good."}}));
        replay.apply(
            &json!({"sessionUpdate":"plan","entries":[{"content":"Ship","status":"completed"}]}),
        );

        assert_eq!(replay.items.len(), 5);
        assert_eq!(
            replay.items[0],
            json!({"type":"user_message","text":"Fix bug"})
        );
        assert_eq!(
            replay.items[1],
            json!({"type":"reasoning","text":"checking..."})
        );
        assert_eq!(replay.items[2]["type"], "tool_call");
        assert_eq!(replay.items[2]["status"], "completed");
        assert_eq!(replay.items[2]["detail"]["command"], "cargo test");
        assert_eq!(
            replay.items[3],
            json!({"type":"assistant_message","text":"All good."})
        );
        assert_eq!(replay.items[4]["type"], "todo_list");
    }

    #[test]
    fn workflow_artifact_and_swarm_title_render_rich_metadata() {
        use std::cell::RefCell;
        use std::rc::Rc;

        let items = Rc::new(RefCell::new(Vec::<Value>::new()));
        let subs = Rc::new(RefCell::new(Vec::<Value>::new()));
        let (i1, s1) = (items.clone(), subs.clone());
        let mut agent = test_agent(Box::new(move |event| match event {
            Event::Item(v) => i1.borrow_mut().push(v),
            Event::Subagent(v) => s1.borrow_mut().push(v),
            _ => {}
        }));

        // 1. run_workflow -> structured workflow detail
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "wf_1",
            "title": "run_workflow",
            "kind": "other",
            "status": "completed",
            "rawInput": {
                "Description": "Fan out audit across crates",
                "ScriptPath": "/w/scripts/audit.py",
                "Cwd": "/w"
            },
            "content": [{"type": "content", "content": {"type": "text", "text": "3 crates audited"}}]
        }));
        let wf = items.borrow().last().cloned().unwrap();
        assert_eq!(wf["detail"]["type"], "workflow");
        assert_eq!(wf["detail"]["description"], "Fan out audit across crates");
        assert_eq!(wf["detail"]["scriptPath"], "/w/scripts/audit.py");
        assert_eq!(wf["detail"]["output"], "3 crates audited");

        // 2. write_file with ArtifactMetadata -> detail.artifact attached
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "art_1",
            "title": "write_file",
            "kind": "edit",
            "status": "completed",
            "rawInput": {
                "Path": "/w/plan.md",
                "Content": "# Migration Plan\nStep 1",
                "ArtifactMetadata": {
                    "Summary": "Database migration plan for review",
                    "UserFacing": true,
                    "RequestFeedback": true
                }
            }
        }));
        let art = items.borrow().last().cloned().unwrap();
        assert_eq!(art["detail"]["type"], "write");
        assert_eq!(art["detail"]["filePath"], "/w/plan.md");
        assert_eq!(
            art["detail"]["artifact"]["summary"],
            "Database migration plan for review"
        );
        assert_eq!(art["detail"]["artifact"]["userFacing"], true);
        assert_eq!(art["detail"]["artifact"]["requestFeedback"], true);

        // 3. swarm add + swarm title -> emits swarm: true and propagates swarmTitle
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "sw_add",
            "title": "swarm",
            "kind": "other",
            "status": "completed",
            "rawInput": {
                "action": "add",
                "name": "reviewer",
                "model": "gemini-3-pro",
                "brief": "Review the diff"
            }
        }));
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "sw_title",
            "title": "swarm",
            "kind": "other",
            "status": "completed",
            "rawInput": {
                "action": "title",
                "title": "Release verification"
            }
        }));
        let last_sub = subs.borrow().last().cloned().unwrap();
        assert_eq!(last_sub["id"], "sw_add");
        assert_eq!(last_sub["swarm"], true);
        assert_eq!(last_sub["swarmTitle"], "Release verification");
    }

    #[test]
    fn features_include_sandbox_and_discovered_custom_agents() {
        let dir = std::env::temp_dir().join(format!("aries-agy-feat-{}", crate::state::id()));
        let profile = dir.join("profile");
        let cwd = dir.join("work");
        std::fs::create_dir_all(profile.join("config/agents")).unwrap();
        std::fs::create_dir_all(cwd.join(".gemini/agents")).unwrap();
        std::fs::write(profile.join("config/agents/security.md"), "# Security").unwrap();
        std::fs::write(cwd.join(".gemini/agents/reviewer.md"), "# Reviewer").unwrap();
        std::fs::write(cwd.join(".gemini/agents/README.md"), "# Ignore").unwrap();
        let settings = json!({"env": {"GEMINI_HOME": profile.display().to_string()}});
        let cwd_str = cwd.display().to_string();

        let feats = features(
            &settings,
            Some(&cwd_str),
            &json!({"sandbox": true, "agent": "reviewer"}),
        );
        let sandbox = feats.iter().find(|f| f["id"] == "sandbox").unwrap();
        assert_eq!(sandbox["type"], "toggle");
        assert_eq!(sandbox["value"], true);

        let agent_feat = feats.iter().find(|f| f["id"] == "agent").unwrap();
        assert_eq!(agent_feat["type"], "select");
        assert_eq!(agent_feat["value"], "reviewer");
        let option_ids: Vec<&str> = agent_feat["options"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|o| o["id"].as_str())
            .collect();
        assert!(option_ids.contains(&"default"));
        assert!(option_ids.contains(&"reviewer"));
        assert!(option_ids.contains(&"security"));
        assert!(!option_ids.contains(&"README"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_replay_push_text_merges_consecutive_chunks_in_place() {
        let mut replay = SessionReplay::default();
        replay.push_text("assistant_message", "Hello");
        replay.push_text("assistant_message", ", ");
        replay.push_text("assistant_message", "world!");
        replay.push_text("reasoning", "thinking...");
        assert_eq!(replay.items.len(), 2);
        assert_eq!(replay.items[0]["text"], "Hello, world!");
        assert_eq!(replay.items[1]["text"], "thinking...");
    }

    #[tokio::test]
    async fn run_dir_drop_removes_directory_asynchronously() {
        let parent = tempfile::tempdir().unwrap();
        let run = parent.path().join("run-drop-test");
        std::fs::create_dir_all(&run).unwrap();
        std::fs::write(run.join("blob.bin"), b"data").unwrap();
        {
            let _guard = RunDir(Some(run.clone()));
            assert!(run.exists());
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while run.exists() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "RunDir drop should remove directory in background"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn resolves_disk_subagent_and_swarm_ids_filters_child_calls_and_formats_board_tools() {
        let dir = tempfile::tempdir().unwrap();
        let root_id = "11111111-1111-4111-8111-111111111111";
        let sub_cid = "22222222-2222-4222-8222-222222222222";
        let w1_cid = "33333333-3333-4333-8333-333333333333";
        let mon_cid = "44444444-4444-4444-8444-444444444444";

        let items = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Value>::new()));
        let subs = std::rc::Rc::new(std::cell::RefCell::new(Vec::<Value>::new()));
        let i_sink = items.clone();
        let s_sink = subs.clone();
        let mut agent = test_agent(Box::new(move |ev| match ev {
            Event::Item(v) => i_sink.borrow_mut().push(v),
            Event::Subagent(v) => s_sink.borrow_mut().push(v),
            _ => {}
        }));
        agent.start.settings = json!({"env": {"GEMINI_HOME": dir.path().display().to_string()}});
        agent.session = Some(root_id.to_owned());

        // Write Antigravity on-disk subagent + inbox + transcript (no UUID in ACP output).
        let brain = dir.path().join("antigravity-acp/brain");
        let root_sys = brain.join(root_id).join(".system_generated");
        std::fs::create_dir_all(root_sys.join("subagents")).unwrap();
        std::fs::create_dir_all(root_sys.join("swarm")).unwrap();
        std::fs::write(
            root_sys.join("subagents").join(format!("{sub_cid}.json")),
            json!({
                "conversationId": sub_cid,
                "state": "SUBAGENT_STATE_ALIVE",
                "subagentDescriptor": {"typeName": "research", "role": "Audit Worker"}
            })
            .to_string(),
        )
        .unwrap();
        let sub_inbox = brain.join(sub_cid).join(".system_generated/messages");
        std::fs::create_dir_all(&sub_inbox).unwrap();
        std::fs::write(
            sub_inbox.join("launch.json"),
            json!({
                "id": "launch",
                "sender": root_id,
                "content": "Audit repo",
                "sourceMetadata": {"tool": {"conversationId": root_id, "toolCall": {"id": "call_sub", "name": "invoke_subagent"}}}
            })
            .to_string(),
        )
        .unwrap();
        let sub_logs = brain.join(sub_cid).join(".system_generated/logs");
        std::fs::create_dir_all(&sub_logs).unwrap();
        std::fs::write(
            sub_logs.join("transcript.jsonl"),
            format!(
                "{}\n",
                json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon-xhigh","tool_calls":[{"name":"read_file","args":{"Path":"\"/w/a.rs\""}}]})
            ),
        )
        .unwrap();

        // ACP emits `invoke_subagent` with empty `content`/`rawOutput` (real agy 1.5.30 behavior).
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_sub",
            "title": "Run invoke_subagent",
            "status": "in_progress",
            "rawInput": {"TypeName": "research", "Role": "Audit Worker", "Prompt": "Audit repo"}
        }));
        assert!(
            agent.has_pollable_subagent(),
            "must stay pollable while conversationId is unresolved"
        );
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_sub",
            "status": "completed"
        }));
        assert_eq!(
            agent.subagents["call_sub"].conversation_id.as_deref(),
            Some(sub_cid)
        );

        // Poll picks up the model from `transcript.jsonl`.
        agent.poll_subagents();
        assert_eq!(
            agent.subagents["call_sub"].model.as_deref(),
            Some("gemini-4-neon-xhigh")
        );
        assert_eq!(agent.subagents["call_sub"].status, "running");

        // Forwarded child tool call `<child_cid>:<call_id>` must NOT pollute parent timeline.
        let items_before = items.borrow().len();
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": format!("{sub_cid}:call_child_1"),
            "title": "Run read_file",
            "kind": "read",
            "status": "in_progress",
            "rawInput": {"Path": "/w/a.rs"}
        }));
        assert_eq!(
            items.borrow().len(),
            items_before,
            "forwarded child tool call must not appear in parent timeline"
        );
        assert!(
            agent
                .child_calls
                .contains_key(&format!("{sub_cid}:call_child_1"))
        );
        agent.update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": format!("{sub_cid}:call_child_1"),
            "status": "completed"
        }));
        assert!(
            !agent
                .child_calls
                .contains_key(&format!("{sub_cid}:call_child_1"))
        );

        // Swarm `add` with empty ACP output resolves via `members.json` and adopts extra members.
        std::fs::write(
            root_sys.join("swarm/members.json"),
            json!({
                "title": "Release Swarm",
                "members": {
                    "coordinator": {"conversation_id": root_id, "role": "coordinator"},
                    "reviewer": {"conversation_id": w1_cid, "role": "worker", "model": "gemini-3-flash", "wake_mode": "working"},
                    "monitor": {"conversation_id": mon_cid, "role": "monitor", "model": "gemini-3-flash", "wake_mode": "mentions"}
                }
            })
            .to_string(),
        )
        .unwrap();
        let w1_logs = brain.join(w1_cid).join(".system_generated/logs");
        std::fs::create_dir_all(&w1_logs).unwrap();
        std::fs::write(
            w1_logs.join("transcript.jsonl"),
            format!(
                "{}\n{}\n",
                json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-3-flash","tool_calls":[{"name":"swarm_wait","args":{}}]}),
                json!({"step_index":1,"type":"GENERIC","status":"DONE","content":"parked"})
            ),
        )
        .unwrap();

        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_sw_add",
            "title": "Run swarm",
            "status": "completed",
            "rawInput": {"action": "add", "name": "reviewer", "brief": "Review changes"}
        }));
        assert_eq!(
            agent.subagents["call_sw_add"].conversation_id.as_deref(),
            Some(w1_cid)
        );
        assert_eq!(
            agent.subagents["call_sw_add"].swarm_title.as_deref(),
            Some("Release Swarm")
        );
        // Mid-turn, unseen roster entries wait until the turn settles so they don't race `swarm add`.
        assert!(!agent.subagents.contains_key(&format!("swarm:{mon_cid}")));

        // Once idle, polling adopts unseen roster members (`@monitor`) and reads `swarm_wait` DONE -> parked ("completed").
        agent.busy = false;
        agent.poll_subagents();
        assert!(agent.subagents.contains_key(&format!("swarm:{mon_cid}")));
        assert_eq!(
            agent.subagents[&format!("swarm:{mon_cid}")].status,
            "completed"
        );
        assert_eq!(agent.subagents["call_sw_add"].status, "completed");
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": format!("{w1_cid}:call_wake_1"),
            "title": "Run read_file",
            "status": "in_progress"
        }));
        assert_eq!(agent.subagents["call_sw_add"].status, "running");

        // Native `post_message`, `read_board`, `swarm_wait` render cleanly on parent timeline.
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_pm",
            "title": "Run post_message",
            "status": "completed",
            "rawInput": {"text": "@reviewer please verify"}
        }));
        let pm = items.borrow().last().cloned().unwrap();
        assert_eq!(pm["name"], "Post to swarm board");
        assert_eq!(pm["detail"]["text"], "@reviewer please verify");

        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_rb",
            "title": "Running read_board",
            "status": "completed",
            "rawInput": {"status": true}
        }));
        let rb = items.borrow().last().cloned().unwrap();
        assert_eq!(rb["name"], "Read swarm status");

        // MCP tool named `swarm` must NOT be misclassified as native Swarm.
        let sub_count_before = agent.subagents.len();
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_mcp_sw",
            "title": "Run swarm",
            "status": "completed",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": {"action": "add", "name": "fake"}
        }));
        assert_eq!(agent.subagents.len(), sub_count_before);

        // Truncating/rewriting a transcript after a wakeup resets `woke_at_lines` so completion isn't suppressed.
        let mut appended = std::fs::read_to_string(sub_logs.join("transcript.jsonl")).unwrap();
        for i in 1..=4 {
            appended.push_str(&format!(
                "{}\n",
                json!({"step_index":i,"type":"PLANNER_RESPONSE","status":"DONE","content":"done"})
            ));
        }
        std::fs::write(sub_logs.join("transcript.jsonl"), &appended).unwrap();
        agent.poll_subagents();
        assert_eq!(agent.subagents["call_sub"].status, "completed");
        agent.update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_wake_sub",
            "title": "default_api:send_message",
            "status": "completed",
            "rawInput": {"Recipient": sub_cid, "Message": "Re-run"}
        }));
        assert_eq!(agent.subagents["call_sub"].status, "running");
        assert_eq!(agent.subagents["call_sub"].woke_at_lines, 5);
        // Rewrite transcript shorter (1 line) -> must reset `woke_at_lines` and settle to `completed`.
        std::fs::write(
            sub_logs.join("transcript.jsonl"),
            format!(
                "{}\n",
                json!({"step_index":0,"type":"PLANNER_RESPONSE","status":"DONE","content":"rewritten"})
            ),
        )
        .unwrap();
        agent.poll_subagents();
        assert_eq!(agent.subagents["call_sub"].woke_at_lines, 0);
        assert_eq!(agent.subagents["call_sub"].status, "completed");
    }
}
