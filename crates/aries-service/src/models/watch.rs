use super::{claude_catalogs, codex_watch_paths, kept};
use crate::{
    host::{Host, Shared},
    provider,
};
use futures_util::{
    FutureExt,
    future::{AbortHandle, LocalBoxFuture, abortable},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    rc::Rc,
    time::{Duration, Instant, SystemTime},
};

const CHECKED: &str = "model-clis.json";
const RETRY: Duration = Duration::from_secs(5 * 60);
/// How old Claude Code's catalog may be when a model picker opens.
const CLAUDE_KEPT: Duration = Duration::from_secs(10 * 60);
const BINARY_SCAN_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Revision {
    path: PathBuf,
    target: Option<PathBuf>,
    modified: Option<SystemTime>,
    size: u64,
}

impl Revision {
    pub(crate) fn read(path: PathBuf) -> Self {
        let metadata = fs::metadata(&path).ok();
        Self {
            target: fs::read_link(&path).ok(),
            path,
            modified: metadata.as_ref().and_then(|file| file.modified().ok()),
            size: metadata.map_or(0, |file| file.len()),
        }
    }

    pub(crate) fn current(&self) -> bool {
        Self::read(self.path.clone()) == *self
    }
}

type Probe = futures_util::future::Shared<LocalBoxFuture<'static, Result<(), String>>>;
pub(crate) type Outdated = Rc<Cell<bool>>;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Source {
    program: Revision,
    profile: String,
}

impl Source {
    fn from_executable(family: &str, settings: &Value, executable: PathBuf) -> Self {
        let program = Revision::read(executable);
        let profile = match family {
            "antigravity" => format!(
                "{}:{}",
                provider::antigravity::method(settings),
                provider::antigravity::home(settings)
                    .unwrap_or_default()
                    .display()
            ),
            "grok" => provider::grok::profile(settings),
            "dsh" => provider::dsh::profile(settings),
            "claude" => {
                let dir = kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
                // Another sign-in, another list.
                let token = super::claude_token(settings).map_or("", |_| ":token");
                format!("{}{token}", dir.display())
            }
            _ => String::new(),
        };
        Self { program, profile }
    }

    fn resolve(family: &str, settings: &Value) -> Option<Self> {
        Some(Self::from_executable(
            family,
            settings,
            provider::executable(family, settings)?,
        ))
    }
}

struct Tracked {
    source: Source,
    outdated: Outdated,
    probing: Option<(Probe, AbortHandle)>,
    retry: Option<Instant>,
}

impl Tracked {
    fn new(source: Source) -> Self {
        Self {
            source,
            outdated: Outdated::default(),
            probing: None,
            retry: None,
        }
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        self.outdated.set(true);
        if let Some((_, handle)) = self.probing.take() {
            handle.abort();
        }
    }
}

#[derive(Default)]
pub(crate) struct Watch {
    programs: HashMap<String, Tracked>,
    files: Vec<Revision>,
    checked: HashMap<String, Source>,
    signing_out: HashSet<String>,
    /// Cached implicit `$PATH`/`~/.nvm` binary lookups per CLI family with 60s TTL,
    /// avoiding repeated directory scans on the 10s watch ticker.
    resolved_bins: HashMap<String, (Instant, Option<OsString>, Option<PathBuf>)>,
    /// Cached `config.json` keyed by file revision so `poll()` avoids re-reading
    /// and re-parsing unchanged config every 10s.
    cached_config: Option<(Revision, Value)>,
}

impl Watch {
    pub(crate) fn new(home: &Path) -> Self {
        Self {
            checked: fs::read(home.join(CHECKED))
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default(),
            ..Self::default()
        }
    }

    fn persist(&self, home: &Path) {
        if let Ok(bytes) = serde_json::to_vec(&self.checked) {
            let _ = crate::state::write(home, CHECKED, &bytes);
        }
    }

    pub(crate) fn invalidate(&mut self, home: &Path, name: &str) {
        if self.checked.remove(name).is_some() {
            self.persist(home);
        }
        self.programs.remove(name);
    }

    pub(crate) fn track(&mut self, name: &str, family: &str, settings: &Value) -> Outdated {
        if self.signing_out.contains(name) {
            return Rc::new(Cell::new(true));
        }
        if let Some(program) = self.programs.get(name) {
            return program.outdated.clone();
        }
        let Some(source) = Source::resolve(family, settings) else {
            return Outdated::default();
        };
        let program = Tracked::new(source);
        let outdated = program.outdated.clone();
        self.programs.insert(name.to_owned(), program);
        outdated
    }

