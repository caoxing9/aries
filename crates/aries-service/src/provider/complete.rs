//! Single-turn, non-interactive text completion through the user's configured
//! provider CLIs, using only each CLI's public, documented flags.
//!
//! No session files are persisted (`--no-session-persistence`, `--ephemeral`),
//! tools are disabled or restricted to read-only, and every process is bounded
//! by a timeout and `kill_on_drop(true)`.

use serde_json::Value;
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Provider families with a documented, non-interactive single-turn mode.
pub const FAMILIES: [&str; 4] = ["claude", "codex", "antigravity", "gemini"];

/// Maximum stdout/stderr bytes read from a single-turn completion process.
const MAX_OUTPUT_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug)]
pub struct Target {
    pub provider: String,
    pub family: &'static str,
    pub model: Option<String>,
    pub settings: Value,
}

fn is_fast_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.contains("haiku")
        || lower.contains("mini")
        || lower.contains("flash")
        || lower.contains("lite")
        || lower.contains("fast")
}

/// Picks a fast, low-cost model from the provider's known catalog when the
/// user left the model on automatic selection.
fn pick_fast_model(family: &str, settings: &Value) -> Option<String> {
    let list = crate::models::list(family, settings);
    list.iter()
        .filter_map(|m| m["id"].as_str())
        .find(|id| !id.is_empty() && !id.contains('/') && is_fast_model(id))
        .map(str::to_owned)
}

fn candidate_target(
    config: &Value,
    provider_id: &str,
    model_override: Option<&str>,
) -> Option<Target> {
    let settings = config["providers"]
        .get(provider_id)
        .cloned()
        .unwrap_or(Value::Null);
    if settings["enabled"] == false {
        return None;
    }
    let family = super::family(provider_id, &settings)?;
    if !FAMILIES.contains(&family) {
        return None;
    }
    super::executable(family, &settings)?;
    let model = model_override
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_owned)
        .or_else(|| pick_fast_model(family, &settings));
    Some(Target {
        provider: provider_id.to_owned(),
        family,
        model,
        settings,
    })
}

/// Resolves which provider and model to run a lightweight completion on.
///
/// Order:
/// 1. Explicit `preferred_provider` (if set, fails cleanly rather than
///    silently switching providers if unavailable).
/// 2. The host's `metadataGeneration.providers[0]` setting, when supported.
/// 3. First installed and enabled provider in `FAMILIES` (configured accounts
///    and built-ins alike).
pub fn resolve(
    config: &Value,
    preferred_provider: Option<&str>,
    preferred_model: Option<&str>,
) -> Result<Target, String> {
    if let Some(provider_id) = preferred_provider.map(str::trim).filter(|s| !s.is_empty()) {
        return candidate_target(config, provider_id, preferred_model).ok_or_else(|| {
            format!("Selected provider “{provider_id}” is disabled, unavailable, or unsupported")
        });
    }

    if let Some(meta) = config.pointer("/metadataGeneration/providers/0")
        && let Some(provider_id) = meta["provider"].as_str().filter(|s| !s.is_empty())
    {
        let model = meta["model"].as_str();
        if let Some(target) = candidate_target(config, provider_id, model) {
            return Ok(target);
        }
    }

    let mut ids: Vec<String> = FAMILIES.iter().map(|s| (*s).to_owned()).collect();
    if let Some(map) = config["providers"].as_object() {
        for key in map.keys() {
            if !ids.iter().any(|existing| existing == key) {
                ids.push(key.clone());
            }
        }
    }
    for provider_id in ids {
        if let Some(target) = candidate_target(config, &provider_id, None) {
            return Ok(target);
        }
    }
    Err("No installed provider on this host supports habit suggestions".into())
}

/// Reads from `reader` until EOF, retaining at most `limit` bytes in memory
/// while draining any excess bytes so the child process never blocks on a full pipe.
async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if kept.len() < limit {
                    let take = n.min(limit - kept.len());
                    kept.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
    kept
}

