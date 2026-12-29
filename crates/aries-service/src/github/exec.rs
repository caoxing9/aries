use super::parse::repo_of_remote;
use serde_json::Value;
use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};

const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const CMD_TIMEOUT: Duration = Duration::from_secs(60);
const GH_MISSING: &str =
    "GitHub CLI (gh) is not installed on the computer: brew install gh, then gh auth login";
pub(super) const GH_UNAUTH: &str = "GitHub CLI on the computer is not signed in: run gh auth login";

#[derive(Debug, Clone)]
pub(crate) struct CommandOutput {
    pub(crate) code: i32,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

pub(crate) trait Runner: Sync {
    fn gh_path(&self) -> Option<PathBuf>;
    fn exec<'a>(
        &'a self,
        program: &'a Path,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CommandOutput, String>> + Send + 'a>>;
    fn sleep<'a>(&'a self, ms: u64) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;
}

pub(super) struct SystemRunner;

impl Runner for SystemRunner {
    fn gh_path(&self) -> Option<PathBuf> {
        crate::provider::on_host("gh")
    }

    fn exec<'a>(
        &'a self,
        program: &'a Path,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CommandOutput, String>> + Send + 'a>> {
        Box::pin(exec_system(program, args))
    }

    fn sleep<'a>(&'a self, ms: u64) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(tokio::time::sleep(Duration::from_millis(ms)))
    }
}

pub(super) enum ReadError {
    Io(std::io::Error),
    TooLarge,
}

pub(super) async fn read_capped<R: AsyncRead + Unpin>(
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

pub(super) async fn exec_system(program: &Path, args: &[String]) -> Result<CommandOutput, String> {
    let resolved = if program == Path::new("git") {
        crate::provider::on_host("git").unwrap_or_else(|| PathBuf::from("git"))
    } else {
        program.to_path_buf()
    };
    let mut child = Command::new(&resolved)
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let stdout = child.stdout.take().ok_or("No command stdout")?;
    let stderr = child.stderr.take().ok_or("No command stderr")?;
    let outcome = timeout(CMD_TIMEOUT, async {
        let (out_bytes, err_bytes) = tokio::try_join!(
            read_capped(stdout, MAX_OUTPUT_BYTES),
            read_capped(stderr, MAX_OUTPUT_BYTES),
        )
        .map_err(|err| match err {
            ReadError::TooLarge => "Command output exceeded 16 MiB".to_owned(),
            ReadError::Io(io) => io.to_string(),
        })?;
        let status = child.wait().await.map_err(|error| error.to_string())?;
        Ok(CommandOutput {
            code: status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&out_bytes).into_owned(),
            stderr: String::from_utf8_lossy(&err_bytes).into_owned(),
        })
    })
    .await;
    match outcome {
        Ok(Ok(output)) => Ok(output),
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

pub(super) fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).to_owned()).collect()
}

pub(super) async fn gh<R: Runner>(runner: &R, args: &[String]) -> Result<String, String> {
    let path = runner.gh_path().ok_or_else(|| GH_MISSING.to_owned())?;
    let out = runner.exec(&path, args).await?;
    if out.code == 0 {
        return Ok(out.stdout);
    }
    if out.stderr.contains("gh auth login") {
        return Err(GH_UNAUTH.to_owned());
    }
    let first = out
        .stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("gh failed");
    Err(first.to_owned())
}

pub(super) async fn gh_json<R: Runner>(runner: &R, args: &[String]) -> Result<Value, String> {
    let text = gh(runner, args).await?;
    serde_json::from_str(&text).map_err(|error| format!("gh answered something else: {error}"))
}

pub(super) async fn repo_of_folder<R: Runner>(runner: &R, root: &str) -> Option<String> {
    let args = strings(&["-C", root, "remote", "get-url", "origin"]);
    let out = runner.exec(Path::new("git"), &args).await.ok()?;
    (out.code == 0)
        .then(|| repo_of_remote(&out.stdout))
        .flatten()
}
