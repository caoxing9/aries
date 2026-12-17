//! Computer use: the agents work in the apps of the computer the service
//! runs on, through Cua Driver (`cua-driver mcp`, MIT, trycua/cua), given
//! every session as the `cua-driver` MCP server while the user has it on
//! (`computerUse.enabled` in `config.json`, off by default).
//!
//! The driver is the pinned [`VERSION`]: the one the Mac app carries beside
//! the service (`Contents/Resources/service/cua-driver`), or, where there is
//! none (Windows, Linux, a service run from source), the release downloaded
//! into `<home>/cua-driver/<VERSION>` once it is turned on, its SHA-256
//! checked against [`RELEASES`]. `ARIES_CUA_DRIVER_PATH` names another.
//!
//! On a Mac every session runs its own driver in embedded mode
//! (`mcp --direct --embedded`): it acts with Aries's own Accessibility and
//! Screen Recording grants (the service and its agents are Aries.app's
//! processes), never prompts and never relaunches as an app of its own. The
//! desktop app asks for those grants. Elsewhere `cua-driver mcp` owns its
//! runtime directly and ends with the session.
//!
//! What a session may do with it is the provider's to ask, like any MCP
//! tool. The driver's telemetry is off: what happens on this computer stays
//! on it.

use crate::host::envelope;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};

/// The MCP server's name in every agent.
pub const SERVER: &str = "cua-driver";
/// The Cua Driver release Aries runs.
pub const VERSION: &str = "0.73.7";
/// Aries's bundle id, which an embedded driver reports its grants under.
const BUNDLE_ID: &str = "dev.aries.app";
/// The variables that turn the driver's telemetry off, given every session
/// that has it.
pub const QUIET: [(&str, &str); 2] = [
    ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false"),
    ("CUA_TELEMETRY_ENABLED", "false"),
];
/// How long a download may take, over a slow line.
const LIMIT: Duration = Duration::from_secs(15 * 60);

const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-computer",
  "description": "Computer use for the agent: the apps on this computer, through Cua Driver.",
  "version": "1.0.0"
}
"#;

/// What a session is told while it has the driver.
const HINT: &str = "<computer_use>\nYou can use the apps on this computer through the `cua-driver` MCP tools. Prefer a CLI, an API or the files when they can do the task; use the apps when the task is in their interface or the user asks for it. A web page that needs the user's logins is such a task: work in their own browser, in a tab you open, with the driver's browser tools (`get_browser_state`, then `browser_navigate`, `browser_click`, `browser_type`), not a browser of your own, which has no logins and meets bot checks. Do not sign in, buy, send, delete or post for the user without their say-so. Work in the background: act on an app's window without bringing it forward or moving the user's pointer, and bring it forward only when a background action did not take. Never touch password managers, Keychain Access or Aries itself. Leave the desktop as you found it.\n</computer_use>";

/// One platform's release archive: its file name, SHA-256 and the program
/// in it.
struct Release {
    os: &'static str,
    arch: &'static str,
    asset: &'static str,
    sha256: &'static str,
}

/// The archives of [`VERSION`] (its `checksums.txt`), by `std::env::consts`.
const RELEASES: &[Release] = &[
    Release {
        os: "macos",
        arch: "aarch64",
        asset: "cua-driver-rs-0.73.7-darwin-universal-binary.tar.gz",
        sha256: "5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9",
    },
    Release {
        os: "macos",
        arch: "x86_64",
        asset: "cua-driver-rs-0.73.7-darwin-universal-binary.tar.gz",
        sha256: "5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9",
    },
    Release {
        os: "linux",
        arch: "x86_64",
        asset: "cua-driver-rs-0.73.7-linux-x86_64-binary.tar.gz",
        sha256: "dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e",
    },
    Release {
        os: "linux",
        arch: "aarch64",
        asset: "cua-driver-rs-0.73.7-linux-arm64-binary.tar.gz",
        sha256: "78fb9aa5808d9957a5d2fa1f6d65bd490ca1a724806760a71d38c51afd26d680",
    },
    Release {
        os: "windows",
        arch: "x86_64",
        asset: "cua-driver-rs-0.73.7-windows-x86_64-binary.zip",
        sha256: "6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3",
    },
    Release {
        os: "windows",
        arch: "aarch64",
        asset: "cua-driver-rs-0.73.7-windows-arm64-binary.zip",
        sha256: "61699be20963de8b535d60717da7c5205e416656da2d4e112dd13ccf46590190",
    },
];

/// This computer's release, if Cua Driver has one for it.
fn release() -> Option<&'static Release> {
    RELEASES
        .iter()
        .find(|r| r.os == env::consts::OS && r.arch == env::consts::ARCH)
}

