//! What differs between the systems the service runs on: macOS and Linux,
//! where a POSIX shell, `HOME` and bare program names are a given, and
//! Windows, where none of them is.

pub(crate) mod disk;
pub(crate) mod gatekeeper;
pub(crate) mod signature;

use std::{
    env,
    ffi::OsString,
    io,
    path::{Path, PathBuf},
};

/// `HOME` on Windows, where only `USERPROFILE` is set: the service and
/// what it runs read the user's folder from `HOME`. Elsewhere nothing.
pub fn ensure_home() {
    #[cfg(windows)]
    if env::var_os("HOME").is_none()
        && let Some(profile) = env::var_os("USERPROFILE")
    {
        // SAFETY: called from `main` before the runtime, so no other
        // thread exists to read the environment while it changes.
        unsafe { env::set_var("HOME", profile) }
    }
}

/// The names `program` may have on disk: itself, and on Windows with the
/// extensions a command can run under (`claude.exe`, an npm shim's
/// `gemini.cmd`).
pub fn program_names(program: &str) -> Vec<OsString> {
    if cfg!(windows) && Path::new(program).extension().is_none() {
        ["exe", "cmd", "bat"]
            .iter()
            .map(|extension| format!("{program}.{extension}").into())
            .collect()
    } else {
        vec![program.into()]
    }
}

pub fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// `program` in `dir`, under the first of its names that is a file.
pub fn in_dir(dir: &Path, program: &str) -> Option<PathBuf> {
    program_names(program)
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| is_executable_file(path))
}

/// The POSIX shell that runs the commands of hooks, plugins and
/// automations (`sh -c …`): `sh`, and on Windows Git for Windows' own
/// (`Git\bin\sh.exe`, which Claude Code needs there too), found beside
/// the `git` on `PATH` or where Git installs; `sh` when there is none,
/// which then fails to start with a clear error.
pub fn posix_shell() -> PathBuf {
    if !cfg!(windows) {
        return PathBuf::from("sh");
    }
    git_bash().unwrap_or_else(|| PathBuf::from("sh"))
}

/// Git for Windows' `sh.exe`, if this host has it.
fn git_bash() -> Option<PathBuf> {
    // Claude Code's own setting for it, when the user made one.
    if let Some(bash) = env::var_os("CLAUDE_CODE_GIT_BASH_PATH").map(PathBuf::from)
        && let Some(sh) = bash.parent().map(|dir| dir.join("sh.exe"))
        && sh.is_file()
    {
        return Some(sh);
    }
    let mut roots: Vec<PathBuf> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.join("git.exe").is_file())
        // `Git\cmd`, `Git\bin` or `Git\mingw64\bin`: the install is above.
        .flat_map(|dir| {
            dir.ancestors()
                .skip(1)
                .take(2)
                .map(Path::to_path_buf)
                .collect::<Vec<_>>()
        })
        .collect();
    for variable in ["ProgramFiles", "ProgramW6432", "LOCALAPPDATA"] {
        if let Some(base) = env::var_os(variable).map(PathBuf::from) {
            roots.push(base.join("Git"));
            roots.push(base.join("Programs").join("Git"));
        }
    }
    roots
        .into_iter()
        .flat_map(|root| {
            [
                root.join("bin").join("sh.exe"),
                root.join("usr").join("bin").join("sh.exe"),
            ]
        })
        .find(|sh| sh.is_file())
}

/// A command run by the POSIX shell: `sh -c <script>`.
pub fn sh(script: &str) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(posix_shell());
    command.arg("-c").arg(script);
    command
}

/// [`sh`], for code that waits on it without the runtime.
pub fn sh_std(script: &str) -> std::process::Command {
    let mut command = std::process::Command::new(posix_shell());
    command.arg("-c").arg(script);
    command
}

/// A PowerShell script, as Windows' installers are run:
/// `irm https://… | iex` without the user's profile or policy getting in.
pub fn powershell(script: &str) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("powershell.exe");
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &format!(
            "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; {script}"
        ),
    ]);
    command
}