    pub(crate) fn begin_logout(&mut self, home: &Path, name: &str) -> Result<(), String> {
        if !self.signing_out.insert(name.to_owned()) {
            return Err("Sign-out already in progress".into());
        }
        self.invalidate(home, name);
        Ok(())
    }

    pub(crate) fn finish_logout(&mut self, name: &str) {
        self.signing_out.remove(name);
    }

    fn resolve_source(
        &mut self,
        family: &str,
        settings: &Value,
        use_bin_cache: bool,
    ) -> Option<Source> {
        let explicit = settings.pointer("/command/0").and_then(Value::as_str);
        if explicit.is_some() && explicit != Some(family) {
            return Source::resolve(family, settings);
        }
        let path_env = std::env::var_os("PATH");
        if use_bin_cache
            && let Some((checked_at, cached_path_env, cached_bin)) = self.resolved_bins.get(family)
            && checked_at.elapsed() < BINARY_SCAN_TTL
            && *cached_path_env == path_env
        {
            match cached_bin {
                Some(bin) if bin.is_file() => {
                    return Some(Source::from_executable(family, settings, bin.clone()));
                }
                None => return None,
                Some(_) => {}
            }
        }
        let found = provider::executable(family, settings);
        self.resolved_bins
            .insert(family.to_owned(), (Instant::now(), path_env, found.clone()));
        found.map(|exe| Source::from_executable(family, settings, exe))
    }

    fn read_config_cached(&mut self, home: &Path) -> Option<Value> {
        let rev = Revision::read(home.join("config.json"));
        if let Some((cached_rev, cached_cfg)) = &self.cached_config
            && *cached_rev == rev
        {
            return Some(cached_cfg.clone());
        }
        let cfg = crate::config::read(home).ok()?;
        self.cached_config = Some((rev, cfg.clone()));
        Some(cfg)
    }

    fn needs_probe(&self, name: &str) -> bool {
        let program = &self.programs[name];
        !self.signing_out.contains(name)
            && self.checked.get(name) != Some(&program.source)
            && program.probing.is_none()
            && program.retry.is_none_or(|retry| Instant::now() >= retry)
    }
}

fn catalog_files(family: &str, settings: &Value) -> Vec<PathBuf> {
    match family {
        "codex" => codex_watch_paths(settings).into(),
        "claude" => {
            let dir = kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
            let mut files = vec![dir.join("settings.json"), dir.join("cache/model-catalog")];
            files.extend(claude_catalogs(&dir));
            files.sort();
            files
        }
        "gemini" => vec![kept(settings, "GEMINI_CLI_HOME", ".gemini").join("settings.json")],
        _ => Vec::new(),
    }
}

async fn discover(family: &str, settings: Value) -> Result<(), String> {
    match family {
        "antigravity" => provider::antigravity::refresh_models(&settings).await,
        "claude" => provider::claude::refresh_models(&settings).await,
        "grok" => {
            let cwd = std::env::var("HOME").unwrap_or_else(|_| "/".to_owned());
            provider::grok::refresh(&settings, &cwd)
                .await
                .map(drop)
                .map_err(|error| error.to_string())
        }
        "dsh" => {
            let cwd = std::env::var("HOME").unwrap_or_else(|_| "/".to_owned());
            provider::dsh::refresh(&settings, &cwd)
                .await
                .map(drop)
                .map_err(|error| error.to_string())
        }
        _ => Err(format!("Cannot discover models for {family}")),
    }
}

pub(crate) async fn refresh(
    shared: &Shared,
    name: &str,
    family: &'static str,
    settings: Value,
) -> Result<(), String> {
    if shared.borrow().models.signing_out.contains(name) {
        return Err("Sign-out in progress".into());
    }
    let source = Source::resolve(family, &settings)
        .ok_or_else(|| format!("{family} is not installed on this host"))?;
    let pending = {
        let mut host = shared.borrow_mut();
        observe(&mut host, name, source);
        probe(shared, &mut host, name, family, settings)
    };
    pending.await
}

fn probe(
    shared: &Shared,
    host: &mut Host,
    name: &str,
    family: &'static str,
    settings: Value,
) -> Probe {
    let program = host.models.programs.get_mut(name).expect("observed CLI");
    if let Some((pending, _)) = &program.probing {
        return pending.clone();
    }
    let source = program.source.clone();
    let shared = Rc::downgrade(shared);
    let name = name.to_owned();
    let (discovery, handle) = abortable(discover(family, settings));
    let pending = async move {
        let result = discovery.await.map_err(|_| "Model discovery canceled")?;
        let shared = shared.upgrade().ok_or("Service stopped")?;
        let mut host = shared.borrow_mut();
        let watch = &mut host.models;
        let program = watch.programs.get_mut(&name).ok_or("CLI removed")?;
        program.probing = None;
        if !source.program.current() {
            return Err("The CLI changed during model discovery".into());
        }
        let changed = if result.is_err() {
            program.retry = Some(Instant::now() + RETRY);
            if family == "claude" {
                // One that keeps no catalog (another endpoint's) never will:
                // it is asked again when a picker opens, not every few minutes.
                watch.checked.insert(name, source.clone()).as_ref() != Some(&source)
            } else {
                watch.checked.remove(&name).is_some()
            }
        } else {
            program.retry = None;
            watch.checked.insert(name, source.clone()).as_ref() != Some(&source)
        };
        if changed {
            host.models.persist(&host.home);
        }
        result
    }
    .boxed_local()
    .shared();
    program.probing = Some((pending.clone(), handle));
    pending
}

