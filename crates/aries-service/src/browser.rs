//! The user's own browser, for every agent: Browser Use's MCP server
//! (`browser_exec`, `browser_screenshot`), given every session as
//! `aries_browser`, and the `aries-browser` skill, which attaches it to the
//! user's everyday Chrome (their tabs and logins) and shows a cursor while
//! someone watches.
//!
//! There is nothing to turn on. What it needs is installed for the user:
//! `uv`, whose `uvx` runs the server (fetching Python and Browser Use the
//! first time), into `~/.local/bin` as Astral's installer puts it, when no
//! `uvx` is on this host; then the server's package is fetched once, so no
//! agent waits for the download. The one step only the user can take is in
//! Chrome itself (`chrome://inspect/#remote-debugging`): the skill tells
//! them when it is needed.
//!
//! Claude Code has the server and the skill as a plugin of its own
//! (`--plugin-dir`); one whose user has Browser Use's own plugin gets the
//! skill only, so it does not run two servers on one Chrome. The others are
//! given the server where they start (Codex `-c mcp_servers`, ACP
//! `mcpServers`) and told in their instructions where the skill is.
//!
//! Browser Use's telemetry is off (`ANONYMIZED_TELEMETRY=false`): what
//! happens in the user's browser stays on this computer.

use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

/// The Browser Use the server runs: pinned, as the skill's helpers lean on
/// how this version finds the user's Chrome.
pub const PACKAGE: &str = "browser-use==1.0.12";
/// The MCP server's name in every agent.
pub const SERVER: &str = "aries_browser";
/// The Python `uvx` runs it with.
const PYTHON: &str = "3.12";

const SKILL: &str = include_str!("browser/SKILL.md");
const HELPERS: &str = include_str!("browser/helpers.py");
const CURSOR: &str = include_str!("browser/cursor.js");
const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-browser",
  "description": "The user's own Chrome for the agent, through Browser Use, with a visible cursor while they watch.",
  "version": "1.0.0"
}
"#;

/// Astral's installer, leaving the user's shell files alone.
const INSTALL_UV: &str =
    "curl -LsSf --retry 3 https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh";
/// Its Windows installer, for PowerShell, leaving the user's `PATH` alone.
const INSTALL_UV_WINDOWS: &str =
    "$env:UV_NO_MODIFY_PATH = '1'; irm https://astral.sh/uv/install.ps1 | iex";
/// How long a download may take, over a slow line.
const LIMIT: Duration = Duration::from_secs(15 * 60);

/// The `uvx` that runs the server, if this host has one.
pub fn uvx() -> Option<PathBuf> {
    crate::provider::on_host("uvx")
}

/// The server's command and arguments, run by `uvx`: through `env`, for
/// its telemetry turned off, where there is one (not on Windows).
pub fn command(uvx: &Path) -> (String, Vec<String>) {
    if cfg!(windows) {
        return (
            uvx.display().to_string(),
            ["--python", PYTHON, PACKAGE, "--cli-mcp"]
                .map(str::to_owned)
                .to_vec(),
        );
    }
    (
        "/usr/bin/env".to_owned(),
        vec![
            "ANONYMIZED_TELEMETRY=false".to_owned(),
            uvx.display().to_string(),
            "--python".to_owned(),
            PYTHON.to_owned(),
            PACKAGE.to_owned(),
            "--cli-mcp".to_owned(),
        ],
    )
}

/// `text` written to `path`, unless it is there already.
fn write(path: &Path, text: &str) -> Option<()> {
    if fs::read_to_string(path).ok().as_deref() == Some(text) {
        return Some(());
    }
    fs::create_dir_all(path.parent()?).ok()?;
    fs::write(path, text).ok()
}

/// Where the skill's scripts are: `<home>/skills/aries-browser/scripts`.
fn scripts(home: &Path) -> PathBuf {
    home.join("skills").join("aries-browser").join("scripts")
}