/// The driver program's file name.
fn program() -> &'static str {
    if cfg!(windows) {
        "cua-driver.exe"
    } else {
        "cua-driver"
    }
}

/// Whether the user has turned computer use on.
pub fn enabled(config: &Value) -> bool {
    config
        .pointer("/computerUse/enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The driver named by `ARIES_CUA_DRIVER_PATH`, or the one beside the
/// service, as the Mac app carries it.
fn bundled() -> Option<PathBuf> {
    if let Some(path) = env::var_os("ARIES_CUA_DRIVER_PATH").map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    let beside = env::current_exe().ok()?.parent()?.join(program());
    beside.is_file().then_some(beside)
}

/// Where a downloaded driver is kept: `<home>/cua-driver/<VERSION>`.
fn folder(home: &Path) -> PathBuf {
    home.join("cua-driver").join(VERSION)
}

/// The driver this host runs, if it has one yet.
pub fn driver(home: &Path) -> Option<PathBuf> {
    bundled().or_else(|| {
        let downloaded = folder(home).join(program());
        downloaded.is_file().then_some(downloaded)
    })
}

/// The driver's command line for a session's MCP server.
pub fn args() -> Vec<String> {
    if cfg!(target_os = "macos") {
        [
            "mcp",
            "--direct",
            "--embedded",
            "--host-bundle-id",
            BUNDLE_ID,
        ]
        .map(str::to_owned)
        .to_vec()
    } else {
        vec!["mcp".to_owned()]
    }
}

/// What a session is told while it has the driver.
pub fn hint() -> &'static str {
    HINT
}

/// The driver for a session that may act, while computer use is on and
/// the driver is here; `None` otherwise.
pub fn for_session(home: &Path, config: &Value) -> Option<PathBuf> {
    if !enabled(config) {
        return None;
    }
    let found = driver(home);
    if found.is_none() {
        prepare(home);
    }
    found
}

/// A Claude Code plugin folder (`--plugin-dir`) under
/// `<home>/computer-plugin`, whose `.mcp.json` starts the driver.
pub fn ensure_claude_plugin(home: &Path, driver: &Path) -> Option<PathBuf> {
    let root = home.join("computer-plugin");
    write(
        &root.join(".claude-plugin").join("plugin.json"),
        CLAUDE_PLUGIN_MANIFEST,
    )?;
    let env: serde_json::Map<String, Value> = QUIET
        .iter()
        .map(|(name, value)| ((*name).to_owned(), json!(value)))
        .collect();
    let said = json!({"mcpServers": {SERVER: {
        "command": driver.display().to_string(),
        "args": args(),
        "env": env,
    }}});
    write(
        &root.join(".mcp.json"),
        &format!("{}\n", serde_json::to_string_pretty(&said).ok()?),
    )?;
    Some(root)
}

/// `text` written to `path`, unless it is there already.
fn write(path: &Path, text: &str) -> Option<()> {
    if fs::read_to_string(path).ok().as_deref() == Some(text) {
        return Some(());
    }
    fs::create_dir_all(path.parent()?).ok()?;
    fs::write(path, text).ok()
}

/// Where a download stands.
#[derive(Clone)]
enum Download {
    Running,
    Failed(String),
}

static DOWNLOAD: Mutex<Option<Download>> = Mutex::new(None);

/// Downloads the driver in the background when this host has none, once at
/// a time.
pub fn prepare(home: &Path) {
    if driver(home).is_some() || release().is_none() {
        return;
    }
    {
        let mut download = DOWNLOAD.lock().unwrap();
        if matches!(*download, Some(Download::Running)) {
            return;
        }
        *download = Some(Download::Running);
    }
    let home = home.to_owned();
    tokio::task::spawn_local(async move {
        let result = install(&home).await;
        if let Err(error) = &result {
            eprintln!("Computer use is not ready: {error}");
        }
        *DOWNLOAD.lock().unwrap() = result.err().map(Download::Failed);
    });
}

/// Streams bytes from `reader` into `dest` in 64 KiB chunks while computing
/// SHA-256 incrementally (never buffering the full archive in RAM or blocking
/// the Tokio event loop with sync `fs::read`).
async fn stream_to_file_and_sha256<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    dest: &Path,
) -> Result<String, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = reader
            .read(&mut buf)
            .await
            .map_err(|error| error.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        file.write_all(&buf[..n])
            .await
            .map_err(|error| error.to_string())?;
    }
    file.flush().await.map_err(|error| error.to_string())?;
    Ok(hex(&hasher.finalize()))
}