pub(crate) fn poll(shared: &Shared) {
    let mut host = shared.borrow_mut();
    let home = host.home.clone();
    if host.events.receiver_count() > 0
        && !host.models.files.is_empty()
        && let Some(config) = host.models.read_config_cached(&home)
    {
        check_inner(shared, &mut host, &config, true);
    }
}

/// A model picker opened: has Claude Code fetch its models again where it
/// last did over [`CLAUDE_KEPT`] ago. The clients are told once it has.
pub(crate) fn freshen(shared: &Shared, host: &mut Host, config: &Value) {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    for name in provider::names(config) {
        let settings = &config["providers"][name];
        let Some(family @ "claude") = provider::family(name, settings) else {
            continue;
        };
        let fetched = Duration::from_millis(super::claude_fetched(settings));
        if now.saturating_sub(fetched) < CLAUDE_KEPT {
            continue;
        }
        let Some(source) = Source::resolve(family, settings) else {
            continue;
        };
        observe(host, name, source);
        let program = &host.models.programs[name];
        if program.probing.is_none() && program.retry.is_none_or(|retry| Instant::now() >= retry) {
            schedule(shared, host, name, family, settings);
        }
    }
}

fn schedule(shared: &Shared, host: &mut Host, name: &str, family: &'static str, settings: &Value) {
    if settings["enabled"] == false
        || settings["models"]
            .as_array()
            .is_some_and(|models| !models.is_empty())
        || !provider::local_signed_in(family, settings)
    {
        return;
    }
    let pending = probe(shared, host, name, family, settings.clone());
    let shared = shared.clone();
    tokio::task::spawn_local(async move {
        let _ = pending.await;
        let host = shared.borrow();
        if let Ok(config) = crate::config::read(&host.home) {
            host.publish("providers_snapshot_update", provider::snapshot(&config));
        }
    });
}

pub(crate) fn signed_in(shared: &Shared, host: &mut Host, name: &str, settings: &Value) {
    host.models.invalidate(&host.home, name);
    host.cli_changed(name);
    if let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) =
        provider::family(name, settings)
        && let Some(source) = Source::resolve(family, settings)
        && !host.models.signing_out.contains(name)
    {
        observe(host, name, source);
        schedule(shared, host, name, family, settings);
    }
}

fn observe(host: &mut Host, name: &str, source: Source) -> bool {
    if host
        .models
        .programs
        .get(name)
        .is_some_and(|old| old.source == source)
    {
        return false;
    }
    if host
        .models
        .programs
        .insert(name.to_owned(), Tracked::new(source))
        .is_some()
    {
        host.cli_changed(name);
    }
    true
}

pub(crate) fn check(shared: &Shared, host: &mut Host, config: &Value) {
    let rev = Revision::read(host.home.join("config.json"));
    host.models.cached_config = Some((rev, config.clone()));
    check_inner(shared, host, config, false);
}

