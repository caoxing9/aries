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
//! Web pages can go through OpenSkydive instead (`computerUse.browser`:
//! `"openskydive"`, [`skydive_for_session`]), on a Mac where the desktop app
//! has it on: it reads and works them through Accessibility, as any app, so
//! Chrome never asks the user to allow debugging, as it does when the driver
//! attaches to it. The page is in front meanwhile.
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
/// OpenSkydive's MCP server's name in every agent, and its choice in
/// `computerUse.browser`.
pub const SKYDIVE: &str = "openskydive";
/// OpenSkydive's arguments as an MCP server (with none it may start as the app).
pub const SKYDIVE_ARGS: [&str; 1] = ["mcp"];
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

/// What a session is told while it has the driver: around how it works in
/// web pages, [`WEB`] or [`WEB_SKYDIVE`].
const HINT: [&str; 2] = [
    "<computer_use>\nYou can use the apps on this computer through the `cua-driver` MCP tools. Prefer a CLI, an API or the files when they can do the task; use the apps when the task is in their interface or the user asks for it.",
    " Do not sign in, buy, send, delete or post for the user without their say-so. Work in the background: act on an app's window without bringing it forward or moving the user's pointer, and bring it forward only when a background action did not take. Never touch password managers, Keychain Access or Aries itself. Leave the desktop as you found it.\n</computer_use>",
];
const WEB: &str = " A web page that needs the user's logins is such a task: work in their own browser, in a tab you open, with the driver's browser tools (`get_browser_state`, then `browser_navigate`, `browser_click`, `browser_type`), not a browser of your own, which has no logins and meets bot checks.";
const WEB_SKYDIVE: &str = " A web page that needs the user's logins is such a task: work in their own browser through the `openskydive` MCP tools, not a browser of your own, which has no logins and meets bot checks. `open` the page's URL (it comes to the front, the one exception to working in the background below), then `observe` and `act`; `openskydive` sees only the app in front, so `open` the browser again if another app came forward. The user chose this so that Chrome does not ask them to allow debugging: use the driver's `browser_*` tools, or anything else that attaches to Chrome's debugging port, only when `openskydive` cannot do the task. If a call says the user pressed Esc, stop and ask them.";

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

/// Whether the user has web pages go through OpenSkydive.
fn browser_skydive(config: &Value) -> bool {
    config
        .pointer("/computerUse/browser")
        .and_then(Value::as_str)
        == Some(SKYDIVE)
}

/// The OpenSkydive program, while the desktop app has it on (`enabled` in
/// `~/.aries/openskydive`, see `desktop/src/main/computer.ts`): that of the
/// app it downloaded, or of one installed on its own.
fn skydive_program(user: &Path) -> Option<PathBuf> {
    let own = user.join(".aries/openskydive");
    if !cfg!(target_os = "macos") || !own.join("enabled").is_file() {
        return None;
    }
    [
        own.join("OpenSkydive.app"),
        PathBuf::from("/Applications/OpenSkydive.app"),
        user.join("Applications/OpenSkydive.app"),
    ]
    .into_iter()
    .map(|app| app.join("Contents/MacOS/openskydive"))
    .find(|program| program.is_file())
}