/// Runs a single-turn completion and returns the assistant's text reply.
pub async fn text(
    target: &Target,
    system: &str,
    prompt: &str,
    limit: Duration,
) -> Result<String, String> {
    let mut settings = target.settings.clone();
    let mut extra_env: Vec<(String, String)> = Vec::new();
    let mut removed: &[&str] = &[];
    let mut codex_out_file: Option<tempfile::NamedTempFile> = None;
    let mut args: Vec<String> = Vec::new();
    let stdin_payload: String;

    match target.family {
        "claude" => {
            args.extend(
                [
                    "-p",
                    "--output-format",
                    "text",
                    "--no-session-persistence",
                    "--tools",
                    "",
                    "--disable-slash-commands",
                    "--setting-sources",
                    "user",
                    "--system-prompt",
                    system,
                ]
                .map(str::to_owned),
            );
            if let Some(model) = target.model.as_deref().filter(|m| !m.is_empty()) {
                args.extend(["--model".to_owned(), model.to_owned()]);
            }
            stdin_payload = prompt.to_owned();
        }
        "codex" => {
            super::codex::share(&settings);
            let out = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
            let out_path = out.path().to_string_lossy().into_owned();
            codex_out_file = Some(out);
            args.extend(
                [
                    "exec",
                    "--ephemeral",
                    "--skip-git-repo-check",
                    "--sandbox",
                    "read-only",
                    "--no-read-memories",
                    "--color",
                    "never",
                    "-o",
                    &out_path,
                ]
                .map(str::to_owned),
            );
            if let Some(model) = target.model.as_deref().filter(|m| !m.is_empty()) {
                args.extend(["-m".to_owned(), model.to_owned()]);
            }
            args.push("-".to_owned());
            stdin_payload = format!("{system}\n\n{prompt}");
        }
        "antigravity" => {
            let method = super::antigravity::method(&settings);
            settings = super::antigravity::sanitized_settings(&settings, method);
            removed = super::antigravity::REMOVED;
            if let Some(home) = super::antigravity::home(&target.settings) {
                extra_env.push((
                    super::antigravity::HOME_VAR.to_owned(),
                    home.display().to_string(),
                ));
            }
            extra_env.push(("AGY_ACP_FORCE_FILE_STORAGE".to_owned(), "1".to_owned()));
            extra_env.push(("AGY_CLI_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned()));
            if method == "oauth-personal" {
                let ssh = std::env::var("SSH_CONNECTION")
                    .ok()
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| "127.0.0.1 0 127.0.0.1 0".to_owned());
                extra_env.push(("SSH_CONNECTION".to_owned(), ssh));
                extra_env.push((
                    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_owned(),
                    "1".to_owned(),
                ));
            }
            args.extend(
                [
                    "-p",
                    "--output-format",
                    "text",
                    "--disable-slash-commands",
                    "--mode",
                    "plan",
                    "--effort",
                    "low",
                ]
                .map(str::to_owned),
            );
            if let Some(model) = target.model.as_deref().filter(|m| !m.is_empty()) {
                args.extend(["--model".to_owned(), model.to_owned()]);
            }
            stdin_payload = format!("{system}\n\n{prompt}");
        }
        "gemini" => {
            args.extend(["-p".to_owned(), String::new()]);
            if let Some(model) = target.model.as_deref().filter(|m| !m.is_empty()) {
                args.extend(["-m".to_owned(), model.to_owned()]);
            }
            stdin_payload = format!("{system}\n\n{prompt}");
        }
        other => {
            return Err(format!(
                "Unsupported provider family for completion: {other}"
            ));
        }
    }

    let program: PathBuf = super::executable(target.family, &settings)
        .ok_or_else(|| format!("{} is not installed on this host", target.family))?;
    let mut command = tokio::process::Command::new(&program);
    if let Some(extra) = settings["command"].as_array() {
        command.args(extra.iter().skip(1).filter_map(Value::as_str));
    }
    for name in removed {
        command.env_remove(name);
    }
    command.args(&args);
    for (k, v) in &extra_env {
        command.env(k, v);
    }
    if let Some(env) = settings["env"].as_object() {
        command.envs(
            env.iter()
                .filter_map(|(key, value)| Some((key, value.as_str()?))),
        );
    }
    let cwd = std::env::temp_dir();
    let mut child = command
        .current_dir(&cwd)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", target.provider))?;

    if let Some(mut stdin) = child.stdin.take() {
        let bytes = stdin_payload.into_bytes();
        let _ = stdin.write_all(&bytes).await;
        let _ = stdin.shutdown().await;
    }

    let stdout = child.stdout.take().ok_or("No stdout from provider CLI")?;
    let stderr = child.stderr.take().ok_or("No stderr from provider CLI")?;

    let read_all = async {
        let (out_buf, err_buf) = tokio::join!(
            read_capped(stdout, MAX_OUTPUT_BYTES),
            read_capped(stderr, 64 * 1024),
        );
        let status = child.wait().await.map_err(|e| e.to_string())?;
        Ok::<_, String>((status, out_buf, err_buf))
    };

    let (status, out_buf, err_buf) = tokio::time::timeout(limit, read_all)
        .await
        .map_err(|_| format!("{} completion timed out", target.provider))??;

    if !status.success() {
        let err = String::from_utf8_lossy(&err_buf).trim().to_owned();
        let detail = if err.is_empty() {
            status.to_string()
        } else {
            err.lines().take(3).collect::<Vec<_>>().join(" ")
        };
        return Err(format!("{} completion failed: {detail}", target.provider));
    }

    if let Some(file) = codex_out_file
        && let Ok(content) = std::fs::read_to_string(file.path())
    {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }

    Ok(String::from_utf8_lossy(&out_buf).trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(unix)]
    fn write_script(dir: &std::path::Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_and_codex_completions_pass_public_flags_and_read_output() {
        let dir = tempfile::tempdir().unwrap();
        let claude = write_script(
            dir.path(),
            "fake-claude",
            r#"
args="$*"
case "$args" in
  *"--no-session-persistence"* ) ;;
  * ) echo "missing flag" >&2; exit 2 ;;
esac
cat
"#,
        );
        let codex = write_script(
            dir.path(),
            "fake-codex",
            r#"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
cat > "$out"
"#,
        );
        let config = json!({
            "providers": {
                "claude": { "command": [claude.to_str().unwrap()] },
                "codex": { "command": [codex.to_str().unwrap()] }
            }
        });

        let c_target = resolve(&config, Some("claude"), Some("claude-haiku-4-5")).unwrap();
        assert_eq!(c_target.family, "claude");
        assert_eq!(c_target.model.as_deref(), Some("claude-haiku-4-5"));
        let out = text(&c_target, "sys", "hello claude", Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(out, "hello claude");

        let x_target = resolve(&config, Some("codex"), Some("gpt-5.4-mini")).unwrap();
        assert_eq!(x_target.family, "codex");
        let out = text(&x_target, "sys", "hello codex", Duration::from_secs(5))
            .await
            .unwrap();
        assert!(out.contains("sys") && out.contains("hello codex"));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_prefers_metadata_generation_when_unspecified() {
        let dir = tempfile::tempdir().unwrap();
        let claude = write_script(dir.path(), "c", "exit 0");
        let codex = write_script(dir.path(), "x", "exit 0");
        let config = json!({
            "metadataGeneration": {
                "providers": [{ "provider": "codex", "model": "gpt-5.4-mini" }]
            },
            "providers": {
                "claude": { "command": [claude.to_str().unwrap()] },
                "codex": { "command": [codex.to_str().unwrap()] }
            }
        });
        let target = resolve(&config, None, None).unwrap();
        assert_eq!(target.provider, "codex");
        assert_eq!(target.model.as_deref(), Some("gpt-5.4-mini"));
    }

    #[test]
    fn explicit_disabled_provider_returns_error() {
        let config = json!({
            "providers": { "claude": { "enabled": false } }
        });
        assert!(resolve(&config, Some("claude"), None).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn large_stdout_drains_without_blocking_child() {
        let dir = tempfile::tempdir().unwrap();
        // Write ~320 KiB (exceeding MAX_OUTPUT_BYTES) so an undrained pipe would block.
        let loud = write_script(
            dir.path(),
            "loud-claude",
            r#"yes "0123456789abcdef0123456789abcdef" | head -n 10000"#,
        );
        let config = json!({
            "providers": { "claude": { "command": [loud.to_str().unwrap()] } }
        });
        let target = resolve(&config, Some("claude"), None).unwrap();
        let out = text(&target, "sys", "hi", Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(out.len(), MAX_OUTPUT_BYTES);
    }
}
