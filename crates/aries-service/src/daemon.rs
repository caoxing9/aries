use crate::{
    host::{self, Host},
    import, models, orchestration, platform, push, schedule, state, todo, transfer, worktree_gc,
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    env, fs, io,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    rc::Rc,
    time::Duration,
};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::{
    net::TcpListener,
    time::{MissedTickBehavior, interval},
};

#[cfg(unix)]
struct UnixSocketGuard(Option<PathBuf>);

#[cfg(unix)]
impl UnixSocketGuard {
    fn cleanup(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(unix)]
impl Drop for UnixSocketGuard {
    fn drop(&mut self) {
        self.cleanup();
    }
}

#[cfg(unix)]
fn bind_unix_socket(home: &Path) -> Option<(UnixListener, UnixSocketGuard, PathBuf)> {
    use std::os::unix::fs::PermissionsExt;
    let path = home.join("aries.sock");
    let _ = fs::remove_file(&path);
    match UnixListener::bind(&path) {
        Ok(listener) => {
            if let Err(error) = fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
                eprintln!("Could not set permissions on {}: {error}", path.display());
            }
            Some((listener, UnixSocketGuard(Some(path.clone())), path))
        }
        Err(error) => {
            eprintln!(
                "Unix socket {} unavailable ({error}); using loopback TCP only",
                path.display()
            );
            None
        }
    }
}

#[cfg(unix)]
async fn accept_unix(listener: &Option<UnixListener>) -> io::Result<UnixStream> {
    match listener {
        Some(listener) => listener.accept().await.map(|(stream, _)| stream),
        None => std::future::pending().await,
    }
}

#[cfg(not(unix))]
async fn accept_unix(_listener: &Option<()>) -> io::Result<tokio::net::TcpStream> {
    std::future::pending().await
}

#[cfg(unix)]
async fn terminated(signal: &mut Option<tokio::signal::unix::Signal>) {
    match signal {
        Some(signal) => {
            signal.recv().await;
        }
        None => std::future::pending().await,
    }
}

#[cfg(not(unix))]
async fn terminated(_signal: &mut Option<()>) {
    std::future::pending().await
}

pub(crate) fn service_lock(home: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(home.join("service.lock"))
}

