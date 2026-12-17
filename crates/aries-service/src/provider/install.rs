//! Installing an agent's CLI on this host, each with its own installer,
//! into `~/.local/bin` (where [`super::binary`] looks): what a person
//! would paste into a terminal, run for them. On Windows the vendors'
//! PowerShell installers, each into its own folder [`super::on_host`]
//! looks in.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    env,
    path::PathBuf,
    process::Stdio,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::{mpsc, oneshot, watch},
};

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

/// An install under way on this host: what the installer last wrote, and
/// the ways to stop it and to wait on it.
struct Running {
    started: Instant,
    line: String,
    cancel: Option<oneshot::Sender<()>>,
    done: watch::Receiver<Option<Result<PathBuf, String>>>,
}

thread_local! {
    /// The installs under way, by family: one of each at a time.
    static RUNNING: RefCell<HashMap<&'static str, Running>> = RefCell::new(HashMap::new());
}

/// How many of the installer's last lines are kept, to show when it fails.
const TAIL: usize = 40;

/// How often what the installer writes is told, at most.
const TELL: Duration = Duration::from_millis(300);

/// Takes the install out of [`RUNNING`] however its task ends.
struct Registered(&'static str);

impl Drop for Registered {
    fn drop(&mut self) {
        RUNNING.with_borrow_mut(|running| running.remove(self.0));
    }
}

fn progress(family: &str, started: Instant, line: &str) -> Value {
    json!({"family":family,"running":true,"line":line,
        "elapsedMs":u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)})
}

/// The installs under way, as each is told while it runs.
pub(crate) fn running() -> Vec<Value> {
    RUNNING.with_borrow(|running| {
        running
            .iter()
            .map(|(family, run)| progress(family, run.started, &run.line))
            .collect()
    })
}

/// Stops `family`'s install, if one is under way.
pub(crate) fn cancel(family: &str) {
    RUNNING.with_borrow_mut(|running| {
        if let Some(cancel) = running.get_mut(family).and_then(|run| run.cancel.take()) {
            let _ = cancel.send(());
        }
    });
}

/// Installs `family`'s CLI, telling `tell` how it goes (`provider.install.update`:
/// the line the installer last wrote while it runs, then how it ended, with
/// the last of its output when it failed). Asked again while it runs, waits
/// on the same install. Where the CLI now is, or why it is not.
pub(crate) async fn install(family: &'static str, tell: impl Fn(Value)) -> Result<PathBuf, String> {
    let joined = RUNNING.with_borrow(|running| running.get(family).map(|run| run.done.clone()));
    if let Some(mut done) = joined {
        return match done.wait_for(Option::is_some).await {
            Ok(result) => result.clone().unwrap_or_else(|| Err(STOPPED.to_owned())),
            Err(_) => Err(STOPPED.to_owned()),
        };
    }
    let (cancel, cancelled) = oneshot::channel();
    let (done, waiting) = watch::channel(None);
    let started = Instant::now();
    RUNNING.with_borrow_mut(|running| {
        running.insert(
            family,
            Running {
                started,
                line: String::new(),
                cancel: Some(cancel),
                done: waiting,
            },
        )
    });
    let registered = Registered(family);
    tell(progress(family, started, ""));
    let mut tail = VecDeque::with_capacity(TAIL);
    let result = run(family, cancelled, &mut tail, |line| {
        RUNNING.with_borrow_mut(|running| {
            if let Some(run) = running.get_mut(family) {
                line.clone_into(&mut run.line);
            }
        });
        tell(progress(family, started, line));
    })
    .await;
    drop(registered);
    let mut ended = json!({"family":family,"running":false});
    if let Err(error) = &result {
        ended["error"] = json!(error);
        ended["log"] = json!(tail);
    }
    tell(ended);
    let _ = done.send(Some(result.clone()));
    result
}

const STOPPED: &str = "The install was stopped";

/// A line as a person would read it: no colours or cursor moves, no
/// control characters.
fn readable(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // A CSI sequence ends at its first letter; any other escape is two characters.
            if chars.next_if_eq(&'[').is_some() {
                while chars.next().is_some_and(|c| !c.is_ascii_alphabetic()) {}
            } else {
                chars.next();
            }
        } else if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    out.trim().to_owned()
}

/// Sends what `stream` writes, a line at a time: a progress bar's redraws
/// (ended by a carriage return) each count as one.
async fn lines(mut stream: impl AsyncRead + Unpin, to: mpsc::UnboundedSender<String>) {
    let mut held = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let read = match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        for &byte in &chunk[..read] {
            if byte == b'\n' || byte == b'\r' {
                let line = readable(&held);
                held.clear();
                if !line.is_empty() && to.send(line).is_err() {
                    return;
                }
            } else if held.len() < 4096 {
                held.push(byte);
            }
        }
    }
    let line = readable(&held);
    if !line.is_empty() {
        let _ = to.send(line);
    }
}