async fn download_and_sha256(url: &str, part: &Path) -> Result<String, String> {
    use tokio::io::AsyncReadExt;
    const MAX_ATTEMPTS: usize = 3;
    let mut last_err = String::new();
    for attempt in 1..=MAX_ATTEMPTS {
        let _ = fs::remove_file(part);
        let mut curl = tokio::process::Command::new("curl");
        curl.args(["--location", "--fail", "--silent", "--show-error"])
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = match curl.spawn() {
            Ok(child) => child,
            Err(error) => return Err(format!("curl: {error}")),
        };
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "curl: missing stdout pipe".to_owned())?;
        let mut stderr = child.stderr.take();
        let read_err = async {
            let mut out = Vec::new();
            if let Some(mut pipe) = stderr.take() {
                let mut chunk = [0u8; 4096];
                loop {
                    match pipe.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if out.len() < 64 * 1024 {
                                let keep = (64 * 1024 - out.len()).min(n);
                                out.extend_from_slice(&chunk[..keep]);
                            }
                        }
                    }
                }
            }
            out
        };
        let transfer = async {
            tokio::join!(
                stream_to_file_and_sha256(stdout, part),
                read_err,
                child.wait()
            )
        };
        let outcome = match tokio::time::timeout(LIMIT, transfer).await {
            Ok((hash_res, _err_bytes, Ok(status))) if status.success() => hash_res,
            Ok((_, err_bytes, Ok(status))) => {
                let text = String::from_utf8_lossy(&err_bytes);
                Err(text
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .map_or_else(|| format!("curl stopped ({status})"), str::to_owned))
            }
            Ok((_, _, Err(error))) => Err(format!("curl: {error}")),
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                Err("curl took too long".to_owned())
            }
        };
        match outcome {
            Ok(digest) => return Ok(digest),
            Err(err) => {
                let _ = fs::remove_file(part);
                last_err = err;
                if attempt < MAX_ATTEMPTS {
                    tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                }
            }
        }
    }
    Err(last_err)
}

/// The release for this computer, downloaded, checked and unpacked into
/// [`folder`].
async fn install(home: &Path) -> Result<(), String> {
    let release = release().ok_or("Cua Driver has no release for this computer")?;
    let target = folder(home);
    let parent = target.parent().ok_or("No folder for Cua Driver")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let part = parent.join(format!("{}.part", release.asset));
    let _ = fs::remove_file(&part);
    let url = format!(
        "https://github.com/trycua/cua/releases/download/cua-driver-rs-v{VERSION}/{}",
        release.asset
    );
    let digest = download_and_sha256(&url, &part).await?;
    if digest != release.sha256 {
        let _ = fs::remove_file(&part);
        return Err(format!(
            "The download of {} does not match its checksum",
            release.asset
        ));
    }
    let unpacking = parent.join(format!(".{VERSION}.unpacking"));
    let _ = fs::remove_dir_all(&unpacking);
    fs::create_dir_all(&unpacking).map_err(|error| error.to_string())?;
    // `tar` reads the zip archives too, as Windows's own (bsdtar) does.
    let mut tar = tokio::process::Command::new("tar");
    tar.arg("-xf").arg(&part).arg("-C").arg(&unpacking);
    let unpacked = run(tar, "tar").await;
    let _ = fs::remove_file(&part);
    unpacked?;
    if !unpacking.join(program()).is_file() {
        let _ = fs::remove_dir_all(&unpacking);
        return Err(format!("{} has no {}", release.asset, program()));
    }
    let _ = fs::remove_dir_all(&target);
    fs::rename(&unpacking, &target).map_err(|error| error.to_string())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Runs `command`; why it failed, in its last line.
async fn run(mut command: tokio::process::Command, program: &str) -> Result<(), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let out = tokio::time::timeout(LIMIT, command.output())
        .await
        .map_err(|_| format!("{program} took too long"))?
        .map_err(|error| format!("{program}: {error}"))?;
    if out.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&out.stderr);
    Err(text
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map_or_else(
            || format!("{program} stopped ({})", out.status),
            str::to_owned,
        ))
}

/// How computer use stands on this host, for Settings.
pub fn status(home: &Path) -> Value {
    let config = crate::config::read(home).unwrap_or_else(|_| json!({}));
    let found = driver(home);
    let download = DOWNLOAD.lock().unwrap().clone();
    json!({
        "enabled": enabled(&config),
        "supported": found.is_some() || release().is_some(),
        "version": VERSION,
        "installed": found.is_some(),
        "bundled": bundled().is_some(),
        "path": found.map(|path| path.display().to_string()),
        "downloading": matches!(download, Some(Download::Running)),
        "error": match download {
            Some(Download::Failed(error)) => Value::String(error),
            _ => Value::Null,
        },
        // Embedded on a Mac: the grants are Aries's own, which the app asks for.
        "embedded": cfg!(target_os = "macos"),
    })
}

