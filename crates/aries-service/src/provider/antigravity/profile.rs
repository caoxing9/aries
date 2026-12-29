use super::catalog::models;
use serde_json::{Value, json};
use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};

pub(crate) const PROGRAM: &str = "agy";
pub(crate) const HOME_VAR: &str = "GEMINI_HOME";
pub(crate) const DEFAULT_HOME: &str = ".aries/providers/antigravity/default";
pub(crate) const APP_DATA: &str = "antigravity-acp";
const TOKEN_FILES: [&str; 2] = ["antigravity-oauth-token", "acp_token.json"];
pub(crate) const AUTH_STATE_FILE: &str = "aries-auth.json";
pub(super) const PLAN_FILE: &str = "aries-plan.json";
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
pub(super) const REMOVED_CODE_LOGIN: &[&str] = &[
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
pub(super) const LINK_MARK: &str = "__ARIES_ANTIGRAVITY_SIGN_IN__";
pub(super) const LINK_LINE: &str = "Open the following link to authenticate the ACP server: ";
pub(super) const CODE_REDIRECT_URI: &str = "https://antigravity.google/oauth-callback";
pub(super) const STOP_WAIT: Duration = Duration::from_secs(15);
pub(super) const DETACHED_SETTLE: Duration = Duration::from_secs(2);
pub(super) const DETACHED_QUIET: Duration = Duration::from_secs(6);
pub(super) const DETACHED_TOOL_WAIT: Duration = Duration::from_secs(60);
pub(super) const SUBAGENT_POLL: Duration = Duration::from_secs(2);
pub(super) const METHODS: [&str; 4] = [
    "oauth-personal",
    "oauth-business",
    "gemini-api-key",
    "agent-platform",
];
pub(super) const NOT_SIGNED_IN: &str =
    "Antigravity is not signed in: sign it in under Settings › Agents, then send this again";

#[cfg(unix)]
const USER_CONFIG_LINKS: [&str; 6] = [
    "AGENTS.md",
    "GEMINI.md",
    "skills",
    "config/skills",
    "antigravity-cli/skills",
    "config/skills.json",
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

pub(super) fn save_auth_state(home: &Path, method: &str, status: &str) {
    let dir = home.join(APP_DATA);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(
        dir.join(AUTH_STATE_FILE),
        format!("{}\n", json!({"status": status, "authMethod": method})),
    );
}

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

pub(crate) fn auth_status(settings: &Value) -> Value {
    let method = method(settings);
    let dir = home(settings);
    let non_empty = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    let recorded = dir.as_deref().and_then(|h| read_auth_state(h, method));
    let has_models = !models(settings).is_empty();
    let token_file = dir.as_deref().is_some_and(has_token);
    let status = match method {
        "gemini-api-key" => {
            if !non_empty(&settings["env"]["GEMINI_API_KEY"])
                || recorded.as_deref() == Some("unauthenticated")
            {
                "unauthenticated"
            } else if recorded.as_deref() == Some("authenticated") || has_models {
                "authenticated"
            } else {
                "unknown"
            }
        }
        "agent-platform" => {
            if (!non_empty(&settings["env"]["GOOGLE_API_KEY"])
                && !non_empty(&settings["gcp"]["project"]))
                || recorded.as_deref() == Some("unauthenticated")
            {
                "unauthenticated"
            } else if recorded.as_deref() == Some("authenticated") || has_models {
                "authenticated"
            } else {
                "unknown"
            }
        }
        "oauth-personal" => {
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
    json!({"loggedIn": signed, "authStatus": status, "authMethod": method,
        "configDirectory": dir.map(|home| home.display().to_string())})
}

pub(super) fn profile_settings(settings: &Value, method: &str) -> Value {
    let mut said = json!({"auth": {"type": method}});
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

pub(crate) fn sanitized_settings(settings: &Value, method: &str) -> Value {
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
                _ => !REMOVED.contains(&upper.as_str()),
            }
        });
    }
    clean
}

#[cfg(unix)]
pub(super) fn link_user_config(profile: &Path, user_gemini: &Path) {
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
                if std::fs::remove_dir(&link).is_err() {
                    continue;
                }
            }
            Ok(_) => continue,
            Err(_) => {}
        }
        if let Some(parent) = link.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::os::unix::fs::symlink(&target, &link);
    }
}

#[cfg(not(unix))]
pub(super) fn link_user_config(_profile: &Path, _user_gemini: &Path) {}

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

pub(super) struct RunDir(pub(super) Option<PathBuf>);

impl Drop for RunDir {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            remove_dirs_bg(vec![dir]);
        }
    }
}

pub(super) fn prepare(home: &Path, settings: &Value, method: &str) -> io::Result<PathBuf> {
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
pub(super) fn private(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
pub(super) fn private(_path: &Path, _mode: u32) -> io::Result<()> {
    Ok(())
}

pub(super) fn environment(
    home: &Path,
    run: &Path,
    browser: &Path,
    method: &str,
) -> Vec<(String, String)> {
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
    let browser = browser.display().to_string();
    if !browser.contains(':') {
        env.push(("BROWSER".to_owned(), browser));
    }
    env
}

pub(super) fn supported(version: &str) -> bool {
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

pub(super) fn needs_sign_in(code: i64, said: &str) -> bool {
    code == -32000 || (code == -32603 && said.contains("No browser is available here"))
}

pub(super) fn auth_error(code: i64, said: String, method: &str) -> String {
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

pub(super) fn forget_account(home: &Path) {
    let _ = std::fs::remove_file(home.join(APP_DATA).join("aries-models.json"));
    let _ = std::fs::remove_file(home.join(APP_DATA).join(PLAN_FILE));
}