/// A file of the skill, its `{{SCRIPTS}}` the scripts' folder as a Python
/// string between single quotes has it.
fn filled(home: &Path, text: &str) -> String {
    let folder = scripts(home)
        .display()
        .to_string()
        .replace('\\', "\\\\")
        .replace('\'', "\\'");
    text.replace("{{SCRIPTS}}", &folder)
}

/// Writes the skill into `<home>/skills/aries-browser`; its `SKILL.md`.
pub fn ensure_skill(home: &Path) -> Option<PathBuf> {
    let folder = scripts(home);
    write(&folder.join("helpers.py"), &filled(home, HELPERS))?;
    write(&folder.join("cursor.js"), CURSOR)?;
    let skill = folder.parent()?.join("SKILL.md");
    write(&skill, &filled(home, SKILL))?;
    Some(skill)
}

/// Whether the user's Claude Code has Browser Use already: its plugin
/// turned on, or a server of that name of their own.
fn claude_has_browser_use(user: &Path) -> bool {
    let read = |path: PathBuf| {
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .unwrap_or(Value::Null)
    };
    let plugin = read(user.join(".claude/settings.json"))["enabledPlugins"]
        .as_object()
        .is_some_and(|all| {
            all.iter()
                .any(|(id, on)| id.starts_with("browser-use@") && on.as_bool() == Some(true))
        });
    plugin
        || read(user.join(".claude.json"))["mcpServers"]
            .as_object()
            .is_some_and(|all| all.contains_key("browser-use"))
}

/// A Claude Code plugin folder (`--plugin-dir`) under
/// `<home>/browser-plugin`: the skill, and the server when there is a
/// `uvx` and Claude has no Browser Use of its own.
pub fn ensure_claude_plugin(home: &Path, uvx: Option<&Path>) -> Option<PathBuf> {
    let user = env::var_os("HOME").map(PathBuf::from)?;
    claude_plugin(home, &user, uvx)
}

fn claude_plugin(home: &Path, user: &Path, uvx: Option<&Path>) -> Option<PathBuf> {
    ensure_skill(home)?;
    let root = home.join("browser-plugin");
    write(
        &root.join(".claude-plugin").join("plugin.json"),
        CLAUDE_PLUGIN_MANIFEST,
    )?;
    write(
        &root.join("skills").join("aries-browser").join("SKILL.md"),
        &filled(home, SKILL),
    )?;
    let servers = root.join(".mcp.json");
    match uvx.filter(|_| !claude_has_browser_use(user)) {
        Some(uvx) => {
            let (command, args) = command(uvx);
            let said = json!({"mcpServers": {SERVER: {"command": command, "args": args}}});
            write(
                &servers,
                &format!("{}\n", serde_json::to_string_pretty(&said).ok()?),
            )?;
        }
        None => {
            let _ = fs::remove_file(&servers);
        }
    }
    Some(root)
}

/// What an agent other than Claude is told, when it has the server.
pub fn hint(home: &Path, uvx: Option<&Path>) -> Option<String> {
    uvx?;
    let skill = ensure_skill(home)?;
    Some(format!(
        "Aries browser: when a task needs the user's own Chrome (their logins, their accounts), or the user wants to watch you work in a browser, read `{}` first. The tools are on the `{SERVER}` MCP server.",
        skill.display()
    ))
}

/// Gets the browser ready in the background: `uv` installed when this host
/// has no `uvx`, then the server's Python and package fetched once.
pub fn prepare() {
    tokio::task::spawn_local(async {
        if let Err(error) = ready().await {
            eprintln!("The browser tools are not ready: {error}");
        }
    });
}

