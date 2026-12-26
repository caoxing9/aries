//! The service's own environment, cleared of what is not the host's.
//!
//! Whatever starts the service hands it an environment, and everything
//! the service starts (agents, terminals, account queries) gets it in
//! turn. Started from inside an agent's session (a terminal an agent
//! runs, an app launched by one), that environment carries the session's
//! own routing: its endpoint and token, its sandbox flags, its ids. An
//! agent started with those would answer to that session's account, not
//! the one the host's `claude` or `codex` is signed in to.
//!
//! So an agent runs on what its CLI is signed in to and configured with
//! in its own files, and another endpoint is a provider's `env` in the
//! service's config, named there on purpose.

use std::{
    env,
    ffi::OsStr,
    path::{Component, Path},
};

/// Whether `name` routes, credentials or marks an agent session: all of
/// `ANTHROPIC_*`, `CLAUDE_CODE_*`, `CLAUDE_AGENT_*` and `CODEX_*`, and
/// the session's own `CLAUDECODE`, `CLAUDE_EFFORT` and `CLAUDE_PID`.
/// `CLAUDE_CONFIG_DIR` and `CODEX_HOME` stay: they say where the host
/// keeps a CLI's files, which is the host's to say.
pub fn foreign(name: &str) -> bool {
    if matches!(name, "CODEX_HOME" | "CLAUDE_CONFIG_DIR") {
        return false;
    }
    matches!(name, "CLAUDECODE" | "CLAUDE_EFFORT" | "CLAUDE_PID")
        || [
            "ANTHROPIC_",
            "CLAUDE_CODE_",
            "CLAUDE_AGENT_",
            "CODEX_",
            "ANTIGRAVITY_",
            "AGY_ACP_",
            "AGY_CLI_",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

fn path_segments(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect()
}

fn is_within_dir(path: &Path, root: &Path) -> bool {
    if path.starts_with(root) {
        return true;
    }
    match (std::fs::canonicalize(path), std::fs::canonicalize(root)) {
        (Ok(canon_path), Ok(canon_root)) => canon_path.starts_with(canon_root),
        _ => false,
    }
}

pub fn is_ephemeral_provider_run_dir(path: &Path) -> bool {
    let matches_segments = |candidate: &Path| {
        let parts = path_segments(candidate);
        parts.windows(4).any(|window| {
            window[0] == "providers"
                && window[1] == "antigravity"
                && !window[2].is_empty()
                && window[3] == "runs"
        }) || parts.windows(5).any(|window| {
            window[0] == ".aries"
                && window[1] == "providers"
                && !window[2].is_empty()
                && !window[3].is_empty()
                && window[4] == "runs"
        })
    };
    matches_segments(path)
        || std::fs::canonicalize(path)
            .ok()
            .is_some_and(|resolved| matches_segments(&resolved))
}

pub fn is_provider_profile_dir(path: &Path) -> bool {
    let matches_segments = |candidate: &Path| {
        let parts = path_segments(candidate);
        parts.windows(3).any(|window| {
            window[0] == "providers" && window[1] == "antigravity" && !window[2].is_empty()
        }) || parts.windows(4).any(|window| {
            window[0] == ".aries"
                && window[1] == "providers"
                && !window[2].is_empty()
                && !window[3].is_empty()
        })
    };
    matches_segments(path)
        || std::fs::canonicalize(path)
            .ok()
            .is_some_and(|resolved| matches_segments(&resolved))
}

pub fn is_provider_browser_script(path: &Path, gemini_home: Option<&OsStr>) -> bool {
    if let Some(home) = gemini_home.filter(|value| !value.is_empty()) {
        let expected = Path::new(home).join("browser");
        if path == expected {
            return true;
        }
        if let (Ok(canon_path), Ok(canon_expected)) = (
            std::fs::canonicalize(path),
            std::fs::canonicalize(&expected),
        ) && canon_path == canon_expected
        {
            return true;
        }
    }
    path.file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| name.eq_ignore_ascii_case("browser"))
        && path.parent().is_some_and(is_provider_profile_dir)
}

fn is_temp_dir_under_gemini_runs(path: &Path, gemini_home: Option<&OsStr>) -> bool {
    gemini_home
        .filter(|value| !value.is_empty())
        .is_some_and(|home| is_within_dir(path, &Path::new(home).join("runs")))
}

pub fn should_reset_temp_dir(value: &OsStr, gemini_home: Option<&OsStr>) -> bool {
    if value.is_empty() {
        return true;
    }
    let path = Path::new(value);
    if !path.is_absolute() || !path.is_dir() {
        return true;
    }
    is_ephemeral_provider_run_dir(path) || is_temp_dir_under_gemini_runs(path, gemini_home)
}

pub fn should_remove_gemini_home(
    gemini_home: &OsStr,
    temp_dirs: &[Option<&OsStr>],
    browser: Option<&OsStr>,
) -> bool {
    if is_provider_profile_dir(Path::new(gemini_home)) {
        return true;
    }
    if temp_dirs.iter().flatten().any(|dir| {
        !dir.is_empty() && is_temp_dir_under_gemini_runs(Path::new(dir), Some(gemini_home))
    }) {
        return true;
    }
    browser.is_some_and(|script| {
        !script.is_empty() && is_provider_browser_script(Path::new(script), Some(gemini_home))
    })
}

pub fn daemon_session_var(name: &str) -> bool {
    matches!(
        name,
        "ARIES_AGENT_ID"
            | "ARIES_AGENT_TOKEN"
            | "ARIES_MEMORY_TOKEN"
            | "ARIES_TODO_TOKEN"
            | "ARIES_FOLDER_TOKEN"
            | "ARIES_READY_PROVIDERS"
            | "ARIES_WORKTREE_DIR"
            | "ARIES_RUN_ID"
            | "ARIES_RUN_TOKEN"
            | "ARIES_AUTOMATION_ID"
            | "ARIES_EVENT"
            | "ARIES_EVENT_ID"
            | "ARIES_ACTION"
            | "ARIES_TEXT"
            | "ARIES_FOLLOW_UP"
            | "ARIES_PLUGIN_DATA"
            | "ARIES_PLUGIN_DIR"
            | "ARIES_PROJECT_DIR"
            | "ARIES_SOURCE_DIR"
    ) || name.starts_with("ARIES_PARAM_")
        || name.starts_with("ARIES_VAR_")
        || name.starts_with("BROWSER_USE_ACCESS_")
}

pub fn scrub_daemon() {
    let gemini_home = env::var_os("GEMINI_HOME");
    let tmp_values = [
        env::var_os("TMPDIR"),
        env::var_os("TMP"),
        env::var_os("TEMP"),
    ];
    let browser = env::var_os("BROWSER");
    let mut remove: Vec<std::ffi::OsString> = env::vars_os()
        .map(|(name, _)| name)
        .filter(|name| name.to_str().is_some_and(daemon_session_var))
        .collect();
    for (key, value) in ["TMPDIR", "TMP", "TEMP"].into_iter().zip(tmp_values.iter()) {
        if let Some(value) = value
            && should_reset_temp_dir(value, gemini_home.as_deref())
        {
            remove.push(key.into());
        }
    }
    if let Some(ref value) = browser
        && is_provider_browser_script(Path::new(value), gemini_home.as_deref())
    {
        remove.push("BROWSER".into());
    }
    if let Some(ref value) = gemini_home {
        let refs = [
            tmp_values[0].as_deref(),
            tmp_values[1].as_deref(),
            tmp_values[2].as_deref(),
        ];
        if should_remove_gemini_home(value, &refs, browser.as_deref()) {
            remove.push("GEMINI_HOME".into());
        }
    }
    for name in remove {
        unsafe { env::remove_var(name) }
    }
}

/// Removes them from this process, so nothing started from it has them.
/// Call before the runtime starts: the environment is not safe to change
/// once another thread may read it.
pub fn scrub() {
    let names: Vec<_> = env::vars_os()
        .map(|(name, _)| name)
        .filter(|name| name.to_str().is_some_and(foreign))
        .collect();
    for name in names {
        // SAFETY: called from `main` before the runtime, so no other
        // thread exists to read the environment while it changes.
        unsafe { env::remove_var(name) }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        daemon_session_var, foreign, is_ephemeral_provider_run_dir, is_provider_browser_script,
        is_provider_profile_dir, should_remove_gemini_home, should_reset_temp_dir,
    };
    use std::{ffi::OsStr, path::Path};

    #[test]
    fn a_session_s_routing_goes_and_the_host_s_locations_stay() {
        for name in [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_CHILD_SESSION",
            "CLAUDECODE",
            "CLAUDE_EFFORT",
            "CODEX_SANDBOX_NETWORK_DISABLED",
            "CODEX_THREAD_ID",
            "ANTIGRAVITY_AGENT",
            "ANTIGRAVITY_CONVERSATION_ID",
            "ANTIGRAVITY_SOURCE_METADATA",
            "AGY_ACP_FORCE_FILE_STORAGE",
            "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
            "AGY_CLI_DISABLE_AUTO_UPDATE",
        ] {
            assert!(foreign(name), "{name}");
        }
        for name in [
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
            "OPENAI_API_KEY",
            "PATH",
            "HOME",
        ] {
            assert!(!foreign(name), "{name}");
        }
    }

    #[test]
    fn daemon_temp_dir_resets_ephemeral_provider_runs_and_missing_dirs() {
        #[cfg(unix)]
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        #[cfg(not(unix))]
        let dir = tempfile::tempdir().unwrap();
        let existing_run = dir
            .path()
            .join(".aries/providers/antigravity/parker/runs/bcecf67b-2406-46fc-a8aa-f69899f88552");
        std::fs::create_dir_all(&existing_run).unwrap();
        assert!(is_ephemeral_provider_run_dir(&existing_run));
        assert!(should_reset_temp_dir(existing_run.as_os_str(), None));

        let custom_home = dir.path().join("custom-agy");
        let custom_run = custom_home.join("runs/run-1");
        std::fs::create_dir_all(&custom_run).unwrap();
        assert!(should_reset_temp_dir(
            custom_run.as_os_str(),
            Some(custom_home.as_os_str())
        ));

        let missing = dir.path().join("deleted-tmp");
        assert!(should_reset_temp_dir(missing.as_os_str(), None));
        assert!(should_reset_temp_dir(OsStr::new(""), None));

        let healthy = dir.path().join("system-tmp");
        std::fs::create_dir_all(&healthy).unwrap();
        assert!(!should_reset_temp_dir(
            healthy.as_os_str(),
            Some(custom_home.as_os_str())
        ));
        assert!(should_reset_temp_dir(OsStr::new("."), None));
        assert!(should_reset_temp_dir(OsStr::new("relative-tmp"), None));

        #[cfg(unix)]
        {
            let link = dir.path().join("tmp-link");
            std::os::unix::fs::symlink(&existing_run, &link).unwrap();
            assert!(should_reset_temp_dir(link.as_os_str(), None));
        }

        assert!(should_remove_gemini_home(
            custom_home.as_os_str(),
            &[Some(custom_run.as_os_str())],
            None
        ));
        assert!(should_remove_gemini_home(
            custom_home.as_os_str(),
            &[],
            Some(custom_home.join("browser").as_os_str())
        ));
        assert!(!should_remove_gemini_home(
            custom_home.as_os_str(),
            &[Some(healthy.as_os_str())],
            Some(OsStr::new("/usr/bin/open"))
        ));
    }

    #[test]
    fn daemon_session_scrub_strips_agent_tokens_and_provider_wrappers_only() {
        for name in [
            "ARIES_AGENT_ID",
            "ARIES_AGENT_TOKEN",
            "ARIES_MEMORY_TOKEN",
            "ARIES_TODO_TOKEN",
            "ARIES_READY_PROVIDERS",
            "ARIES_PARAM_REPOS",
            "ARIES_VAR_FOO",
            "BROWSER_USE_ACCESS_PIPE_PATH",
        ] {
            assert!(daemon_session_var(name), "{name}");
        }
        for name in [
            "ARIES_SERVICE_HOME",
            "ARIES_SERVICE_LISTEN",
            "ARIES_BUNDLED_PLUGINS",
            "ARIES_CUA_DRIVER_PATH",
            "ARIES_AUTO_RETRY",
            "PATH",
            "HOME",
        ] {
            assert!(!daemon_session_var(name), "{name}");
        }

        let profile = Path::new("/Users/me/.aries/providers/antigravity/parker");
        assert!(is_provider_profile_dir(profile));
        assert!(is_provider_browser_script(&profile.join("browser"), None));
        assert!(is_provider_browser_script(
            Path::new("/custom/agy/browser"),
            Some(OsStr::new("/custom/agy"))
        ));
        assert!(!is_provider_browser_script(
            Path::new("/usr/bin/open"),
            Some(OsStr::new("/custom/agy"))
        ));
    }
}