fn running(home: &Path) -> Result<bool, crate::Error> {
    match service_lock(home)?.try_lock() {
        Ok(()) => Ok(false),
        Err(fs::TryLockError::WouldBlock) => Ok(true),
        Err(fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

pub(crate) async fn serve(home: PathBuf) -> Result<(), crate::Error> {
    let lock = service_lock(&home)?;
    lock.try_lock()?;
    let cfg: Value = match fs::read(home.join("config.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Value::Null,
        Err(error) => return Err(error.into()),
    };
    let address: SocketAddr = env::var("ARIES_SERVICE_LISTEN")
        .unwrap_or_else(|_| {
            cfg.pointer("/daemon/listen")
                .and_then(Value::as_str)
                .unwrap_or("127.0.0.1:0")
                .into()
        })
        .parse()?;
    if !address.ip().is_loopback() {
        return Err("The agent service requires a loopback address".into());
    }
    let listener = TcpListener::bind(address).await?;
    let address = listener.local_addr()?;
    #[cfg(unix)]
    let (unix_listener, mut unix_guard, unix_socket_path) = match bind_unix_socket(&home) {
        Some((listener, guard, path)) => (Some(listener), Some(guard), Some(path)),
        None => (None, None, None),
    };
    #[cfg(not(unix))]
    let unix_listener: Option<()> = None;
    import::adopt(&home);
    let mut kept = state::State::load(&home)?;
    if schedule::adopt(&home, &mut kept.schedules) {
        kept.save(&home)?;
    }
    let host = Host::new(home.clone(), kept)?;
    todo::recover_orphaned_checks(&home);
    transfer::prune(&home);
    let token = Rc::new(state::id());
    state::write(&home, "local-credential", token.as_bytes())?;
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut pid_doc = json!({"listen":address.to_string(),"pid":std::process::id(),"version":env!("CARGO_PKG_VERSION")});
    #[cfg(unix)]
    if let Some(ref sock) = unix_socket_path {
        pid_doc["socket"] = json!(sock.display().to_string());
    }
    state::write(&home, "aries.pid", &serde_json::to_vec(&pid_doc)?)?;
    #[cfg(unix)]
    {
        let bin = home.join("bin");
        let _ = fs::create_dir_all(&bin);
        let _ = fs::remove_file(bin.join("aries"));
        if let Err(error) = env::current_exe()
            .and_then(|program| std::os::unix::fs::symlink(program, bin.join("aries")))
        {
            eprintln!("`aries` is not there for automations: {error}");
        }
    }
    for left in ["browser-plugin", "skills/aries-browser"] {
        let _ = fs::remove_dir_all(home.join(left));
    }
    let host = Rc::new(RefCell::new(host));
    host::start_background_flusher(&host);
    push::start(&host);
    let mut pushes = interval(Duration::from_secs(1));
    let mut again = false;
    let mut poll = interval(Duration::from_millis(200));
    let mut schedules = interval(Duration::from_secs(1));
    let mut checkouts = interval(Duration::from_secs(2));
    checkouts.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut models = interval(Duration::from_secs(10));
    models.set_missed_tick_behavior(MissedTickBehavior::Delay);
    orchestration::reconcile_inboxes(&host);
    let mut inboxes = interval(Duration::from_secs(2));
    inboxes.set_missed_tick_behavior(MissedTickBehavior::Delay);
    worktree_gc::spawn_periodic_sweep(&host);
    crate::usage_scan::spawn_periodic_measure(home.clone());
    let mut worktree_gc_tick = interval(Duration::from_secs(600));
    worktree_gc_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    #[cfg(unix)]
    let mut terminate =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    #[cfg(not(unix))]
    let mut terminate: Option<()> = None;
    let mut todos_tick = interval(Duration::from_secs(60));
    todos_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = schedules.tick() => {
                schedule::due(&host);
                schedule::send_waiting(&host);
            }
            _ = todos_tick.tick() => todo::tick(&host),
            _ = checkouts.tick() => host::watch_checkouts(&host),
            _ = models.tick() => {
                models::watch::poll(&host);
                crate::provider::approvals::poll(&host);
            }
            _ = inboxes.tick() => {
                orchestration::reconcile_inboxes(&host);
                crate::peers::sweep(&host);
            }
            _ = worktree_gc_tick.tick() => worktree_gc::spawn_periodic_sweep(&host),
            _ = pushes.tick() => {
                let host = &mut *host.borrow_mut();
                host.push.tick();
                host.push.live(&host.state);
            }
            result = listener.accept() => match result {
                Ok((stream, _)) => {
                    let (shared, token) = (host.clone(), token.clone());
                    tokio::task::spawn_local(async move {
                        if let Err(error) = crate::server::serve_connection(stream, shared, token).await {
                            eprintln!("A connection ended: {error}");
                        }
                    });
                }
                Err(error) => {
                    eprintln!("A connection was not taken: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            result = accept_unix(&unix_listener) => match result {
                Ok(stream) => {
                    let (shared, token) = (host.clone(), token.clone());
                    tokio::task::spawn_local(async move {
                        if let Err(error) = crate::server::serve_connection(stream, shared, token).await {
                            eprintln!("A unix connection ended: {error}");
                        }
                    });
                }
                Err(error) => {
                    eprintln!("A unix connection was not taken: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            _ = terminated(&mut terminate) => break,
            _ = poll.tick() => {
                if fs::read_to_string(home.join("stop")).ok().as_deref() == Some(token.as_str()) {
                    break;
                }
                if host.borrow().restart {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    again = true;
                    break;
                }
            }
        }
    }
    #[cfg(unix)]
    {
        drop(unix_listener);
        if let Some(mut guard) = unix_guard.take() {
            guard.cleanup();
        }
    }
    if !again && host.borrow_mut().push.end_lives() {
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
    host::flush_all_on_shutdown(&host).await;
    fs::remove_file(home.join("aries.pid"))?;
    fs::remove_file(home.join("local-credential"))?;
    let _ = fs::remove_file(home.join("stop"));
    if again {
        drop(host);
        drop(lock);
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(home.join("service.log"))?;
        platform::in_background(&mut Command::new(env::current_exe()?))
            .args(["daemon", "run", "--home"])
            .arg(&home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()?;
    }
    Ok(())
}

pub(crate) async fn start(home: &Path) -> Result<(), crate::Error> {
    if running(home)? && home.join("aries.pid").is_file() {
        return Ok(());
    }
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("service.log"))?;
    let mut child = platform::in_background(&mut Command::new(env::current_exe()?))
        .args(["daemon", "run", "--home"])
        .arg(home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log)
        .spawn()?;
    for _ in 0..200 {
        if let Ok(bytes) = fs::read(home.join("aries.pid"))
            && let Ok(pid) = serde_json::from_slice::<Value>(&bytes)
            && pid["pid"].as_u64() == Some(u64::from(child.id()))
        {
            return Ok(());
        }
        if let Some(status) = child.try_wait()? {
            if running(home)? && home.join("aries.pid").is_file() {
                return Ok(());
            }
            return Err(format!(
                "Service exited ({status}), see {}",
                home.join("service.log").display()
            )
            .into());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    child.kill()?;
    child.wait()?;
    Err("Service startup timed out".into())
}

pub(crate) async fn stop(home: &Path) -> Result<(), crate::Error> {
    if !running(home)? {
        return Ok(());
    }
    state::write(home, "stop", &fs::read(home.join("local-credential"))?)?;
    for _ in 0..200 {
        if !running(home)? {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Err("Service stop timed out".into())
}

pub(crate) async fn dispatch(home: PathBuf, args: &[String]) -> Result<(), crate::Error> {
    match args
        .first()
        .map(String::as_str)
        .zip(args.get(1).map(String::as_str))
    {
        Some(("daemon", "run")) => tokio::task::LocalSet::new().run_until(serve(home)).await,
        Some(("daemon", "start")) => start(&home).await,
        Some(("daemon", "stop")) => stop(&home).await,
        _ => Err("Usage: aries-service daemon run|start|stop [--home DIR]".into()),
    }
}