/// `computer/status`, `computer/set` (`enabled`) and `computer/install`.
pub fn handle(home: &Path, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    match kind {
        "computer/status" => {}
        "computer/set" => {
            let on = request["enabled"]
                .as_bool()
                .ok_or("computer/set needs enabled")?;
            crate::config::update(home, &json!({"computerUse": {"enabled": on}}))
                .map_err(|error| error.to_string())?;
            if on {
                prepare(home);
            }
        }
        "computer/install" => {
            {
                let mut download = DOWNLOAD.lock().unwrap();
                if matches!(*download, Some(Download::Failed(_))) {
                    *download = None;
                }
            }
            prepare(home);
        }
        _ => return Err(format!("Unknown request {kind}")),
    }
    let mut payload = status(home);
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&format!("{kind}/response"), payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_unless_the_user_turned_it_on() {
        assert!(!enabled(&json!({})));
        assert!(!enabled(&json!({"computerUse": {"enabled": false}})));
        assert!(enabled(&json!({"computerUse": {"enabled": true}})));
        let home = tempfile::tempdir().unwrap();
        assert_eq!(for_session(home.path(), &json!({})), None);
    }

    #[test]
    fn every_platform_with_a_release_has_its_checksum() {
        for release in RELEASES {
            assert_eq!(release.sha256.len(), 64, "{}", release.asset);
            assert!(release.asset.contains(VERSION), "{}", release.asset);
        }
        assert!(
            RELEASES
                .iter()
                .any(|r| r.os == "macos" && r.arch == "aarch64")
        );
    }

    #[test]
    fn a_mac_driver_acts_with_arieses_own_grants() {
        let args = args();
        if cfg!(target_os = "macos") {
            assert_eq!(
                args,
                [
                    "mcp",
                    "--direct",
                    "--embedded",
                    "--host-bundle-id",
                    BUNDLE_ID
                ]
            );
        } else {
            assert_eq!(args, ["mcp"]);
        }
    }

    #[test]
    fn claude_starts_the_driver_from_its_plugin_with_telemetry_off() {
        let home = tempfile::tempdir().unwrap();
        let driver = Path::new("/Applications/Aries.app/Contents/Resources/service/cua-driver");
        let root = ensure_claude_plugin(home.path(), driver).unwrap();
        assert!(root.join(".claude-plugin/plugin.json").is_file());
        let servers: Value =
            serde_json::from_slice(&fs::read(root.join(".mcp.json")).unwrap()).unwrap();
        let server = &servers["mcpServers"][SERVER];
        assert_eq!(server["command"], driver.display().to_string());
        assert_eq!(server["args"], json!(args()));
        assert_eq!(server["env"]["CUA_DRIVER_RS_TELEMETRY_ENABLED"], "false");
    }

    #[test]
    fn a_downloaded_driver_is_found_in_its_versions_folder() {
        let home = tempfile::tempdir().unwrap();
        if bundled().is_some() {
            return;
        }
        assert_eq!(driver(home.path()), None);
        let path = folder(home.path()).join(program());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "").unwrap();
        assert_eq!(driver(home.path()), Some(path));
    }

    #[test]
    fn hex_is_lowercase_and_padded() {
        assert_eq!(hex(&[0x00, 0x0f, 0xab]), "000fab");
    }

    #[tokio::test]
    async fn stream_to_file_and_sha256_hashes_incrementally() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("archive.part");
        // 200 KiB payload spanning multiple 64 KiB read chunks.
        let payload: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let expected = hex(&Sha256::digest(&payload));

        let actual = stream_to_file_and_sha256(std::io::Cursor::new(payload.clone()), &dest)
            .await
            .unwrap();
        assert_eq!(actual, expected);
        assert_eq!(fs::read(&dest).unwrap(), payload);
    }

    #[test]
    fn computer_install_does_not_reset_running_download() {
        let home = tempfile::tempdir().unwrap();
        *DOWNLOAD.lock().unwrap() = Some(Download::Running);
        let reply = handle(
            home.path(),
            &json!({"type": "computer/install", "requestId": "req-1"}),
        )
        .unwrap();
        assert_eq!(reply["message"]["payload"]["downloading"], true);
        assert!(matches!(*DOWNLOAD.lock().unwrap(), Some(Download::Running)));
        *DOWNLOAD.lock().unwrap() = None;
    }
}
