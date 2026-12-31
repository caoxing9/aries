use serde::{Deserialize, Serialize};
use std::{
    env,
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub(crate) enum Install {
    #[serde(rename = "claude-native")]
    ClaudeNative,
    #[serde(rename = "agy-native")]
    AgyNative,
    #[serde(rename = "brew-cask")]
    BrewCask { name: String },
    #[serde(rename = "brew-formula")]
    BrewFormula { name: String },
    #[serde(rename = "npm")]
    Npm { name: String },
}

pub(super) fn is_brew_token(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'@' | b'.' | b'_' | b'+' | b'-'))
}

fn is_npm_segment(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(super) fn is_npm_name(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix('@') {
        let Some((scope, pkg)) = rest.split_once('/') else {
            return false;
        };
        is_npm_segment(scope) && is_npm_segment(pkg)
    } else {
        is_npm_segment(value)
    }
}

fn after_assignment(line: &str) -> Option<&str> {
    let (name, value) = line.split_once('=')?;
    let mut letters = name.chars();
    let is_name = letters
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && letters.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !is_name {
        return None;
    }
    let end = match value.chars().next()? {
        quote @ ('"' | '\'') => value[1..].find(quote)? + 2,
        _ => value.find(char::is_whitespace)?,
    };
    let rest = &value[end..];
    rest.starts_with(char::is_whitespace)
        .then(|| rest.trim_start())
}

fn parse_exec_target(line: &str) -> Option<&str> {
    let mut command = line;
    while let Some(rest) = after_assignment(command) {
        command = rest;
    }
    let after_exec = command.strip_prefix("exec")?;
    if !after_exec.starts_with(char::is_whitespace) {
        return None;
    }
    let mut rest = after_exec.trim_start();
    if let Some(after_dashes) = rest.strip_prefix("--")
        && after_dashes.starts_with(char::is_whitespace)
    {
        rest = after_dashes.trim_start();
    }
    if let Some(quoted) = rest.strip_prefix('\'') {
        let (target, _) = quoted.split_once('\'')?;
        return (!target.is_empty()).then_some(target);
    }
    if let Some(quoted) = rest.strip_prefix('"') {
        let (target, _) = quoted.split_once('"')?;
        return (!target.is_empty()).then_some(target);
    }
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '\'' || c == '"')
        .unwrap_or(rest.len());
    let target = &rest[..end];
    (!target.is_empty()).then_some(target)
}

fn exec_targets(script: &str) -> impl Iterator<Item = &str> {
    script
        .starts_with("#!")
        .then(|| script.lines().map(str::trim).filter_map(parse_exec_target))
        .into_iter()
        .flatten()
}

fn read_small_script(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    fs::read_to_string(path).ok()
}

pub(crate) fn launched_program(path: &Path) -> PathBuf {
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    read_small_script(&real)
        .and_then(|script| {
            exec_targets(&script)
                .map(PathBuf::from)
                .find(|target| target.is_absolute())
        })
        .map(|target| fs::canonicalize(&target).unwrap_or(target))
        .unwrap_or(real)
}

pub(crate) fn cask_version(program: &Path) -> Option<String> {
    let path = program.to_str()?;
    let (_, cask) = path.split_once("/Caskroom/")?;
    let version = cask.split('/').nth(1)?.split(',').next()?;
    version_of(version).map(|_| version.to_owned())
}

pub(crate) fn cask_from_wrapper(script: &str) -> Option<String> {
    for target in exec_targets(script) {
        for (idx, _) in target.match_indices("/Caskroom/") {
            let after = &target[idx + "/Caskroom/".len()..];
            if let Some((cask, _)) = after.split_once('/')
                && !cask.is_empty()
                && !cask
                    .chars()
                    .any(|c| c.is_whitespace() || c == '\'' || c == '"')
                && is_brew_token(cask)
            {
                return Some(cask.to_owned());
            }
        }
    }
    None
}

pub(crate) fn install_of(path: &str) -> Option<Install> {
    let real = path.replace('\\', "/");
    if real.contains("/.local/share/claude/versions/") || real.ends_with("/.local/bin/claude.exe") {
        return Some(Install::ClaudeNative);
    }
    let after = |marker: &str| -> Option<String> {
        let idx = real.find(marker)?;
        let first = real[idx + marker.len()..].split('/').next()?;
        (!first.is_empty() && is_brew_token(first)).then(|| first.to_owned())
    };
    if let Some(name) = after("/Caskroom/") {
        return Some(Install::BrewCask { name });
    }
    if let Some(name) = after("/Cellar/") {
        return Some(Install::BrewFormula { name });
    }
    if let Some(at) = real.rfind("/node_modules/") {
        let mut parts = real[at + "/node_modules/".len()..].split('/');
        let first = parts.next().filter(|s| !s.is_empty())?;
        let name = if first.starts_with('@') {
            let second = parts.next().filter(|s| !s.is_empty())?;
            format!("{first}/{second}")
        } else {
            first.to_owned()
        };
        return Some(Install::Npm { name });
    }
    if real.ends_with("/.local/bin/agy")
        || real.contains("/antigravity/bin/agy")
        || real.contains("/.local/share/antigravity/")
        || real.ends_with("/agy/bin/agy.exe")
    {
        return Some(Install::AgyNative);
    }
    None
}

