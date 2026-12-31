mod detect;

pub(crate) use detect::{cask_version, launched_program};

use detect::{
    Install, command_line, current_antigravity_manifest_target, is_brew_token, is_npm_name,
    npm_for, resolve_install, version_of,
};
#[cfg(test)]
use detect::{antigravity_manifest_target, cask_from_wrapper, install_of};

use serde_json::{Value, json};
use std::{
    env,
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};

pub(crate) const ANTIGRAVITY_MANIFEST_BASE: &str =
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const NPM_REGISTRY_BASE: &str = "https://registry.npmjs.org";
const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const CURL_TIMEOUT: Duration = Duration::from_secs(13);
const BREW_INFO_TIMEOUT: Duration = Duration::from_secs(30);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(600);

fn e2e_mode() -> bool {
    env::var_os("ARIES_E2E").is_some_and(|v| !v.is_empty())
}

fn brew_program() -> PathBuf {
    for candidate in ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"] {
        let path = Path::new(candidate);
        if crate::platform::is_executable_file(path) {
            return path.to_path_buf();
        }
    }
    super::on_host("brew").unwrap_or_else(|| PathBuf::from("brew"))
}

enum ReadError {
    Io(std::io::Error),
    TooLarge,
}

async fn read_capped<R: AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();
    let mut limited = (&mut reader).take(limit as u64 + 1);
    limited.read_to_end(&mut out).await.map_err(ReadError::Io)?;
    if out.len() > limit {
        return Err(ReadError::TooLarge);
    }
    Ok(out)
}

fn last_non_empty_line(text: &str) -> Option<String> {
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned)
}

async fn run_command(mut cmd: Command, limit: Duration) -> Result<String, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let stdout = child.stdout.take().ok_or("No command stdout")?;
    let stderr = child.stderr.take().ok_or("No command stderr")?;
    let outcome = timeout(limit, async {
        let (out_bytes, err_bytes) = tokio::try_join!(
            read_capped(stdout, MAX_OUTPUT_BYTES),
            read_capped(stderr, MAX_OUTPUT_BYTES),
        )
        .map_err(|err| match err {
            ReadError::TooLarge => "Command output exceeded 16 MiB".to_owned(),
            ReadError::Io(io) => io.to_string(),
        })?;
        let status = child.wait().await.map_err(|error| error.to_string())?;
        Ok((
            status,
            String::from_utf8_lossy(&out_bytes).into_owned(),
            String::from_utf8_lossy(&err_bytes).into_owned(),
        ))
    })
    .await;
    match outcome {
        Ok(Ok((status, out, _))) if status.success() => Ok(out),
        Ok(Ok((status, out, err))) => {
            let line = last_non_empty_line(&err).or_else(|| last_non_empty_line(&out));
            Err(line.unwrap_or_else(|| format!("Command failed ({status})")))
        }
        Ok(Err(error)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(error)
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err("Command timed out".to_owned())
        }
    }
}

async fn curl_get(url: &str, https_only: bool) -> Result<(u16, String), String> {
    let proto = if https_only { "=https" } else { "=http,https" };
    let mut cmd = Command::new("curl");
    cmd.args([
        "-sSL",
        "--proto",
        proto,
        "--proto-redir",
        proto,
        "--max-time",
        "10",
        "-w",
        "\n%{http_code}",
        "--",
        url,
    ]);
    let raw = run_command(cmd, CURL_TIMEOUT).await?;
    let (body, status_text) = raw
        .rsplit_once('\n')
        .ok_or_else(|| "missing HTTP status".to_owned())?;
    let status = status_text
        .trim()
        .parse::<u16>()
        .map_err(|_| format!("invalid HTTP status: {}", status_text.trim()))?;
    Ok((status, body.to_owned()))
}

