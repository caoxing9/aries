//! Installing an agent's CLI on this host, each with its own installer,
//! into `~/.local/bin` (where [`super::binary`] looks): what a person
//! would paste into a terminal, run for them.

use std::{env, path::PathBuf, process::Stdio, time::Duration};

/// How long an installer may take (a download over a slow line).
const LIMIT: Duration = Duration::from_secs(15 * 60);

/// The shell script that installs `family`'s CLI on this host, or why
/// there is none.
pub(crate) fn script(family: &str) -> Result<String, String> {
    let curl = |url: &str| format!("curl -fsSL --retry 3 {url} | bash");
    Ok(match family {
        "claude" => curl("https://claude.ai/install.sh"),
        "grok" => curl("https://x.ai/cli/unified/install.sh"),
        "antigravity" => curl("https://antigravity.google/cli/install.sh"),
        "codex" => {
            let arch = match env::consts::ARCH {
                "aarch64" => "aarch64",
                "x86_64" => "x86_64",
                other => return Err(format!("Codex has no build for {other}")),
            };
            let target = match env::consts::OS {
                "macos" => "apple-darwin",
                "linux" => "unknown-linux-musl",
                other => return Err(format!("Codex has no build for {other}")),
            };
            format!(
                "set -e; T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT; \
                 curl -fsSL --retry 3 -o \"$T/codex.tar.gz\" \
                 https://github.com/openai/codex/releases/latest/download/codex-{arch}-{target}.tar.gz; \
                 tar -xzf \"$T/codex.tar.gz\" -C \"$T\"; \
                 F=$(find \"$T\" -type f -name 'codex*' ! -name '*.tar.gz' | head -n 1); [ -n \"$F\" ]; \
                 mkdir -p \"$HOME/.local/bin\"; install -m 755 \"$F\" \"$HOME/.local/bin/codex\""
            )
        }
        // Gemini CLI comes from npm only: into `~/.local`, needing no
        // root, with the npm found on this host.
        "gemini" => {
            let npm = super::on_host("npm")
                .ok_or("Gemini CLI installs with npm: install Node.js 20 or later first")?;
            let npm = npm.display().to_string().replace('\'', "'\\''");
            format!(
                "set -e; '{npm}' install -g --prefix \"$HOME/.local\" @google/gemini-cli@latest"
            )
        }
        _ => return Err("Aries does not install this agent".to_owned()),
    })
}

/// Runs `family`'s installer; where its CLI now is, or why it is not.
pub(crate) async fn run(family: &str) -> Result<PathBuf, String> {
    let script = script(family)?;
    let home = env::var("HOME").map_err(|_| "No home folder to install into".to_owned())?;
    // The system's tools, and the folder of the npm used (its `node`).
    let mut path = "/usr/bin:/bin:/usr/sbin:/sbin".to_owned();
    if let Some(dir) = super::on_host("npm")
        .as_deref()
        .and_then(|npm| npm.parent())
    {
        path = format!("{}:{path}", dir.display());
    }
    let mut command = tokio::process::Command::new("/bin/bash");
    command
        .arg("-c")
        .arg(&script)
        .env_clear()
        .env("PATH", path)
        .env("HOME", &home)
        // Its own shell, for an installer that puts `~/.local/bin` on its `PATH`.
        .env(
            "SHELL",
            env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_owned()),
        )
        .stdin(Stdio::null())
        .kill_on_drop(true);
    for name in [
        "USER",
        "LANG",
        "TMPDIR",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Some(value) = env::var_os(name) {
            command.env(name, value);
        }
    }
    let out = tokio::time::timeout(LIMIT, command.output())
        .await
        .map_err(|_| "The installer took too long".to_owned())?
        .map_err(|error| error.to_string())?;
    if !out.status.success() {
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let last = text
            .lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty());
        return Err(last.map_or_else(
            || format!("The installer stopped ({})", out.status),
            str::to_owned,
        ));
    }
    super::binary(family)
        .ok_or_else(|| format!("The installer ran, but {family} is still not found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_family_has_an_installer_or_says_why() {
        for family in ["claude", "codex", "grok", "antigravity"] {
            assert!(script(family).unwrap().contains("curl"), "{family}");
        }
        assert!(script("nothing").is_err());
    }
}