fn npm_shim_package(text: &str) -> Option<String> {
    let normalized = text.replace('\\', "/");
    for (idx, _) in normalized.match_indices("/node_modules/") {
        let after = &normalized[idx + "/node_modules/".len()..];
        let stop = |c: char| c == '/' || c == '"' || c.is_whitespace();
        let first = after.split(stop).next().unwrap_or_default();
        if first.is_empty() {
            continue;
        }
        if first.starts_with('@') && first.len() > 1 {
            let rem = &after[first.len()..];
            if let Some(after_slash) = rem.strip_prefix('/') {
                let second = after_slash.split(stop).next().unwrap_or_default();
                if !second.is_empty() {
                    return Some(format!("{first}/{second}"));
                }
            }
        }
        return Some(first.to_owned());
    }
    None
}

pub(crate) fn resolve_install(path: &Path) -> Option<Install> {
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Some(direct) = install_of(&real.to_string_lossy()) {
        return Some(direct);
    }
    let text = read_small_script(&real)?;
    if let Some(name) = cask_from_wrapper(&text) {
        return Some(Install::BrewCask { name });
    }
    let is_win_shim = real
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("ps1"));
    if is_win_shim && let Some(pkg) = npm_shim_package(&text) {
        return install_of(&format!("/node_modules/{pkg}"));
    }
    None
}

pub(crate) fn command_line(install: &Install) -> String {
    match install {
        Install::ClaudeNative => "claude update".to_owned(),
        Install::AgyNative => "agy update".to_owned(),
        Install::BrewCask { name } => format!("brew upgrade --cask {name}"),
        Install::BrewFormula { name } => format!("brew upgrade {name}"),
        Install::Npm { name } => format!("npm install -g {name}@latest"),
    }
}

pub(crate) fn version_of(text: &str) -> Option<String> {
    text.split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | 'v' | ',' | '-'))
        .find(|word| {
            let mut count = 0usize;
            let all_digits = word.split('.').all(|part| {
                count += 1;
                !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
            });
            count >= 2 && all_digits
        })
        .map(str::to_owned)
}

pub(crate) fn antigravity_manifest_target(os: &str, arch: &str, musl: bool) -> Option<String> {
    let mapped_os = match os {
        "macos" | "darwin" => "darwin",
        "linux" => "linux",
        "windows" | "win32" => "windows",
        _ => return None,
    };
    let mapped_cpu = match arch {
        "x86_64" | "x64" => "amd64",
        "aarch64" | "arm64" => "arm64",
        _ => return None,
    };
    let suffix = if mapped_os == "linux" && musl {
        "_musl"
    } else {
        ""
    };
    Some(format!("{mapped_os}_{mapped_cpu}{suffix}"))
}

pub(super) fn current_antigravity_manifest_target() -> Option<String> {
    let musl = cfg!(target_os = "linux")
        && Path::new(if cfg!(target_arch = "aarch64") {
            "/lib/libc.musl-aarch64.so.1"
        } else {
            "/lib/libc.musl-x86_64.so.1"
        })
        .exists();
    antigravity_manifest_target(env::consts::OS, env::consts::ARCH, musl)
}

pub(crate) fn npm_for(
    path: &Path,
    real: &Path,
    path_env: &OsStr,
    home: Option<&Path>,
) -> (Option<PathBuf>, Option<PathBuf>) {
    let real_str = real.to_string_lossy();
    let normalized = real_str.replace('\\', "/");
    let prefix = normalized
        .find("/lib/node_modules/")
        .filter(|&at| at > 0)
        .map(|at| PathBuf::from(&real_str[..at]));
    let mut dirs = Vec::new();
    if let Some(ref prefix_dir) = prefix {
        dirs.push(prefix_dir.join("bin"));
    }
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        dirs.push(parent.to_path_buf());
    }
    dirs.extend(super::super::npm_search_dirs(path_env, home));
    let npm = dirs
        .iter()
        .find_map(|dir| crate::platform::in_dir(dir, "npm"));
    (npm, prefix)
}