/// Runs an installer's `command` to its end, as [`run`] says.
async fn drive(
    mut command: tokio::process::Command,
    cancelled: oneshot::Receiver<()>,
    tail: &mut VecDeque<String>,
    mut on_line: impl FnMut(&str),
) -> Result<(), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Its own group, so that stopping it stops what it started (a download).
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let pid = child.id();
    let (to, mut from) = mpsc::unbounded_channel();
    if let Some(out) = child.stdout.take() {
        tokio::spawn(lines(out, to.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(lines(err, to.clone()));
    }
    drop(to);
    let ended = {
        let work = async {
            let mut tick = tokio::time::interval(TELL);
            let mut told = true;
            loop {
                tokio::select! {
                    line = from.recv() => match line {
                        Some(line) => {
                            if tail.len() == TAIL {
                                tail.pop_front();
                            }
                            tail.push_back(line);
                            told = false;
                        }
                        None => break,
                    },
                    _ = tick.tick(), if !told => {
                        if let Some(line) = tail.back() {
                            on_line(line);
                        }
                        told = true;
                    }
                }
            }
            child.wait().await
        };
        tokio::select! {
            status = work => Ok(status),
            Ok(()) = cancelled => Err(STOPPED),
            () = tokio::time::sleep(LIMIT) => Err("The installer took too long"),
        }
    };
    let status = match ended {
        Ok(status) => status.map_err(|error| error.to_string())?,
        Err(why) => {
            if let Some(pid) = pid {
                crate::platform::kill_tree(pid);
            }
            let _ = child.wait().await;
            return Err(why.to_owned());
        }
    };
    if !status.success() {
        return Err(tail
            .back()
            .cloned()
            .unwrap_or_else(|| format!("The installer stopped ({status})")));
    }
    Ok(())
}

/// Runs `family`'s installer until it ends, is `cancelled` or takes too
/// long, keeping the last of its lines in `tail` and telling `on_line` the
/// newest, no more often than [`TELL`].
async fn run(
    family: &str,
    cancelled: oneshot::Receiver<()>,
    tail: &mut VecDeque<String>,
    on_line: impl FnMut(&str),
) -> Result<PathBuf, String> {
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
    drive(command, cancelled, tail, on_line).await?;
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

    #[test]
    fn a_line_is_read_without_its_colours() {
        assert_eq!(
            readable(b"\x1b[32m  Downloading\x1b[0m 42%\x07 "),
            "Downloading 42%"
        );
        assert_eq!(readable(b"\x1b[2K"), "");
    }

    #[tokio::test]
    async fn a_progress_bar_is_told_a_redraw_at_a_time() {
        let (to, mut from) = mpsc::unbounded_channel();
        lines(&b"one\r\n\x1b[1mtwo\x1b[0m\r 50%\r100%\nlast"[..], to).await;
        let mut got = Vec::new();
        while let Some(line) = from.recv().await {
            got.push(line);
        }
        assert_eq!(got, ["one", "two", "50%", "100%", "last"]);
    }

    #[tokio::test]
    async fn an_unknown_family_fails_and_says_so_to_those_watching() {
        let told = RefCell::new(Vec::new());
        let result = install("nothing", |update| told.borrow_mut().push(update)).await;
        assert_eq!(result.unwrap_err(), "Aries does not install this agent");
        let told = told.into_inner();
        assert_eq!(told.first().unwrap()["running"], true);
        let last = told.last().unwrap();
        assert_eq!(last["running"], false);
        assert_eq!(last["error"], "Aries does not install this agent");
        assert!(running().is_empty());
    }

    #[cfg(unix)]
    fn bash(script: &str) -> tokio::process::Command {
        let mut command = tokio::process::Command::new("/bin/bash");
        command.arg("-c").arg(script);
        command
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_installer_is_told_as_it_writes_and_fails_with_its_last_lines() {
        let (_cancel, cancelled) = oneshot::channel();
        let (mut tail, mut seen) = (VecDeque::new(), Vec::new());
        let result = drive(
            bash("echo fetching; sleep 0.5; echo unpacking >&2; sleep 0.5; echo 'no space left'; exit 3"),
            cancelled,
            &mut tail,
            |line| seen.push(line.to_owned()),
        )
        .await;
        assert_eq!(result.unwrap_err(), "no space left");
        assert_eq!(tail, ["fetching", "unpacking", "no space left"]);
        assert_eq!(seen[..2], ["fetching", "unpacking"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stopped_installer_ends_at_once_with_what_it_started() {
        let (cancel, cancelled) = oneshot::channel();
        let mut tail = VecDeque::new();
        let began = Instant::now();
        let stopping = async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            let _ = cancel.send(());
        };
        let (result, ()) = tokio::join!(
            drive(
                bash("sleep 60 & echo $!; wait"),
                cancelled,
                &mut tail,
                |_| {}
            ),
            stopping
        );
        assert_eq!(result.unwrap_err(), STOPPED);
        assert!(began.elapsed() < Duration::from_secs(10));
        // The `sleep` it started is gone with it (or dead and not yet reaped).
        let started = tail[0].clone();
        let state = || {
            let out = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &started])
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        };
        let mut left = 20;
        while !(state().is_empty() || state().starts_with('Z')) {
            left -= 1;
            assert!(left > 0, "still running: {}", state());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}