async fn latest_with(
    install: &Install,
    manifest_base: &str,
    npm_base: &str,
    brew: Option<&Path>,
    https_only: bool,
) -> Result<String, String> {
    match install {
        Install::AgyNative => {
            let target = current_antigravity_manifest_target()
                .ok_or_else(|| "unsupported platform for Antigravity CLI".to_owned())?;
            let url = format!("{manifest_base}/{target}.json");
            let (status, body) = curl_get(&url, https_only).await?;
            if !(200..300).contains(&status) {
                return Err(format!("antigravity manifest: {status}"));
            }
            let parsed = serde_json::from_str::<Value>(&body)
                .map_err(|_| "no version in Antigravity manifest".to_owned())?;
            parsed
                .get("version")
                .and_then(Value::as_str)
                .and_then(version_of)
                .ok_or_else(|| "no version in Antigravity manifest".to_owned())
        }
        Install::BrewCask { name } | Install::BrewFormula { name } => {
            if !is_brew_token(name) {
                return Err("no version in brew info".to_owned());
            }
            let program = match brew {
                Some(path) => path.to_path_buf(),
                None => tokio::task::spawn_blocking(brew_program)
                    .await
                    .unwrap_or_else(|_| PathBuf::from("brew")),
            };
            let flag = if matches!(install, Install::BrewFormula { .. }) {
                "--formula"
            } else {
                "--cask"
            };
            let mut cmd = Command::new(program);
            cmd.args(["info", "--json=v2", flag, name]);
            let out = run_command(cmd, BREW_INFO_TIMEOUT).await?;
            let parsed = serde_json::from_str::<Value>(&out)
                .map_err(|_| "no version in brew info".to_owned())?;
            parsed
                .pointer("/casks/0/version")
                .or_else(|| parsed.pointer("/formulae/0/versions/stable"))
                .and_then(Value::as_str)
                .and_then(version_of)
                .ok_or_else(|| "no version in brew info".to_owned())
        }
        Install::Npm { name } => fetch_npm_latest(name, npm_base, https_only).await,
        Install::ClaudeNative => {
            fetch_npm_latest("@anthropic-ai/claude-code", npm_base, https_only).await
        }
    }
}

async fn fetch_npm_latest(name: &str, npm_base: &str, https_only: bool) -> Result<String, String> {
    if !is_npm_name(name) {
        return Err("not an npm package".to_owned());
    }
    let url = format!("{npm_base}/{name}/latest");
    let (status, body) = curl_get(&url, https_only).await?;
    if !(200..300).contains(&status) {
        return Err(format!("npm: {status}"));
    }
    let parsed =
        serde_json::from_str::<Value>(&body).map_err(|_| "no version from npm".to_owned())?;
    parsed
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "no version from npm".to_owned())
}

pub(crate) async fn latest(install: &Install) -> Result<String, String> {
    latest_with(
        install,
        ANTIGRAVITY_MANIFEST_BASE,
        NPM_REGISTRY_BASE,
        None,
        true,
    )
    .await
}

pub(crate) async fn inspect(path: &str) -> Value {
    let target = PathBuf::from(path);
    if !target.is_absolute() {
        return json!({
            "install": Value::Null,
            "command": Value::Null,
            "latest": Value::Null,
        });
    }
    let install = tokio::task::spawn_blocking(move || resolve_install(&target))
        .await
        .ok()
        .flatten();
    let newest = match &install {
        Some(found) if !e2e_mode() => latest(found).await.ok(),
        _ => None,
    };
    let command = install.as_ref().map(command_line);
    json!({
        "install": install,
        "command": command,
        "latest": newest,
    })
}

fn prepend_path(dir: &Path, existing: &OsStr) -> Option<OsString> {
    let mut entries = vec![dir.to_path_buf()];
    entries.extend(env::split_paths(existing).filter(|p| !p.as_os_str().is_empty()));
    env::join_paths(entries).ok()
}

fn apply_update_env(
    cmd: &mut Command,
    install: &Install,
    npm_bin: Option<&Path>,
    path_env: &OsStr,
    inherited_keys: impl IntoIterator<Item = OsString>,
) {
    cmd.env("HOMEBREW_NO_AUTO_UPDATE", "1");
    cmd.env("HOMEBREW_NO_INSTALL_CLEANUP", "1");
    if let Some(npm_dir) = npm_bin.and_then(Path::parent)
        && let Some(joined) = prepend_path(npm_dir, path_env)
    {
        cmd.env("PATH", joined);
    }
    if matches!(install, Install::AgyNative) {
        for key in inherited_keys {
            if key
                .to_str()
                .is_some_and(|k| k.eq_ignore_ascii_case("AGY_CLI_DISABLE_AUTO_UPDATE"))
            {
                cmd.env_remove(&key);
            }
        }
    }
}

