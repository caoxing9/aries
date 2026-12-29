use serde_json::Value;
use std::{
    cmp::Ordering,
    env,
    ffi::OsStr,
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
    let path_env = env::var_os("PATH").unwrap_or_default();
    let home = env::var_os("HOME").map(PathBuf::from);
    let system_dirs = platform_system_dirs();
    let system_apps = cfg!(target_os = "macos").then(|| Path::new("/Applications"));
    on_host_in(
        provider,
        &path_env,
        home.as_deref(),
        &system_dirs,
        system_apps,
    )
}

fn platform_system_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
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
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            dirs.push(PathBuf::from(dir));
        }
    }
    dirs
}

fn on_host_in(
    provider: &str,
    path_env: &OsStr,
    home: Option<&Path>,
    system_dirs: &[PathBuf],
    system_apps: Option<&Path>,
) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::split_paths(path_env)
        .filter(|dir| dir.is_absolute())
        .collect();
    if let Some(home) = home {
        for dir in [
            ".local/bin",
            ".claude/local",
            ".bun/bin",
            ".npm-global/bin",
            ".volta/bin",
            "Library/pnpm",
            ".local/share/pnpm",
            ".yarn/bin",
            "bin",
        ] {
            dirs.push(home.join(dir));
        }
        if provider == "grok" {
            dirs.push(home.join(".grok/bin"));
        }
    }
    dirs.extend(system_dirs.iter().cloned());
    if let Some(home) = home {
        append_versioned_bin_dirs(&mut dirs, &home.join(".nvm/versions/node"), &["bin"]);
        append_versioned_bin_dirs(
            &mut dirs,
            &home.join(".local/share/fnm/node-versions"),
            &["installation/bin", "bin"],
        );
        append_versioned_bin_dirs(
            &mut dirs,
            &home.join("Library/Application Support/fnm/node-versions"),
            &["installation/bin", "bin"],
        );
    }
    if let Some(found) = dirs
        .iter()
        .find_map(|dir| crate::platform::in_dir(dir, provider))
    {
        return Some(found);
    }
    if let Some(apps_root) = system_apps {
        return macos_bundled_cli(provider, home, apps_root);
    }
    None
}

fn append_versioned_bin_dirs(dirs: &mut Vec<PathBuf>, root: &Path, suffixes: &[&str]) {
    let mut entries: Vec<(String, PathBuf)> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                entry.path(),
            )
        })
        .collect();
    entries.sort_by(|(a, _), (b, _)| compare_version_desc(a, b));
    for (_, path) in entries {
        for suffix in suffixes {
            dirs.push(path.join(suffix));
        }
    }
}