fn check_inner(shared: &Shared, host: &mut Host, config: &Value, use_bin_cache: bool) {
    let mut removed: HashSet<_> = host.models.programs.keys().cloned().collect();
    let mut changed = false;
    let mut files = vec![Revision::read(host.home.join("config.json"))];
    for name in provider::names(config) {
        let settings = &config["providers"][name];
        if settings["enabled"] == false {
            continue;
        }
        let Some(family) = provider::family(name, settings) else {
            continue;
        };
        let paths = catalog_files(family, settings);
        files.extend(paths.into_iter().map(Revision::read));
        let Some(source) = host.models.resolve_source(family, settings, use_bin_cache) else {
            continue;
        };
        removed.remove(name);
        changed |= observe(host, name, source);
        if matches!(family, "antigravity" | "claude" | "grok" | "dsh")
            && host.models.needs_probe(name)
        {
            schedule(shared, host, name, family, settings);
        }
    }
    for name in removed {
        host.models.programs.remove(&name);
        host.cli_changed(&name);
        changed = true;
    }
    if !host.models.files.is_empty() && (host.models.files != files || changed) {
        host.publish("providers_snapshot_update", provider::snapshot(config));
    }
    host.models.files = files;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::State;
    use serde_json::json;
    use std::cell::RefCell;

    #[tokio::test]
    async fn installing_switching_profiles_and_signing_out_invalidate_discovery() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let cli = home.join("agy");
        let mut config = json!({"providers":{
            "grok":{"enabled":false}, "codex":{"enabled":false}, "claude":{"enabled":false},
            "antigravity":{"command":[cli],"env":{"GEMINI_HOME":home.join("first")}}
        }});
        let name = "antigravity";
        fs::write(home.join("config.json"), config.to_string()).unwrap();
        let shared = Rc::new(RefCell::new(
            Host::new(home.to_owned(), State::default()).unwrap(),
        ));
        let _client = shared.borrow().events.subscribe();
        check(&shared, &mut shared.borrow_mut(), &config);
        assert!(!shared.borrow().models.programs.contains_key(name));
        fs::write(&cli, "").unwrap();
        poll(&shared);
        let previous = {
            let mut host = shared.borrow_mut();
            let source = host.models.programs[name].source.clone();
            host.models.checked.insert(name.into(), source);
            host.models.persist(home);
            assert!(Watch::new(home).checked.contains_key(name));
            assert!(!host.models.needs_probe(name));
            host.models.programs[name].outdated.clone()
        };
        config["providers"][name]["env"]["GEMINI_HOME"] = json!(home.join("second"));
        let pending = {
            let mut host = shared.borrow_mut();
            check(&shared, &mut host, &config);
            assert!(previous.get());
            assert!(host.models.needs_probe(name));
            let settings = config["providers"][name].clone();
            let pending = probe(&shared, &mut host, name, name, settings);
            host.models.begin_logout(home, name).unwrap();
            check(&shared, &mut host, &config);
            assert!(!host.models.needs_probe(name));
            pending
        };
        assert_eq!(pending.await.unwrap_err(), "Model discovery canceled");
        assert!(
            refresh(&shared, name, name, config["providers"][name].clone())
                .await
                .is_err()
        );
        assert!(!Watch::new(home).checked.contains_key(name));
        shared.borrow_mut().models.finish_logout(name);
        assert!(shared.borrow().models.needs_probe(name));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_lists_its_models_anew_with_a_new_cli_and_when_a_picker_opens() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let catalogs = home.join("cache/model-catalog");
        fs::create_dir_all(&catalogs).unwrap();
        let fetched = |ago: Duration| {
            let at = (SystemTime::now() - ago)
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap();
            let catalog = json!({"fetchedAt":at.as_millis() as u64,"staleAt":0,"catalog":{}});
            fs::write(catalogs.join("me-cc.json"), catalog.to_string()).unwrap();
        };
        // One that never fetches: it is not asked over and over.
        let cli = home.join("claude-cli");
        let put_in = |script: &str| {
            fs::write(&cli, script).unwrap();
            fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
        };
        put_in("#!/bin/sh\nexit 1\n");
        let name = "claude";
        let config = json!({"providers":{
            "grok":{"enabled":false}, "codex":{"enabled":false}, "antigravity":{"enabled":false},
            "claude":{"command":[cli],"env":{"CLAUDE_CONFIG_DIR":home,"ANTHROPIC_API_KEY":"key"}}
        }});
        fs::write(home.join("config.json"), config.to_string()).unwrap();
        let shared = Rc::new(RefCell::new(
            Host::new(home.to_owned(), State::default()).unwrap(),
        ));
        let probing = || {
            let host = shared.borrow();
            host.models.programs[name]
                .probing
                .as_ref()
                .map(|(probe, _)| probe.clone())
        };
        let look = || check(&shared, &mut shared.borrow_mut(), &config);
        let open = || freshen(&shared, &mut shared.borrow_mut(), &config);
        tokio::task::LocalSet::new()
            .run_until(async {
                fetched(Duration::ZERO);
                look();
                assert!(probing().expect("a CLI not seen before").await.is_err());
                look();
                assert!(probing().is_none(), "asked once");
                put_in("#!/bin/sh\n# newer\nexit 1\n");
                look();
                assert!(probing().expect("the CLI was updated").await.is_err());

                shared
                    .borrow_mut()
                    .models
                    .programs
                    .get_mut(name)
                    .unwrap()
                    .retry = None;
                open();
                assert!(probing().is_none(), "fetched just now");
                fetched(CLAUDE_KEPT + Duration::from_secs(1));
                open();
                assert!(probing().expect("fetched a while ago").await.is_err());
                open();
                assert!(probing().is_none(), "failed just now");
            })
            .await;
    }
}