/// Ends the process `pid` and every process it started: on Unix its
/// process group (started with `process_group(0)`), on Windows its tree.
pub fn kill_tree(pid: u32) {
    #[cfg(unix)]
    {
        // Guard against pid == 0 (which would signal our own process group)
        // and values that overflow pid_t (c_int).
        if pid == 0 || pid > i32::MAX as u32 {
            return;
        }
        unsafe extern "C" {
            fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
        }
        const SIGKILL: std::ffi::c_int = 9;
        // SAFETY: `pid` is in `1..=i32::MAX`, so `-(pid as c_int)` is a valid
        // negative process-group id for POSIX `kill(2)` without spawning a child.
        unsafe {
            let _ = kill(-(pid as std::ffi::c_int), SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("taskkill");
        command.args(["/T", "/F", "/PID", &pid.to_string()]);
        let _ = command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(any(unix, windows)))]
    let _ = pid;
}

/// What an installer run on the user's behalf is given of this process's
/// environment: on Unix the system's tools only (`extra` first), the user's
/// folder, language and network settings; on Windows all of it (the system
/// it needs is in variables such as `SystemRoot`), with `extra` first on
/// its `PATH`.
pub fn installer_env(command: &mut tokio::process::Command, extra: Option<&Path>) {
    if cfg!(windows) {
        if let Some(dir) = extra {
            let mut path = vec![dir.to_path_buf()];
            path.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
            if let Ok(joined) = env::join_paths(path) {
                command.env("PATH", joined);
            }
        }
        return;
    }
    let mut path = "/usr/bin:/bin:/usr/sbin:/sbin".to_owned();
    if let Some(dir) = extra {
        path = format!("{}:{path}", dir.display());
    }
    command.env_clear().env("PATH", path);
    if let Some(home) = env::var_os("HOME") {
        command.env("HOME", home);
    }
    // Its own shell, for an installer that puts `~/.local/bin` on its `PATH`.
    command.env(
        "SHELL",
        env::var_os("SHELL").unwrap_or_else(|| "/bin/bash".into()),
    );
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
}

/// The service started in the background: on Windows with a console of its
/// own that shows no window, which the agents and tools it runs share
/// (without one, each console program it started would open a window).
/// Nothing elsewhere.
pub fn in_background(command: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    command
}

/// A link at `link` to the folder `target`: a symbolic link, and on
/// Windows, where one needs Developer Mode or an administrator, a
/// directory junction when it cannot be made.
pub fn link_dir(target: &Path, link: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(target, link).is_ok() {
            return Ok(());
        }
        // A junction takes a full path only.
        let target = std::path::absolute(target)?;
        let out = std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(&target)
            .stdin(std::process::Stdio::null())
            .output()?;
        if out.status.success() {
            Ok(())
        } else {
            Err(io::Error::other(
                String::from_utf8_lossy(&out.stderr).trim().to_owned(),
            ))
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, link);
        Err(io::Error::other("Links are not made on this system"))
    }
}

/// Takes away the link at `path` (never what it leads to): on Windows a
/// link to a folder, or a junction, goes as a folder does.
pub fn remove_link(path: &Path) -> io::Result<()> {
    if cfg!(windows) {
        std::fs::remove_dir(path).or_else(|_| std::fs::remove_file(path))
    } else {
        std::fs::remove_file(path)
    }
}

/// Where the link at `path` leads, as it was given: on Windows without the
/// `\\?\` a junction's target is read back with.
pub fn read_link(path: &Path) -> io::Result<PathBuf> {
    let target = std::fs::read_link(path)?;
    if cfg!(windows)
        && let Some(rest) = target.to_str().and_then(|text| text.strip_prefix(r"\\?\"))
        && !rest.starts_with("UNC\\")
    {
        return Ok(PathBuf::from(rest));
    }
    Ok(target)
}

pub(crate) async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match tokio::io::AsyncReadExt::read(&mut reader, &mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if kept.len() < limit {
                    let take = (limit - kept.len()).min(n);
                    kept.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn read_capped_bounds_memory_while_draining_to_eof() {
        let big = vec![b'x'; 64 * 1024];
        let captured = read_capped(std::io::Cursor::new(big), 4096).await;
        assert_eq!(captured.len(), 4096);
        assert!(captured.iter().all(|&b| b == b'x'));
    }

    #[test]
    fn a_program_s_names_on_this_system() {
        let names = program_names("claude");
        if cfg!(windows) {
            assert_eq!(
                names,
                ["claude.exe", "claude.cmd", "claude.bat"].map(OsString::from)
            );
        } else {
            assert_eq!(names, [OsString::from("claude")]);
        }
        assert_eq!(program_names("tool.exe"), [OsString::from("tool.exe")]);
    }

    #[test]
    fn a_folder_s_link_is_made_read_and_taken_away() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("skill");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("SKILL.md"), "x").unwrap();
        let link = dir.path().join("link");
        link_dir(&target, &link).unwrap();
        assert!(link.join("SKILL.md").is_file());
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(read_link(&link).unwrap(), target);
        remove_link(&link).unwrap();
        assert!(link.symlink_metadata().is_err());
        assert!(target.join("SKILL.md").is_file());
    }

    #[test]
    fn the_shell_runs_a_script() {
        if cfg!(unix) {
            let out = sh_std("printf %s \"$0\"").output().unwrap();
            assert!(out.status.success());
        }
    }
}