struct PreparedUpdate {
    install: Install,
    program: PathBuf,
    args: Vec<OsString>,
    npm_bin: Option<PathBuf>,
}

fn prepare_update(
    target: &Path,
    path_env: &OsStr,
    home: Option<&Path>,
    brew_override: Option<&Path>,
) -> Result<PreparedUpdate, String> {
    let install = resolve_install(target)
        .ok_or_else(|| "Aries does not know how it was installed".to_owned())?;
    if let Install::Npm { ref name } = install
        && !is_npm_name(name)
    {
        return Err("not an npm package".to_owned());
    }
    if let Install::BrewCask { ref name } | Install::BrewFormula { ref name } = install
        && !is_brew_token(name)
    {
        return Err("Aries does not know how it was installed".to_owned());
    }
    let real = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let found = if matches!(install, Install::Npm { .. }) && !cfg!(windows) {
        let pair = npm_for(target, &real, path_env, home);
        if pair.0.is_none() {
            return Err("npm was not found".to_owned());
        }
        Some(pair)
    } else {
        None
    };
    let brew = || {
        brew_override
            .map(Path::to_path_buf)
            .unwrap_or_else(brew_program)
    };
    let (program, args, npm_bin) = match &install {
        Install::Npm { name } if cfg!(windows) => (
            PathBuf::from("cmd.exe"),
            vec![
                OsString::from("/d"),
                OsString::from("/c"),
                OsString::from("npm"),
                OsString::from("install"),
                OsString::from("-g"),
                OsString::from(format!("{name}@latest")),
            ],
            None,
        ),
        Install::ClaudeNative | Install::AgyNative => {
            (target.to_path_buf(), vec![OsString::from("update")], None)
        }
        Install::BrewCask { name } => (
            brew(),
            vec![
                OsString::from("upgrade"),
                OsString::from("--cask"),
                OsString::from(name),
            ],
            None,
        ),
        Install::BrewFormula { name } => (
            brew(),
            vec![OsString::from("upgrade"), OsString::from(name)],
            None,
        ),
        Install::Npm { name } => {
            let (npm, prefix) = found.unwrap_or((None, None));
            let program = npm.clone().unwrap_or_else(|| PathBuf::from("npm"));
            let mut args = vec![OsString::from("install"), OsString::from("-g")];
            if let Some(prefix_dir) = prefix {
                args.push(OsString::from("--prefix"));
                args.push(prefix_dir.into_os_string());
            }
            args.push(OsString::from(format!("{name}@latest")));
            (program, args, npm)
        }
    };
    Ok(PreparedUpdate {
        install,
        program,
        args,
        npm_bin,
    })
}

async fn update_agent_with(
    path: &str,
    path_env: OsString,
    home: Option<PathBuf>,
    brew_override: Option<PathBuf>,
    extra_env: &[(OsString, OsString)],
) -> Value {
    let target = PathBuf::from(path);
    if !target.is_absolute() {
        return json!({ "ok": false, "error": "no such program" });
    }
    let path_for_blocking = path_env.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        prepare_update(
            &target,
            &path_for_blocking,
            home.as_deref(),
            brew_override.as_deref(),
        )
    })
    .await
    .map_err(|error| error.to_string())
    .and_then(|res| res);
    let prepared = match prepared {
        Ok(value) => value,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let mut cmd = Command::new(&prepared.program);
    cmd.args(&prepared.args);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    let keys = env::vars_os()
        .map(|(k, _)| k)
        .chain(extra_env.iter().map(|(k, _)| k.clone()));
    apply_update_env(
        &mut cmd,
        &prepared.install,
        prepared.npm_bin.as_deref(),
        &path_env,
        keys,
    );
    match run_command(cmd, UPDATE_TIMEOUT).await {
        Ok(_) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

pub(crate) async fn update_agent(path: &str) -> Value {
    let path_env = env::var_os("PATH").unwrap_or_default();
    let home = env::var_os("HOME").map(PathBuf::from);
    update_agent_with(path, path_env, home, None, &[]).await
}

#[cfg(test)]
mod tests;
