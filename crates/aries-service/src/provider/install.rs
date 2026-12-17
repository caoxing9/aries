//! Installing an agent's CLI on this host, each with its own installer,
//! into `~/.local/bin` (where [`super::binary`] looks): what a person
//! would paste into a terminal, run for them. On Windows the vendors'
//! PowerShell installers, each into its own folder [`super::on_host`]
//! looks in.

use std::{env, path::PathBuf, process::Stdio, time::Duration};

/// How long an installer may take (a download over a slow line).
const LIMIT: Duration = Duration::from_secs(15 * 60);

/// The script that installs `family`'s CLI on this host (for `bash`, or on
/// Windows for PowerShell), or why there is none.
pub(crate) fn script(family: &str) -> Result<String, String> {
    if cfg!(windows) {
        windows_script(family)
    } else {
        unix_script(family)
    }
}

fn unix_script(family: &str) -> Result<String, String> {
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
        // DeepSeek Harness too: its `acp` profile is in 0.3.0-rc.3 and later.
        "dsh" => {
            let npm = super::on_host("npm")
                .ok_or("DeepSeek Harness installs with npm: install Node.js 24 or later first")?;
            let npm = npm.display().to_string().replace('\'', "'\\''");
            format!("set -e; '{npm}' install -g --prefix \"$HOME/.local\" @deepseek-ai/dsh@latest")
        }
        _ => return Err("Aries does not install this agent".to_owned()),
    })
}

/// Each vendor's own Windows installer, as its docs give it: Claude Code
/// into `~\.local\bin`, Codex into `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`,
/// Grok Build into `~\.grok\bin`, Antigravity's `agy` into
/// `%LOCALAPPDATA%\agy\bin`; Gemini CLI with npm into its global folder
/// (`%APPDATA%\npm`, no administrator needed).
fn windows_script(family: &str) -> Result<String, String> {
    let irm = |url: &str| format!("irm {url} | iex");
    Ok(match family {
        "claude" => irm("https://claude.ai/install.ps1"),
        "codex" => irm("https://chatgpt.com/codex/install.ps1"),
        "grok" => irm("https://x.ai/cli/unified/install.ps1"),
        "antigravity" => irm("https://antigravity.google/cli/install.ps1"),
        "gemini" => {
            let npm = super::on_host("npm")
                .ok_or("Gemini CLI installs with npm: install Node.js 20 or later first")?;
            let npm = npm.display().to_string().replace('\'', "''");
            format!(
                "& '{npm}' install -g @google/gemini-cli@latest; \
                 if ($LASTEXITCODE -ne 0) {{ throw \"npm stopped ($LASTEXITCODE)\" }}"
            )
        }
        "dsh" => {
            let npm = super::on_host("npm")
                .ok_or("DeepSeek Harness installs with npm: install Node.js 24 or later first")?;
            let npm = npm.display().to_string().replace('\'', "''");
            format!(
                "& '{npm}' install -g @deepseek-ai/dsh@latest; \
                 if ($LASTEXITCODE -ne 0) {{ throw \"npm stopped ($LASTEXITCODE)\" }}"
            )
        }
        _ => return Err("Aries does not install this agent".to_owned()),
    })
}

/// Runs `family`'s installer; where its CLI now is, or why it is not.
pub(crate) async fn run(family: &str) -> Result<PathBuf, String> {
    let script = script(family)?;
    env::var_os("HOME").ok_or_else(|| "No home folder to install into".to_owned())?;
    let mut command = if cfg!(windows) {
        crate::platform::powershell(&script)
    } else {
        let mut command = tokio::process::Command::new("/bin/bash");
        command.arg("-c").arg(&script);
        command
    };
    // The system's tools, and the folder of the npm used (its `node`).
    let npm = super::on_host("npm");
    crate::platform::installer_env(&mut command, npm.as_deref().and_then(|npm| npm.parent()));
    command.stdin(Stdio::null()).kill_on_drop(true);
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
            assert!(unix_script(family).unwrap().contains("curl"), "{family}");
            assert!(
                windows_script(family).unwrap().starts_with("irm https://"),
                "{family}"
            );
        }
        assert!(script("nothing").is_err());
        assert!(windows_script("nothing").is_err());
    }
}
