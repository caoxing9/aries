use serde_json::Value;
use std::{
    env,
    path::{Path, PathBuf},
};

pub(crate) fn aries_bin(home: &Path) -> PathBuf {
    let candidate = home.join("bin").join("aries");
    #[cfg(unix)]
    {
        candidate
    }
    #[cfg(not(unix))]
    {
        if candidate.is_file() {
            candidate
        } else {
            env::current_exe().unwrap_or(candidate)
        }
    }
}

pub(crate) fn binary(provider: &str) -> Option<PathBuf> {
    let bin = super::super::registry::spec_by_name(provider)?.binary_name;
    on_host(bin)
}

pub(crate) fn on_host(provider: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .collect();
    let home = env::var_os("HOME").map(PathBuf::from);
    if let Some(home) = &home {
        for dir in [
            ".local/bin",
            ".claude/local",
            ".bun/bin",
            ".npm-global/bin",
            ".volta/bin",
        ] {
            dirs.push(home.join(dir));
        }
        if provider == "grok" {
            dirs.push(home.join(".grok/bin"));
        }
    }
    if cfg!(windows) {
        if let Some(roaming) = env::var_os("APPDATA").map(PathBuf::from) {
            dirs.push(roaming.join("npm"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            dirs.push(
                local
                    .join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin"),
            );
            dirs.push(local.join("agy").join("bin"));
        }
        if let Some(programs) = env::var_os("ProgramFiles").map(PathBuf::from) {
            dirs.push(programs.join("nodejs"));
        }
    } else {
        for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
            dirs.push(PathBuf::from(dir));
        }
    }
    if let Some(home) = &home {
        let mut nodes: Vec<PathBuf> = std::fs::read_dir(home.join(".nvm/versions/node"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join("bin"))
            .collect();
        nodes.sort_by_key(|path| std::cmp::Reverse(node_version(path)));
        dirs.extend(nodes);
    }
    if let Some(found) = dirs
        .iter()
        .find_map(|dir| crate::platform::in_dir(dir, provider))
    {
        return Some(found);
    }
    if cfg!(target_os = "macos") && provider == "codex" {
        for app in ["ChatGPT", "Codex"] {
            let path = PathBuf::from(format!(
                "/Applications/{app}.app/Contents/Resources/codex-cli/bin/codex"
            ));
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn node_version(path: &Path) -> Vec<u64> {
    path.components()
        .filter_map(|part| part.as_os_str().to_str()?.strip_prefix('v'))
        .find_map(|version| version.split('.').map(|n| n.parse().ok()).collect())
        .unwrap_or_default()
}

pub(crate) fn executable(family: &str, settings: &Value) -> Option<PathBuf> {
    let explicit = settings.pointer("/command/0").and_then(Value::as_str);
    if explicit.is_none() || explicit == Some(family) {
        return binary(family);
    }
    explicit
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
}
