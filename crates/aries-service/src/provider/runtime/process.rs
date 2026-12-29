use serde_json::Value;
use std::{
    collections::VecDeque,
    io,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout},
    task::JoinHandle,
};

pub(crate) struct CliCommandBuilder {
    command: tokio::process::Command,
}

impl CliCommandBuilder {
    pub(crate) fn new(program: &Path) -> Self {
        Self {
            command: tokio::process::Command::new(program),
        }
    }

    pub(crate) fn settings_args(mut self, settings: &Value) -> Self {
        if let Some(extra) = settings["command"].as_array() {
            self.command
                .args(extra.iter().skip(1).filter_map(Value::as_str));
        }
        self
    }

    pub(crate) fn env_remove(mut self, removed: &[&str]) -> Self {
        for name in removed {
            self.command.env_remove(name);
        }
        self
    }

    pub(crate) fn args(mut self, args: &[String]) -> Self {
        self.command.args(args);
        self
    }

    pub(crate) fn envs(mut self, env: &[(&str, &str)]) -> Self {
        self.command.envs(env.iter().copied());
        self
    }

    pub(crate) fn settings_env(mut self, settings: &Value) -> Self {
        if let Some(env) = settings["env"].as_object() {
            self.command.envs(
                env.iter()
                    .filter_map(|(key, value)| Some((key, value.as_str()?))),
            );
        }
        self
    }

    pub(crate) fn cwd(mut self, cwd: impl AsRef<Path>) -> Self {
        self.command.current_dir(cwd);
        self
    }

    pub(crate) fn into_command(mut self) -> tokio::process::Command {
        self.command.kill_on_drop(true);
        self.command
    }
}

pub(crate) struct Process {
    program: crate::models::Revision,
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    errors: Arc<Mutex<VecDeque<String>>>,
    stderr_task: Option<JoinHandle<()>>,
}

impl Drop for Process {
    fn drop(&mut self) {
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
    }
}

impl Process {
    pub(crate) fn current(&self) -> bool {
        self.program.current()
    }

    pub(crate) fn spawn(
        family: &str,
        settings: &Value,
        cwd: &str,
        args: &[String],
        env: &[(&str, &str)],
    ) -> io::Result<Self> {
        Self::spawn_without(family, settings, cwd, args, env, &[])
    }

    pub(crate) fn spawn_without(
        family: &str,
        settings: &Value,
        cwd: &str,
        args: &[String],
        env: &[(&str, &str)],
        removed: &[&str],
    ) -> io::Result<Self> {
        if settings["enabled"] == false {
            return Err(io::Error::other("This provider is disabled"));
        }
        let program = super::discovery::executable(family, settings)
            .ok_or_else(|| io::Error::other(format!("{family} is not installed on this host")))?;
        let mut command = CliCommandBuilder::new(&program)
            .settings_args(settings)
            .env_remove(removed)
            .args(args)
            .envs(env)
            .settings_env(settings)
            .cwd(cwd)
            .into_command();
        command.stderr(Stdio::piped());
        Self::from_command(family, program, command)
    }

    pub(crate) fn from_command(
        name: &str,
        program: PathBuf,
        mut command: tokio::process::Command,
    ) -> io::Result<Self> {
        let program = crate::models::Revision::read(program);
        let mut child = command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let errors = Arc::new(Mutex::new(VecDeque::new()));
        let stderr_task = child.stderr.take().map(|stderr| {
            let name = name.to_owned();
            let errors = Arc::clone(&errors);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("{name}: {line}");
                    if let Ok(mut kept) = errors.lock() {
                        if kept.len() == 8 {
                            kept.pop_front();
                        }
                        kept.push_back(line);
                    }
                }
            })
        });
        Ok(Self {
            program,
            input: child
                .stdin
                .take()
                .ok_or_else(|| io::Error::other("No CLI input"))?,
            output: BufReader::new(
                child
                    .stdout
                    .take()
                    .ok_or_else(|| io::Error::other("No CLI output"))?,
            )
            .lines(),
            child,
            errors,
            stderr_task,
        })
    }

    pub(crate) async fn send(&mut self, message: &Value) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(message).map_err(io::Error::other)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await?;
        self.input.flush().await
    }

    pub(crate) async fn send_line_and_close(&mut self, line: &str) -> io::Result<()> {
        self.input.write_all(format!("{line}\n").as_bytes()).await?;
        self.input.flush().await?;
        let _ = self.input.shutdown().await;
        Ok(())
    }

    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    pub(crate) fn find_stderr<T>(&self, mut f: impl FnMut(&str) -> Option<T>) -> Option<T> {
        let kept = self.errors.lock().ok()?;
        kept.iter().find_map(|line| f(line))
    }

    async fn drain_stderr(&mut self) -> String {
        if let Some(mut task) = self.stderr_task.take()
            && tokio::time::timeout(Duration::from_millis(250), &mut task)
                .await
                .is_err()
        {
            task.abort();
        }
        self.errors
            .lock()
            .ok()
            .map(|kept| kept.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    }

    pub(crate) async fn wait_with_stderr(
        mut self,
        timeout: Duration,
    ) -> Result<io::Result<(ExitStatus, String)>, tokio::time::error::Elapsed> {
        let status = tokio::time::timeout(timeout, self.child.wait()).await?;
        let said = self.drain_stderr().await;
        Ok(status.map(|s| (s, said)))
    }

    pub(crate) async fn ended(mut self) -> String {
        let status = match tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await {
            Ok(Ok(status)) => status.to_string(),
            _ => "no exit status".to_owned(),
        };
        let said = self.drain_stderr().await;
        if said.is_empty() {
            status
        } else {
            format!("{status}: {said}")
        }
    }
}

pub(crate) async fn line(process: &mut Option<Process>) -> Option<String> {
    match process {
        Some(process) => process.output.next_line().await.ok().flatten(),
        None => std::future::pending().await,
    }
}

pub(crate) async fn send(process: &mut Option<Process>, message: &Value) -> io::Result<()> {
    match process {
        Some(process) => process.send(message).await,
        None => Ok(()),
    }
}