fn user_home() -> PathBuf {
    env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/// OpenSkydive for a session that has the driver, while web pages go through
/// it and it is on; `None` otherwise.
pub fn skydive_for_session(home: &Path, config: &Value) -> Option<PathBuf> {
    if !browser_skydive(config) {
        return None;
    }
    skydive_link(home, &skydive_program(&user_home())?)
}

/// `program` by a link of ours, `<home>/openskydive/openskydive`. Run by its
/// path in the app, macOS would take a session's server for the app itself:
/// the capsule's link would go to it, and Aries would end it with the
/// capsule. (A copy does not run: its signature is bound to the app.)
#[cfg(unix)]
fn skydive_link(home: &Path, program: &Path) -> Option<PathBuf> {
    let link = home.join(SKYDIVE).join(SKYDIVE);
    if fs::read_link(&link).ok().as_deref() != Some(program) {
        fs::create_dir_all(link.parent()?).ok()?;
        let _ = fs::remove_file(&link);
        std::os::unix::fs::symlink(program, &link).ok()?;
    }
    Some(link)
}

#[cfg(not(unix))]
fn skydive_link(_home: &Path, _program: &Path) -> Option<PathBuf> {
    None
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

/// What a session is told while it has the driver, and OpenSkydive for web
/// pages (`skydive`) or not.
pub fn hint(skydive: bool) -> String {
    HINT.join(if skydive { WEB_SKYDIVE } else { WEB })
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
/// `<home>/computer-plugin`, whose `.mcp.json` starts the driver, and
/// OpenSkydive where the session has it.
pub fn ensure_claude_plugin(home: &Path, driver: &Path, skydive: Option<&Path>) -> Option<PathBuf> {
    let root = home.join("computer-plugin");
    write(
        &root.join(".claude-plugin").join("plugin.json"),
        CLAUDE_PLUGIN_MANIFEST,
    )?;
    let env: serde_json::Map<String, Value> = QUIET
        .iter()
        .map(|(name, value)| ((*name).to_owned(), json!(value)))
        .collect();
    let mut said = json!({"mcpServers": {SERVER: {
        "command": driver.display().to_string(),
        "args": args(),
        "env": env,
    }}});
    if let Some(skydive) = skydive {
        said["mcpServers"][SKYDIVE] = json!({
            "command": skydive.display().to_string(),
            "args": SKYDIVE_ARGS,
        });
    }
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
        // What web pages go through, and whether OpenSkydive is on to be it.
        "browser": if browser_skydive(&config) { SKYDIVE } else { SERVER },
        "skydive": skydive_program(&user_home()).is_some(),
    })
}

/// `computer/status`, `computer/set` (`enabled`, `browser`) and `computer/install`.
pub fn handle(home: &Path, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    match kind {
        "computer/status" => {}
        "computer/set" => {
            let on = request["enabled"].as_bool();
            let browser = request["browser"].as_str();
            if on.is_none() && browser.is_none() {
                return Err("computer/set needs enabled or browser".into());
            }
            let mut changes = json!({});
            if let Some(on) = on {
                changes["enabled"] = json!(on);
            }
            if let Some(browser) = browser {
                if ![SERVER, SKYDIVE].contains(&browser) {
                    return Err(format!("Unknown browser {browser}"));
                }
                changes["browser"] = json!(browser);
            }
            crate::config::update(home, &json!({"computerUse": changes}))
                .map_err(|error| error.to_string())?;
            if on == Some(true) {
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
        let root = ensure_claude_plugin(home.path(), driver, None).unwrap();
        assert!(root.join(".claude-plugin/plugin.json").is_file());
        let servers: Value =
            serde_json::from_slice(&fs::read(root.join(".mcp.json")).unwrap()).unwrap();
        let server = &servers["mcpServers"][SERVER];
        assert_eq!(server["command"], driver.display().to_string());
        assert_eq!(server["args"], json!(args()));
        assert_eq!(server["env"]["CUA_DRIVER_RS_TELEMETRY_ENABLED"], "false");
        assert!(servers["mcpServers"].get(SKYDIVE).is_none());

        let skydive = Path::new("/tmp/aries/openskydive/openskydive");
        ensure_claude_plugin(home.path(), driver, Some(skydive)).unwrap();
        let servers: Value =
            serde_json::from_slice(&fs::read(root.join(".mcp.json")).unwrap()).unwrap();
        assert!(servers["mcpServers"].get(SERVER).is_some());
        assert_eq!(
            servers["mcpServers"][SKYDIVE],
            json!({"command": "/tmp/aries/openskydive/openskydive", "args": ["mcp"]})
        );
    }

    #[test]
    fn the_hint_names_what_web_pages_go_through() {
        let driver = hint(false);
        assert!(driver.contains("`browser_navigate`") && !driver.contains(SKYDIVE));
        let skydive = hint(true);
        assert!(skydive.contains("`openskydive`") && !skydive.contains("`browser_navigate`"));
        for hint in [driver, skydive] {
            assert!(hint.starts_with("<computer_use>") && hint.ends_with("</computer_use>"));
            assert!(hint.contains("Do not sign in, buy, send, delete or post"));
        }
    }

    #[test]
    fn the_browser_is_set_without_touching_the_switch() {
        let home = tempfile::tempdir().unwrap();
        let set = |body: Value| {
            let mut request = json!({"type": "computer/set", "requestId": "r"});
            request
                .as_object_mut()
                .unwrap()
                .extend(body.as_object().unwrap().clone());
            handle(home.path(), &request)
        };
        let reply = set(json!({"browser": "openskydive"})).unwrap();
        let payload = &reply["message"]["payload"];
        assert_eq!(payload["browser"], "openskydive");
        assert_eq!(payload["enabled"], false);
        assert!(browser_skydive(&crate::config::read(home.path()).unwrap()));
        let reply = set(json!({"browser": "cua-driver"})).unwrap();
        assert_eq!(reply["message"]["payload"]["browser"], "cua-driver");
        assert!(set(json!({"browser": "netscape"})).is_err());
        assert!(set(json!({})).is_err());
        assert_eq!(skydive_for_session(home.path(), &json!({})), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn openskydive_is_run_by_our_link_only_while_it_is_on() {
        let user = tempfile::tempdir().unwrap();
        let own = user.path().join(".aries/openskydive");
        let program = own.join("OpenSkydive.app/Contents/MacOS/openskydive");
        fs::create_dir_all(program.parent().unwrap()).unwrap();
        fs::write(&program, "").unwrap();
        assert_eq!(skydive_program(user.path()), None);
        fs::write(own.join("enabled"), "").unwrap();
        assert_eq!(skydive_program(user.path()), Some(program.clone()));

        let home = tempfile::tempdir().unwrap();
        skydive_link(home.path(), Path::new("/gone/openskydive")).unwrap();
        let link = skydive_link(home.path(), &program).unwrap();
        assert_eq!(fs::read_link(&link).unwrap(), program);
        assert!(!link.display().to_string().contains(".app/"));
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