fn macos_bundled_cli(provider: &str, home: Option<&Path>, system_apps: &Path) -> Option<PathBuf> {
    if provider == "claude" {
        let root = home?.join("Library/Application Support/Claude/claude-code");
        let mut versions: Vec<(String, PathBuf)> = std::fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                )
            })
            .collect();
        versions.sort_by(|(a, _), (b, _)| compare_version_desc(a, b));
        return versions.into_iter().find_map(|(_, dir)| {
            [
                dir.join("claude.app/Contents/MacOS/claude"),
                dir.join("claude"),
            ]
            .into_iter()
            .find(|path| path.is_file())
        });
    }
    if provider == "codex" {
        let mut app_roots = vec![system_apps.to_path_buf()];
        if let Some(home) = home {
            app_roots.push(home.join("Applications"));
        }
        for apps_root in app_roots {
            for app in ["ChatGPT.app", "Codex.app"] {
                let resources = apps_root.join(app).join("Contents/Resources");
                for candidate in [
                    resources.join("codex-cli/bin/codex"),
                    resources.join("codex"),
                ] {
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    None
}

fn version_key(name: &str) -> Vec<u64> {
    name.strip_prefix('v')
        .unwrap_or(name)
        .split('.')
        .map(|part| {
            let digits = part
                .split(|c: char| !c.is_ascii_digit())
                .next()
                .unwrap_or_default();
            digits.parse::<u64>().unwrap_or(0)
        })
        .collect()
}

fn cmp_version(a: &[u64], b: &[u64]) -> Ordering {
    let len = a.len().max(b.len());
    for i in 0..len {
        let ord = a
            .get(i)
            .copied()
            .unwrap_or(0)
            .cmp(&b.get(i).copied().unwrap_or(0));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

fn compare_version_desc(a: &str, b: &str) -> Ordering {
    cmp_version(&version_key(b), &version_key(a)).then_with(|| b.cmp(a))
}

pub(crate) fn executable(family: &str, settings: &Value) -> Option<PathBuf> {
    let explicit = settings.pointer("/command/0").and_then(Value::as_str);
    let default_bin = super::super::registry::spec_by_name(family).map(|spec| spec.binary_name);
    if explicit.is_none() || explicit == Some(family) || explicit == default_bin {
        return binary(family);
    }
    explicit
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, "#!/bin/sh\n").unwrap();
    }

    fn bin_name(name: &str) -> String {
        if cfg!(windows) {
            format!("{name}.exe")
        } else {
            name.to_owned()
        }
    }

    #[test]
    fn semver_sorting_orders_newest_first() {
        let mut versions = vec!["v18.20.4", "v22.2.0", "v22.10.0", "v20.11.0", "default"];
        versions.sort_by(|a, b| compare_version_desc(a, b));
        assert_eq!(
            versions,
            ["v22.10.0", "v22.2.0", "v20.11.0", "v18.20.4", "default"]
        );

        let mut claude_versions = vec!["2.1.9", "2.1.10", "2.0.75", "10.0.0"];
        claude_versions.sort_by(|a, b| compare_version_desc(a, b));
        assert_eq!(claude_versions, ["10.0.0", "2.1.10", "2.1.9", "2.0.75"]);
    }

    #[test]
    fn discovers_pnpm_yarn_and_home_bin_directories() {
        for rel in ["Library/pnpm", ".local/share/pnpm", ".yarn/bin", "bin"] {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            let expected = home.join(rel).join(bin_name("codex"));
            touch(&expected);
            let found = on_host_in("codex", OsStr::new(""), Some(home), &[], None);
            assert_eq!(found.as_deref(), Some(expected.as_path()), "{rel}");
        }
    }

    #[test]
    fn discovers_fnm_and_nvm_node_versions_newest_first() {
        for (root, suffix) in [
            (".nvm/versions/node", "bin"),
            (".local/share/fnm/node-versions", "installation/bin"),
            (
                "Library/Application Support/fnm/node-versions",
                "installation/bin",
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            let older = home
                .join(root)
                .join("v20.9.0")
                .join(suffix)
                .join(bin_name("claude"));
            let mid = home
                .join(root)
                .join("v22.2.0")
                .join(suffix)
                .join(bin_name("claude"));
            let newest = home
                .join(root)
                .join("v22.10.0")
                .join(suffix)
                .join(bin_name("claude"));
            touch(&older);
            touch(&mid);
            touch(&newest);
            let found = on_host_in("claude", OsStr::new(""), Some(home), &[], None);
            assert_eq!(found.as_deref(), Some(newest.as_path()), "{root}");
        }
    }

    #[test]
    fn discovers_macos_claude_desktop_bundled_cli_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let apps = home.join("fake-apps");
        let base = home.join("Library/Application Support/Claude/claude-code");

        let older_direct = base.join("2.1.9/claude");
        let newer_direct = base.join("2.1.10/claude");
        let newer_app = base.join("2.1.10/claude.app/Contents/MacOS/claude");
        fs::create_dir_all(base.join("2.1.11")).unwrap();
        touch(&older_direct);
        touch(&newer_direct);
        assert_eq!(
            on_host_in("claude", OsStr::new(""), Some(home), &[], Some(&apps)).as_deref(),
            Some(newer_direct.as_path())
        );

        touch(&newer_app);
        assert_eq!(
            on_host_in("claude", OsStr::new(""), Some(home), &[], Some(&apps)).as_deref(),
            Some(newer_app.as_path())
        );

        let local_bin = home.join(".local/bin").join(bin_name("claude"));
        touch(&local_bin);
        assert_eq!(
            on_host_in("claude", OsStr::new(""), Some(home), &[], Some(&apps)).as_deref(),
            Some(local_bin.as_path())
        );
    }

    #[test]
    fn discovers_macos_chatgpt_and_codex_app_bundled_cli() {
        let cases = [
            (
                "system-chatgpt-nested",
                true,
                "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
            ),
            (
                "system-chatgpt-flat",
                true,
                "ChatGPT.app/Contents/Resources/codex",
            ),
            (
                "system-codex-nested",
                true,
                "Codex.app/Contents/Resources/codex-cli/bin/codex",
            ),
            (
                "system-codex-flat",
                true,
                "Codex.app/Contents/Resources/codex",
            ),
            (
                "user-chatgpt-nested",
                false,
                "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
            ),
            (
                "user-chatgpt-flat",
                false,
                "ChatGPT.app/Contents/Resources/codex",
            ),
            (
                "user-codex-nested",
                false,
                "Codex.app/Contents/Resources/codex-cli/bin/codex",
            ),
            (
                "user-codex-flat",
                false,
                "Codex.app/Contents/Resources/codex",
            ),
        ];
        for (label, in_system, rel) in cases {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path().join("home");
            let system_apps = dir.path().join("Applications");
            let expected = if in_system {
                system_apps.join(rel)
            } else {
                home.join("Applications").join(rel)
            };
            touch(&expected);
            let found = on_host_in(
                "codex",
                OsStr::new(""),
                Some(&home),
                &[],
                Some(&system_apps),
            );
            assert_eq!(found.as_deref(), Some(expected.as_path()), "{label}");
        }
    }
}