async fn ready() -> Result<(), String> {
    let uvx = match uvx() {
        Some(uvx) => uvx,
        None => {
            let install = if cfg!(windows) {
                crate::platform::powershell(INSTALL_UV_WINDOWS)
            } else {
                let mut command = tokio::process::Command::new("/bin/sh");
                command.args(["-c", INSTALL_UV]);
                command
            };
            run(install, "the uv installer").await?;
            uvx().ok_or("uv was installed, but uvx is still not found")?
        }
    };
    let mut server = tokio::process::Command::new(&uvx);
    server.args(["--python", PYTHON, PACKAGE, "--help"]);
    run(server, &uvx.display().to_string()).await
}

/// Runs `command` (`program`, for what is said of it) with the system's
/// tools and the user's network settings; why it failed, in its last line.
async fn run(mut command: tokio::process::Command, program: &str) -> Result<(), String> {
    env::var_os("HOME").ok_or_else(|| "No home folder".to_owned())?;
    crate::platform::installer_env(&mut command, None);
    command
        .env("ANONYMIZED_TELEMETRY", "false")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(LIMIT, command.output())
        .await
        .map_err(|_| format!("{program} took too long"))?
        .map_err(|error| format!("{program}: {error}"))?;
    if out.status.success() {
        return Ok(());
    }
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_skill_names_its_own_folder() {
        let home = tempfile::tempdir().unwrap();
        let skill = ensure_skill(home.path()).unwrap();
        let folder = home.path().join("skills/aries-browser/scripts");
        let said = fs::read_to_string(&skill).unwrap();
        assert!(said.starts_with("---\nname: aries-browser\n"));
        assert!(said.contains(&format!(
            "exec(open('{}/helpers.py').read())",
            folder.display()
        )));
        assert!(!said.contains("{{SCRIPTS}}"));
        let helpers = fs::read_to_string(folder.join("helpers.py")).unwrap();
        assert!(helpers.contains(&format!("Path('{}/cursor.js')", folder.display())));
        assert!(folder.join("cursor.js").is_file());
    }

    #[test]
    fn a_quote_in_the_folder_stays_inside_the_python_string() {
        let home = Path::new("/Users/o'neil/.aries/service");
        assert!(filled(home, "'{{SCRIPTS}}'").contains("o\\'neil"));
    }

    #[test]
    fn claude_gets_the_server_unless_it_has_browser_use() {
        let home = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let uvx = Path::new("/opt/homebrew/bin/uvx");
        let root = claude_plugin(home.path(), user.path(), Some(uvx)).unwrap();
        assert!(root.join(".claude-plugin/plugin.json").is_file());
        assert!(root.join("skills/aries-browser/SKILL.md").is_file());
        let servers: Value =
            serde_json::from_slice(&fs::read(root.join(".mcp.json")).unwrap()).unwrap();
        let server = &servers["mcpServers"][SERVER];
        assert_eq!(server["command"], "/usr/bin/env");
        assert_eq!(
            server["args"],
            json!([
                "ANONYMIZED_TELEMETRY=false",
                "/opt/homebrew/bin/uvx",
                "--python",
                "3.12",
                PACKAGE,
                "--cli-mcp"
            ])
        );

        // Browser Use's own plugin on: the skill only.
        fs::create_dir_all(user.path().join(".claude")).unwrap();
        fs::write(
            user.path().join(".claude/settings.json"),
            r#"{"enabledPlugins":{"browser-use@claude-plugins-official":true}}"#,
        )
        .unwrap();
        claude_plugin(home.path(), user.path(), Some(uvx)).unwrap();
        assert!(!root.join(".mcp.json").exists());
        assert!(root.join("skills/aries-browser/SKILL.md").is_file());
    }

    #[test]
    fn no_uvx_no_server_and_no_hint() {
        let home = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let root = claude_plugin(home.path(), user.path(), None).unwrap();
        assert!(!root.join(".mcp.json").exists());
        assert!(hint(home.path(), None).is_none());
        let told = hint(home.path(), Some(Path::new("/usr/local/bin/uvx"))).unwrap();
        assert!(told.contains("skills/aries-browser/SKILL.md"));
        assert!(told.contains(SERVER));
    }
}
