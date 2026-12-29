mod artifacts;
mod bootstrap;
mod checkouts;
mod events;
mod flusher;
mod history_sync;
mod projection;
mod recovery;
mod sessions;
mod storage;
mod subagents;
#[cfg(test)]
mod tests;
mod turn_events;
mod turns;

use crate::{
    provider::{self, Command, Event, Outcome},
    state::{State, id},
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Notify, broadcast, mpsc::UnboundedSender};

pub use artifacts::artifact_read;
pub(crate) use artifacts::artifacts_request_async;
pub use checkouts::{unwatch_diff, watch_checkouts, watch_diff};
pub use events::EventFrame;
pub use flusher::{flush_all_on_shutdown, start_background_flusher};
pub(crate) use projection::{enrich, enrich_batch, provider_features};
pub(crate) use turns::{check_input, send_turn};

use artifacts::ArtifactCache;
use checkouts::CheckoutWatch;
use history_sync::{Told, follow, tell_codex};
use projection::{ProjectionCache, enrich_agent, feature_values_of};
use sessions::{SessionPool, normalize_dirs, session};
use storage::{StorageEngine, save_timeline_with};
use subagents::resolve_subagent_parent;
use turns::{family_of, turn};

#[cfg(test)]
use crate::timeline::Timeline;
#[cfg(test)]
use flusher::{StateFlushOutcome, TimelineFlushOutcome, flush_disk_batch};
#[cfg(test)]
use projection::standing;
#[cfg(test)]
use recovery::host_port_of_url;
#[cfg(test)]
use sessions::LiveSession;
#[cfg(test)]
use storage::{MAX_WARM_TIMELINES, cut_timeline_with};
#[cfg(test)]
use turn_events::handle_event;
#[cfg(test)]
use turns::{AUTOMATION_OUTPUT_LIMIT, ActiveTurn};

pub type Shared = Rc<RefCell<Host>>;

pub(crate) struct OrchestrationRuntime {
    pub(crate) inbox_retry: HashMap<String, (u32, Instant)>,
    pub(crate) pending_worker_spawns: HashMap<(String, Option<String>), usize>,
    pub(crate) settling_workers: HashSet<String>,
    pub(crate) worker_notify: Rc<Notify>,
    pub(crate) active_waiters: HashMap<String, usize>,
    pub(crate) review_patches: VecDeque<(String, String, crate::git::ReviewPatch)>,
}

impl OrchestrationRuntime {
    pub(super) fn new() -> Self {
        Self {
            inbox_retry: HashMap::new(),
            pending_worker_spawns: HashMap::new(),
            settling_workers: HashSet::new(),
            worker_notify: Rc::new(Notify::new()),
            active_waiters: HashMap::new(),
            review_patches: VecDeque::new(),
        }
    }
}

pub struct Host {
    pub home: PathBuf,
    pub state: State,
    pub events: broadcast::Sender<Arc<EventFrame>>,
    pub(crate) models: crate::models::watch::Watch,
    pub restart: bool,
    pub terminals: crate::terminal::Terminals,
    pub probing: HashSet<String>,
    pub push: crate::push::Pusher,
    pub(crate) worktree_sweep_running: bool,
    pub(crate) orch: OrchestrationRuntime,
    storage: StorageEngine,
    sessions: SessionPool,
    checkouts: CheckoutWatch,
    artifacts: ArtifactCache,
    projection: ProjectionCache,
}

pub fn envelope(kind: &str, payload: Value) -> Value {
    json!({"type":"session","message":{"type":kind,"payload":payload}})
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}

fn now() -> Value {
    json!(chrono::Utc::now().to_rfc3339())
}

impl Host {
    pub(crate) fn notify_worker_waiters(&self) {
        self.orch.worker_notify.notify_waiters();
    }

    pub(crate) fn archive_workspace_now(&mut self, id: &str) -> Option<(Value, Vec<String>)> {
        let workspace = self.state.workspaces.get_mut(id)?;
        if !workspace["archivedAt"].is_null() {
            return None;
        }
        let at = now();
        workspace["archivedAt"] = at.clone();
        let workspace = workspace.clone();
        let ids = HashSet::from([id.to_owned()]);
        let (changed, children) = archive_workspace_agents(self, &ids, &at);
        if self.persist().is_err() {
            return None;
        }
        tell_codex(self, &changed, &Told::Archived(true));
        self.update_agents(&changed);
        self.publish("workspace_update", json!({"kind":"remove","id":id}));
        Some((workspace, children))
    }

    pub(crate) fn set_sidebar_groups(&mut self, groups: &Value) -> Result<Vec<Value>, String> {
        let groups: Vec<Value> = groups
            .as_array()
            .ok_or("groups must be a list")?
            .iter()
            .filter_map(|group| {
                let id = group["id"].as_str()?.trim();
                let name = group["name"].as_str()?.trim();
                (!id.is_empty() && !name.is_empty()).then(|| json!({"id": id, "name": name}))
            })
            .collect();
        let kept: HashSet<&str> = groups.iter().filter_map(|g| g["id"].as_str()).collect();
        let mut orphaned = Vec::new();
        for (id, agent) in self.state.agents.iter_mut() {
            let group = agent.pointer("/labels/aries.group").and_then(Value::as_str);
            if group.is_some_and(|group| !group.is_empty() && !kept.contains(group)) {
                agent["labels"]["aries.group"] = json!("");
                orphaned.push(id.clone());
            }
        }
        self.state.sidebar_groups = groups.clone();
        self.persist().map_err(|error| error.to_string())?;
        self.publish("sidebar_groups_update", json!({"groups": groups}));
        self.update_agents(&orphaned);
        Ok(groups)
    }
}

pub async fn create(shared: &Shared, request: &Value) -> Result<Value, String> {
    let source = &request["source"];
    if request["type"] != "workspace.create.request" || source["kind"] != "worktree" {
        return dispatch(shared, request);
    }
    let key = request["idempotencyKey"].as_str();
    let (home, project) = {
        let mut host = shared.borrow_mut();
        // Made already: answered as it was. Being made: this is a
        // second asking of the same, and one checkout is enough.
        if key.is_some_and(|key| host.state.creations.contains_key(key)) {
            drop(host);
            return dispatch(shared, request);
        }
        if key.is_some_and(|key| host.checkouts.creating.contains(key)) {
            return Err("This workspace is being created".into());
        }
        family_of(&host.home, request.get("agent").unwrap_or(request))?;
        let project = host.state.project(text(source, "cwd")?)?;
        if let Some(key) = key {
            host.checkouts.creating.insert(key.to_owned());
        }
        (host.home.clone(), project)
    };
    let made = crate::git::worktree(&home, &project, source).await;
    if let Some(key) = key {
        shared.borrow_mut().checkouts.creating.remove(key);
    }
    answer(shared, request, Some(made?))
}

/// How long what a CLI said of its commands is answered with before it is
/// asked again (T3 Code's `PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS`): a skill
/// put in since shows within it, with no restart of the service.
const COMMANDS_KEPT: Duration = Duration::from_secs(5 * 60);

/// Answers what commands the agent's CLI has where the agent runs: as
/// that CLI last said all of them, within [`COMMANDS_KEPT`], or by asking
/// it, which takes a moment and is awaited with nothing of the host held.
pub async fn commands(shared: &Shared, request: &Value) -> Result<Value, String> {
    let agent_id = text(request, "agentId")?;
    let reply = |list: &Value| {
        envelope(
            "list_commands_response",
            json!({"agentId":agent_id,"commands":list,"requestId":request["requestId"]}),
        )
    };
    let (family, settings, place, kept) = {
        let host = shared.borrow();
        if let Some(list) = host
            .sessions
            .live
            .get(agent_id)
            .and_then(|live| live.session_commands.as_ref())
        {
            return Ok(reply(list));
        }
        // A conversation's own, or a new one's: its provider and folder.
        let place = match host.state.agents.get(agent_id) {
            Some(agent) => (
                text(agent, "provider")?.to_owned(),
                text(agent, "cwd")?.to_owned(),
            ),
            None if request["provider"].is_string() && request["cwd"].is_string() => (
                text(request, "provider")?.to_owned(),
                text(request, "cwd")?.to_owned(),
            ),
            None => return Err("Unknown agent".into()),
        };
        let kept = host.sessions.commands.get(&place);
        if let Some((said, known)) = kept
            && said.elapsed() < COMMANDS_KEPT
        {
            return Ok(reply(known));
        }
        let kept = kept.map(|(_, known)| known.clone());
        let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
        let settings = config["providers"][&place.0].clone();
        let family = provider::family(&place.0, &settings).ok_or("Unknown provider")?;
        (family, settings, place, kept)
    };
    // Kept only when it is all of them. A CLI that cannot say them all is
    // asked again next time; till then what it last said them all as
    // stands, else what it could say (Codex's own commands without its
    // skills), else none.
    let account = |settings: &Value| provider::ops::models::antigravity_models_and_plan(settings);
    let before_models = (family == "antigravity").then(|| account(&settings));
    let outdated = shared
        .borrow_mut()
        .models
        .track(&place.0, family, &settings);
    match provider::commands(family, &settings, &place.1, &outdated).await {
        _ if outdated.get() => Ok(reply(&kept.unwrap_or_else(|| json!([])))),
        Ok((list, true)) if list.is_array() => {
            shared
                .borrow_mut()
                .sessions
                .commands
                .insert(place, (Instant::now(), list.clone()));
            if let Some(before) = before_models
                && account(&settings) != before
                && let Ok(config) = crate::config::read(&shared.borrow().home)
            {
                shared
                    .borrow()
                    .publish("providers_snapshot_update", provider::snapshot(&config));
            }
            Ok(reply(&list))
        }
        Ok((list, false)) if list.is_array() => Ok(reply(&kept.unwrap_or(list))),
        _ => Ok(reply(&kept.unwrap_or_else(|| json!([])))),
    }
}

/// A sign-in under way, by provider ([`slow`]'s `provider.login.*`).
struct Login {
    /// How it went, once it has.
    outcome: tokio::sync::watch::Receiver<Option<Result<(), String>>>,
    /// Ends it.
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
    /// Antigravity's: where Google's reply goes back to the CLI (either
    /// `--login` code paste or loopback redirect).
    pending: Option<provider::ops::auth::LoginPending>,
    /// Sends a validated code/URL to `agy acp --login`'s stdin (used once).
    submit: Option<UnboundedSender<String>>,
}

thread_local! {
    static LOGINS: RefCell<HashMap<String, Login>> = RefCell::new(HashMap::new());
}

/// How many of an agent's sessions, the newest, a scan for projects to
/// bring in reads.
const IMPORT_SCAN: usize = 1000;

/// How long a sign-in waits for the person.
const LOGIN_WAIT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Ends the sign-in under way for `provider`, if one is.
fn cancel_login(provider: &str) {
    LOGINS.with_borrow_mut(|logins| {
        if let Some(cancel) = logins
            .get_mut(provider)
            .and_then(|login| login.cancel.take())
        {
            let _ = cancel.send(());
        }
    });
}

/// An install's news with the providers it is for: every one of its family.
fn with_providers(home: &std::path::Path, mut install: Value) -> Value {
    let config = crate::config::read(home).unwrap_or_default();
    let family = install["family"].as_str();
    let providers: Vec<_> = provider::names(&config)
        .into_iter()
        .filter(|name| provider::family(name, &config["providers"][*name]) == family)
        .collect();
    install["providers"] = json!(providers);
    install
}

/// Tells every client how an install goes.
fn tell_install(shared: &Shared, update: Value) {
    let host = shared.borrow();
    host.publish(
        "provider.install.update",
        with_providers(&host.home, update),
    );
}

/// Answers a request that waits on something outside the service (a
/// CLI asked its version, records read from disk), with
/// nothing of the host held while it waits. `None` for any other.
pub async fn slow(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    let provider_of = |name: &str| -> Result<(Value, Option<&'static str>), String> {
        let config =
            crate::config::read(&shared.borrow().home).map_err(|error| error.to_string())?;
        let settings = config["providers"][name].clone();
        let family = provider::family(name, &settings);
        Ok((settings, family))
    };
    Some(match kind {
        // A sign-in to ChatGPT by Codex's own, for a Codex provider: where
        // to go, then (`.wait`) how it went. One at a time per provider;
        // a new one ends the one before.
        "provider.login.start.request" => async {
            let name = text(request, "provider")?;
            let (settings, family) = provider_of(name)?;
            cancel_login(name);
            let device = request["device"].as_bool().unwrap_or(false);
            let family_name =
                family.ok_or_else(|| format!("{name} does not sign in from here"))?;
            let provider::ops::auth::StartedLogin {
                started,
                pending,
                submit,
                done: signing,
            } = provider::ops::auth::start_login(family_name, &settings, device).await?;
            let (done, outcome) = tokio::sync::watch::channel(None);
            let (cancel, canceled) = tokio::sync::oneshot::channel::<()>();
            let pasted = pending.is_some();
            let code_login = pending
                .as_ref()
                .is_some_and(provider::ops::auth::LoginPending::is_code_login);
            LOGINS.with_borrow_mut(|logins| {
                logins.insert(
                    name.to_owned(),
                    Login {
                        outcome,
                        cancel: Some(cancel),
                        pending,
                        submit,
                    },
                )
            });
            let shared_done = shared.clone();
            let signed_in = name.to_owned();
            tokio::task::spawn_local(async move {
                let ended = tokio::select! {
                    ended = signing => ended,
                    _ = canceled => Err("Canceled".to_owned()),
                    _ = tokio::time::sleep(LOGIN_WAIT) => Err("The sign-in took too long".to_owned()),
                };
                if ended.is_ok() {
                    let mut host = shared_done.borrow_mut();
                    if let Ok(config) = crate::config::read(&host.home) {
                        if matches!(family, Some("antigravity" | "grok")) {
                            crate::models::watch::signed_in(
                                &shared_done, &mut host, &signed_in, &config["providers"][&signed_in],
                            );
                        }
                        host.publish("providers_snapshot_update", provider::snapshot(&config));
                    }
                }
                let _ = done.send(Some(ended));
            });
            Ok(reply(json!({"provider":name,"authUrl":started["authUrl"],
                "verificationUrl":started["verificationUrl"],"userCode":started["userCode"],
                "pasteReply":pasted,"codeLogin":code_login})))
        }
        .await,
        "provider.login.wait.request" => async {
            let name = text(request, "provider")?;
            let mut outcome = LOGINS
                .with_borrow(|logins| logins.get(name).map(|login| login.outcome.clone()))
                .ok_or("No sign-in under way")?;
            let ended = outcome
                .wait_for(Option::is_some)
                .await
                .map(|ended| ended.clone().unwrap_or(Err("Ended".into())))
                .unwrap_or(Err("Ended".into()));
            Ok(reply(json!({"provider":name,"success":ended.is_ok(),"error":ended.err()})))
        }
        .await,
        // Either the code/URL pasted for `agy acp --login`, or the loopback
        // redirect URL pasted from another device for `oauth-business`.
        "provider.login.callback.request" => async {
            let name = text(request, "provider")?;
            let pasted = text(request, "url")?;
            let pending = LOGINS
                .with_borrow(|logins| logins.get(name).and_then(|login| login.pending.clone()))
                .ok_or("No sign-in under way")?;
            match provider::ops::auth::submit_login_reply(&pending, pasted).await? {
                provider::ops::auth::LoginReply::Code(answer) => {
                    let submit = LOGINS
                        .with_borrow_mut(|logins| {
                            logins.get_mut(name).and_then(|login| login.submit.take())
                        })
                        .ok_or("The sign-in response was already sent")?;
                    submit
                        .send(answer)
                        .map_err(|_| "Antigravity is no longer waiting for this sign-in".to_owned())?;
                }
                provider::ops::auth::LoginReply::Forwarded => {}
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider.login.cancel.request" => async {
            let name = text(request, "provider")?;
            cancel_login(name);
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider.logout.request" => async {
            let name = text(request, "provider")?;
            let (settings, family) = provider_of(name)?;
            cancel_login(name);
            {
                let mut host = shared.borrow_mut();
                let home = host.home.clone();
                host.models.begin_logout(&home, name)?;
                let owned: HashSet<String> = host
                    .state
                    .agents
                    .iter()
                    .filter(|(_, record)| record["provider"].as_str() == Some(name))
                    .map(|(id, _)| id.clone())
                    .collect();
                host.sessions.live.retain(|agent, _| !owned.contains(agent));
            }
            tokio::task::yield_now().await;
            let result = match family {
                Some(family) => provider::ops::auth::logout(family, &settings).await,
                None => Err(format!("{name} does not sign out from here")),
            };
            shared.borrow_mut().models.finish_logout(name);
            result?;
            if let Ok(config) = crate::config::read(&shared.borrow().home) {
                shared
                    .borrow()
                    .publish("providers_snapshot_update", provider::snapshot(&config));
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        // Installs the CLI a provider runs on this host with its own
        // installer, then says the providers again.
        "provider.install.request" => async {
            let name = text(request, "provider")?;
            let (_, family) = provider_of(name)?;
            let family =
                family.ok_or_else(|| format!("{name} is not a provider this host runs"))?;
            let program = provider::install::install(family, |update| {
                tell_install(shared, update);
            })
            .await?;
            let mut host = shared.borrow_mut();
            if let Ok(config) = crate::config::read(&host.home) {
                crate::models::watch::check(shared, &mut host, &config);
                host.publish("providers_snapshot_update", provider::snapshot(&config));
            }
            Ok(reply(
                json!({"provider":name,"path":program.display().to_string()}),
            ))
        }
        .await,
        // The installs under way on this host, for a client that was not
        // there when one began.
        "provider.installs.request" => async {
            let home = shared.borrow().home.clone();
            let installs: Vec<_> = provider::install::running()
                .into_iter()
                .map(|install| with_providers(&home, install))
                .collect();
            Ok(reply(json!({"installs":installs})))
        }
        .await,
        "provider.install.cancel.request" => async {
            let name = text(request, "provider")?;
            let (_, family) = provider_of(name)?;
            if let Some(family) = family {
                provider::install::cancel(family);
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider_diagnostic_request" => async {
            let name = text(request, "provider")?;
            let (settings, _) = provider_of(name)?;
            Ok(reply(
                json!({"provider":name,"diagnostic":provider::diagnostic(name, &settings).await}),
            ))
        }
        .await,
        // A model picker opened: what is listed stands, and newer models
        // follow as a snapshot.
        "provider.models.freshen.request" => {
            let mut host = shared.borrow_mut();
            crate::config::read(&host.home)
                .map_err(|error| error.to_string())
                .map(|config| {
                    crate::models::watch::freshen(shared, &mut host, &config);
                    reply(json!({}))
                })
        }
        "refresh_providers_snapshot_request" => async {
            let single = request["provider"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(name) = single {
                let (settings, family) = provider_of(name)?;
                if let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) = family {
                    crate::models::watch::refresh(shared, name, family, settings).await?;
                }
            } else {
                let config = crate::config::read(&shared.borrow().home)
                    .map_err(|error| error.to_string())?;
                let mut tasks = Vec::new();
                for name in provider::names(&config) {
                    let settings = &config["providers"][name];
                    let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) = provider::family(name, settings)
                    else {
                        continue;
                    };
                    if settings["enabled"] == false || provider::executable(family, settings).is_none()
                        || (matches!(family, "antigravity" | "claude")
                            && !provider::local_signed_in(family, settings))
                    {
                        continue;
                    }
                    tasks.push(crate::models::watch::refresh(shared, name, family, settings.clone()));
                }
                futures_util::future::join_all(tasks).await;
            }
            let config =
                crate::config::read(&shared.borrow().home).map_err(|error| error.to_string())?;
            let snapshot = provider::snapshot(&config);
            shared
                .borrow()
                .publish("providers_snapshot_update", snapshot.clone());
            Ok(reply(snapshot))
        }
        .await,
        // A workspace whose folder went missing gets it back: a
        // worktree's from its branch, any other as an empty folder.
        "workspace.recovery.restore.request" => {
            async {
                let id = text(request, "workspaceId")?;
                let workspace = shared
                    .borrow()
                    .state
                    .workspaces
                    .get(id)
                    .cloned()
                    .ok_or("Unknown workspace")?;
                let folder = text(&workspace, "workspaceDirectory")?;
                if std::path::Path::new(folder).exists() {
                    return Err("Its folder is there".into());
                }
                if workspace["workspaceKind"] == "worktree" {
                    let branch = workspace["gitRuntime"]["currentBranch"]
                        .as_str()
                        .unwrap_or_default();
                    crate::git::restore(text(&workspace, "projectRootPath")?, folder, branch)
                        .await?;
                } else {
                    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
                }
                {
                    let mut host = shared.borrow_mut();
                    if let Some(ws) = host.state.workspaces.get_mut(id)
                        && let Some(obj) = ws.as_object_mut()
                        && obj.remove("worktreeCleanedAt").is_some()
                    {
                        let _ = host.persist();
                    }
                }
                Ok(reply(json!({"workspaceId":id})))
            }
            .await
        }
        // Sessions the CLIs have that are not conversations here yet.
        // The projects to bring in from Claude Code's, Codex's and
        // Antigravity's own history, with their sessions Aries does not have yet.
        "import.projects.request" => {
            async {
                let known: HashSet<String> = shared
                    .borrow()
                    .state
                    .agents
                    .values()
                    .filter_map(|agent| agent.pointer("/persistence/sessionId")?.as_str().map(str::to_owned))
                    .collect();
                let config = crate::config::read(&shared.borrow().home)
                    .map_err(|error| error.to_string())?;
                let mut names = vec!["claude".to_owned(), "codex".to_owned(), "antigravity".to_owned()];
                if let Some(map) = config["providers"].as_object() {
                    for (name, settings) in map {
                        if provider::family(name, settings) == Some("antigravity")
                            && !names.iter().any(|existing| existing == name)
                        {
                            names.push(name.clone());
                        }
                    }
                }
                let mut sessions = Vec::new();
                for name in names {
                    let (settings, Some(family)) = provider_of(&name)? else {
                        continue;
                    };
                    if settings["enabled"] == false {
                        continue;
                    }
                    let found = if family == "antigravity" {
                        if provider::executable("antigravity", &settings).is_none()
                            || !provider::ops::auth::is_logged_in(family, &settings)
                        {
                            Vec::new()
                        } else {
                            provider::ops::sessions::list_sessions(
                                family,
                                &name,
                                &settings,
                                IMPORT_SCAN,
                                "",
                            )
                            .await
                        }
                    } else {
                        tokio::task::spawn_blocking(move || {
                            crate::history::recent(&name, family, &settings, IMPORT_SCAN, "")
                        })
                        .await
                        .map_err(|error| error.to_string())?
                    };
                    sessions.extend(found.into_iter().filter(|session| {
                        session["providerHandleId"].as_str().is_some_and(|id| !known.contains(id))
                    }));
                }
                let projects = tokio::task::spawn_blocking(move || crate::history::projects(sessions))
                    .await
                    .map_err(|error| error.to_string())?;
                Ok(reply(json!({"projects":projects})))
            }
            .await
        }
        "fetch_recent_provider_sessions_request" => {
            async {
                let limit = request["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize;
                let query = request["query"].as_str().unwrap_or_default().to_owned();
                let wanted: Vec<String> = match request["providers"].as_array() {
                    Some(named) => named
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                    None => {
                        let config = crate::config::read(&shared.borrow().home)
                            .map_err(|error| error.to_string())?;
                        let mut list = vec![
                            "claude".to_owned(),
                            "codex".to_owned(),
                            "antigravity".to_owned(),
                        ];
                        if let Some(map) = config["providers"].as_object() {
                            for (name, settings) in map {
                                if provider::family(name, settings) == Some("antigravity")
                                    && !list.iter().any(|existing| existing == name)
                                {
                                    list.push(name.clone());
                                }
                            }
                        }
                        list
                    }
                };
                let known: HashSet<String> = shared
                    .borrow()
                    .state
                    .agents
                    .values()
                    .filter_map(|agent| {
                        agent
                            .pointer("/persistence/sessionId")?
                            .as_str()
                            .map(str::to_owned)
                    })
                    .collect();
                let mut entries = Vec::new();
                for name in wanted {
                    let (settings, Some(family)) = provider_of(&name)? else {
                        continue;
                    };
                    if settings["enabled"] == false {
                        continue;
                    }
                    let query = query.clone();
                    let found = if family == "antigravity" {
                        if provider::executable("antigravity", &settings).is_none()
                            || !provider::ops::auth::is_logged_in(family, &settings)
                        {
                            Vec::new()
                        } else {
                            provider::ops::sessions::list_sessions(
                                family, &name, &settings, limit, &query,
                            )
                            .await
                        }
                    } else {
                        tokio::task::spawn_blocking(move || {
                            crate::history::recent(&name, family, &settings, limit, &query)
                        })
                        .await
                        .map_err(|error| error.to_string())?
                    };
                    entries.extend(found.into_iter().filter(|session| {
                        session["providerHandleId"]
                            .as_str()
                            .is_some_and(|id| !known.contains(id))
                    }));
                }
                entries.sort_by(|left, right| {
                    right["lastActivityAt"]
                        .as_str()
                        .cmp(&left["lastActivityAt"].as_str())
                });
                entries.truncate(limit);
                Ok(reply(json!({"entries":entries})))
            }
            .await
        }
        // The conversation may have gone on outside Aries: its CLI's record
        // was written to with no turn running here.
        "refresh_agent_request" => {
            async {
                // Brought back from the archive all the same.
                if let Err(error) = follow(shared, text(request, "agentId")?).await {
                    eprintln!("Reading what was said outside Aries: {error}");
                }
                dispatch(shared, request)
            }
            .await
        }
        // A conversation the CLI already has, taken as one of this
        // service's: by its id, with what was said read from its record
        // (or loaded via ACP `session/load` for Antigravity).
        "import_agent_request" => {
            async {
                let provider = text(request, "providerId")?.to_owned();
                let handle = text(request, "providerHandleId")?.to_owned();
                let cwd = text(request, "cwd")?.to_owned();
                let (settings, family) = provider_of(&provider)?;
                let family = family
                    .filter(|_| settings["enabled"] != false)
                    .ok_or("Unknown provider")?;
                if let Some(known) = shared.borrow().state.agents.values().find(|agent| {
                    agent["provider"] == provider
                        && agent
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            == Some(handle.as_str())
                }) {
                    return Ok(envelope(
                        "status",
                        json!({"requestId":request["requestId"],"status":"agent_resumed","agent":known}),
                    ));
                }
                let said = if family == "antigravity" {
                    provider::ops::sessions::load_session(family, &settings, &cwd, &handle).await?
                } else {
                    let (settings, handle) = (settings.clone(), handle.clone());
                    tokio::task::spawn_blocking(move || {
                        crate::history::read(family, &settings, &handle)
                    })
                    .await
                    .map_err(|error| error.to_string())?
                };
                if said.is_empty() {
                    return Err("That session has no record on this host".into());
                }
                // The model and effort it ran on last, where its agent still offers them; else
                // those asked for (the client's default for new conversations).
                let (model, thinking) = {
                    let (settings, handle) = (settings.clone(), handle.clone());
                    let asked = (
                        request["modelId"].as_str().filter(|id| !id.is_empty()).map(str::to_owned),
                        request["thinkingOptionId"].as_str().filter(|id| !id.is_empty()).map(str::to_owned),
                    );
                    tokio::task::spawn_blocking(move || {
                        let (model, effort) = crate::history::last_choice(family, &settings, &handle);
                        crate::models::kept_choice(model, effort, &crate::models::list(family, &settings), asked)
                    })
                    .await
                    .map_err(|error| error.to_string())?
                };
                let title: String = said
                    .iter()
                    .find(|item| item["type"] == "user_message")
                    .and_then(|item| item["text"].as_str())
                    .or_else(|| request["title"].as_str())
                    .unwrap_or_default()
                    .chars()
                    .take(72)
                    .collect();
                let mut host = shared.borrow_mut();
                if let Some(known) = host.state.agents.values().find(|agent| {
                    agent["provider"] == provider
                        && agent
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            == Some(handle.as_str())
                }) {
                    return Ok(envelope(
                        "status",
                        json!({"requestId":request["requestId"],"status":"agent_resumed","agent":known}),
                    ));
                }
                let project = host.state.project(&cwd)?;
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                let workspace = host.state.workspace(&project);
                let agent_id = id();
                let created = now();
                let agent = json!({"id":agent_id,"provider":provider,"cwd":workspace["workspaceDirectory"],
                    "workspaceId":workspace["id"],"status":"idle","labels":{},"persistence":{"sessionId":handle},
                    "model":model,"thinkingOptionId":thinking,
                    "currentModeId":provider::mode(family, request["modeId"].as_str()),"availableModes":provider::modes(family),
                    "pendingPermissions":[],"title":title,"createdAt":created,"updatedAt":created});
                host.state.agents.insert(agent_id.clone(), agent);
                if family == "antigravity" {
                    let path = host.home.join("timelines").join(format!("{agent_id}.jsonl"));
                    if let Ok(mut timeline) = host.load_timeline_locked(path) {
                        for item in &said {
                            timeline.push(item);
                        }
                        let _ = save_timeline_with(
                            &host.storage.io_lock,
                            &host.storage.timeline_io_gen,
                            &mut timeline,
                        );
                        host.insert_timeline(agent_id.clone(), timeline);
                    }
                }
                host.persist().map_err(|error| error.to_string())?;
                host.publish(
                    "workspace_update",
                    json!({"kind":"upsert","workspace":workspace}),
                );
                host.update_agent(&agent_id);
                Ok(envelope(
                    "status",
                    json!({"requestId":request["requestId"],"status":"agent_created","agent":host.state.agents[&agent_id]}),
                ))
            }
            .await
        }
        // Conversations deleted for good, out of the archive: all of them
        // or, when one is not in it (restored meanwhile), none. Also garbage-collects
        // associated git worktrees, `aries/worker-*` branches, isolated run directories,
        // and collaboration boards owned by permanently deleted root agents.
        "delete_agents_request" => async {
            let (gone, git_cleanups, dirs_to_remove, run_dirs_to_remove, home) = {
                let mut host = shared.borrow_mut();
                let mut gone: Vec<String> = Vec::new();
                for id in request["agentIds"].as_array().ok_or("Missing agentIds")? {
                    let id = id.as_str().ok_or("Invalid agentIds")?;
                    let Some(agent) = host.state.agents.get(id) else {
                        continue;
                    };
                    if agent["archivedAt"].is_null() {
                        return Err("Only an archived conversation can be deleted".into());
                    }
                    for id in std::iter::once(id.to_owned())
                        .chain(crate::orchestration::workers_under(&host.state, id))
                    {
                        if !gone.contains(&id) {
                            gone.push(id);
                        }
                    }
                }

                let mut git_cleanups: Vec<(String, Option<String>, Option<String>)> = Vec::new();
                let mut run_dirs: Vec<String> = Vec::new();
                let mut board_roots: Vec<String> = Vec::new();
                for id in &gone {
                    if let Some(agent) = host.state.agents.get(id) {
                        let wt_dir = agent
                            .pointer("/lineage/worktreeDir")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        let wt_branch = agent
                            .pointer("/lineage/worktreeBranch")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        if wt_dir.is_some() || wt_branch.is_some() {
                            let repo_root = agent
                                .pointer("/lineage/repoRoot")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .or_else(|| {
                                    agent
                                        .pointer("/lineage/workspaceDir")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.is_empty())
                                })
                                .or(wt_dir.as_deref())
                                .unwrap_or_default()
                                .to_owned();
                            if !repo_root.is_empty() {
                                git_cleanups.push((repo_root, wt_dir, wt_branch));
                            }
                        }
                        if let Some(run_dir) = agent
                            .pointer("/lineage/runDir")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            run_dirs.push(run_dir.to_owned());
                        }
                        if let Some(root_id) = agent
                            .pointer("/lineage/rootAgentId")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            && (!host.state.agents.contains_key(root_id)
                                || gone.iter().any(|g| g == root_id))
                            && (host.state.boards.contains_key(root_id)
                                || crate::orchestration::board_dir(&host.home, root_id).exists())
                            && !board_roots.iter().any(|b| b == root_id)
                        {
                            board_roots.push(root_id.to_owned());
                        }
                    }
                    if (host.state.boards.contains_key(id)
                        || crate::orchestration::board_dir(&host.home, id).exists())
                        && !board_roots.iter().any(|b| b == id)
                    {
                        board_roots.push(id.clone());
                    }
                }

                struct SurvivorRefs {
                    paths: Vec<std::path::PathBuf>,
                    root_ids: Vec<String>,
                }
                let survivor_refs = {
                    let mut paths = Vec::new();
                    let mut root_ids = Vec::new();
                    for (aid, agent) in &host.state.agents {
                        if gone.contains(aid) {
                            continue;
                        }
                        for p in [
                            agent["cwd"].as_str(),
                            agent.pointer("/lineage/runDir").and_then(Value::as_str),
                        ]
                        .into_iter()
                        .flatten()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        {
                            let pb = std::path::PathBuf::from(p);
                            paths.push(std::fs::canonicalize(&pb).unwrap_or(pb));
                        }
                        for rid in [
                            agent.pointer("/lineage/rootAgentId").and_then(Value::as_str),
                            agent["parentAgentId"].as_str(),
                            agent.pointer("/lineage/parentAgentId").and_then(Value::as_str),
                        ]
                        .into_iter()
                        .flatten()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        {
                            root_ids.push(rid.to_owned());
                        }
                    }
                    SurvivorRefs { paths, root_ids }
                };

                let mut removed_boards: Vec<String> = Vec::new();
                let mut dirs_to_remove: Vec<PathBuf> = Vec::new();
                let mut run_dirs_to_remove: Vec<String> = Vec::new();
                let home = host.home.clone();
                for run_dir in run_dirs {
                    let pb = std::path::PathBuf::from(&run_dir);
                    let canon = std::fs::canonicalize(&pb).unwrap_or(pb);
                    let used_by_survivor = survivor_refs
                        .paths
                        .iter()
                        .any(|sp| sp == &canon || sp.starts_with(&canon));
                    if !used_by_survivor {
                        run_dirs_to_remove.push(run_dir);
                    }
                }
                for board_id in board_roots {
                    let bdir = crate::orchestration::board_dir(&home, &board_id);
                    let canon_bdir = std::fs::canonicalize(&bdir).unwrap_or_else(|_| bdir.clone());
                    let has_surviving_path = survivor_refs
                        .paths
                        .iter()
                        .any(|sp| sp.starts_with(&canon_bdir) || sp.starts_with(&bdir));
                    let has_surviving_ref = survivor_refs.root_ids.iter().any(|r| r == &board_id);
                    if !has_surviving_path && !has_surviving_ref {
                        let (existed, dir) = crate::orchestration::take_board_for_root(
                            &home,
                            &mut host.state,
                            &board_id,
                        );
                        if existed {
                            removed_boards.push(board_id);
                        }
                        if let Some(dir) = dir {
                            dirs_to_remove.push(dir);
                        }
                    } else if has_surviving_path && !has_surviving_ref {
                        let (existed, dir) = crate::orchestration::take_board_shared_only(
                            &home,
                            &mut host.state,
                            &board_id,
                        );
                        if existed {
                            removed_boards.push(board_id);
                        }
                        if let Some(dir) = dir {
                            dirs_to_remove.push(dir);
                        }
                    }
                }

                tell_codex(&host, &gone, &Told::Archived(false));
                host.forget(&gone).map_err(|error| error.to_string())?;
                for agent in &gone {
                    host.publish("agent_update", json!({"kind":"remove","agentId":agent}));
                }
                for board_id in removed_boards {
                    host.publish("board_update", json!({"kind":"remove","boardId":board_id}));
                }
                (gone, git_cleanups, dirs_to_remove, run_dirs_to_remove, home)
            };

            for run_dir in run_dirs_to_remove {
                crate::orchestration::remove_isolated_run_dir_async(&home, &run_dir).await;
            }
            crate::orchestration::remove_dirs_blocking(dirs_to_remove).await;
            for (root, wt_dir, wt_branch) in git_cleanups {
                if let Some(dir) = wt_dir {
                    let _ = crate::git::remove_worker_worktree(&root, &dir, true).await;
                }
                if let Some(branch) = wt_branch {
                    let _ = crate::git::delete_worker_branch(&root, &branch).await;
                }
            }
            Ok(reply(json!({"agentIds": gone})))
        }
        .await,
        "worktrees.storage.request" => crate::worktree_gc::storage_report(shared).await.map(reply),
        "worktrees.cleanup.request" => crate::worktree_gc::cleanup_all_eligible(shared).await.map(reply),
        _ => return None,
    })
}

pub fn dispatch(shared: &Shared, request: &Value) -> Result<Value, String> {
    if let Some(res) = crate::orchestration::handle_sync(shared, request) {
        return res;
    }
    answer(shared, request, None)
}

/// Ensures a workspace and its owning project are active (unarchived),
/// returning any records whose `archivedAt` was cleared so callers can publish
/// updates in parent-before-child order without duplicate broadcasts.
fn activate_workspace_ancestors(
    host: &mut Host,
    workspace_id: &str,
) -> (Option<Value>, Option<Value>) {
    let Some(workspace) = host.state.workspaces.get_mut(workspace_id) else {
        return (None, None);
    };
    let restored_workspace = if !workspace["archivedAt"].is_null() {
        workspace["archivedAt"] = Value::Null;
        Some(workspace.clone())
    } else {
        None
    };
    let project_id = workspace["projectId"].as_str().map(str::to_owned);
    let restored_project = project_id
        .as_deref()
        .and_then(|id| host.state.projects.get_mut(id))
        .filter(|project| !project["archivedAt"].is_null())
        .map(|project| {
            project["archivedAt"] = Value::Null;
            project.clone()
        });
    (restored_project, restored_workspace)
}

/// Archives every active agent belonging to any workspace in `workspace_ids`,
/// drops their running sessions, and cascades archival to unpromoted child
/// workers. Returns `(archived_workspace_agents, archived_child_workers)`.
fn archive_workspace_agents(
    host: &mut Host,
    workspace_ids: &HashSet<String>,
    at: &Value,
) -> (Vec<String>, Vec<String>) {
    let mut changed = Vec::new();
    for (agent_id, agent) in host.state.agents.iter_mut().filter(|(_, agent)| {
        agent["workspaceId"]
            .as_str()
            .is_some_and(|id| workspace_ids.contains(id))
            && agent["archivedAt"].is_null()
    }) {
        host.orch.settling_workers.remove(agent_id);
        host.sessions.compacted_agents.remove(agent_id);
        agent["archivedAt"] = at.clone();
        agent["status"] = json!("idle");
        agent["pendingPermissions"] = json!([]);
        crate::orchestration::execution::mark_archived(agent);
        changed.push(agent_id.clone());
    }
    let mut archived_children = Vec::new();
    for agent_id in &changed {
        host.drop_session(agent_id);
        archived_children.extend(crate::orchestration::on_parent_archive(host, agent_id));
    }
    host.notify_worker_waiters();
    (changed, archived_children)
}

/// `made`: the worktree checked out for the workspace this request
/// creates, when it asks for one (`create`).
fn answer(shared: &Shared, request: &Value, mut made: Option<Value>) -> Result<Value, String> {
    let mut host = shared.borrow_mut();
    let kind = text(request, "type")?;
    let mut response = kind.replace("request", "response");
    let mut force_canceled: Vec<String> = Vec::new();
    let mut flush_parents: Vec<String> = Vec::new();
    let mut archived_workspaces_cleanup: Vec<String> = Vec::new();
    let mut archived_workers_cleanup: Vec<String> = Vec::new();
    let mut trigger_worktree_sweep = false;
    let mut trigger_habit_analyze = false;
    let mut payload = match kind {
        "session.events.set_subscription.request" | "agent.timeline.set_subscription.request" => {
            json!({})
        }
        "project.list.request" => {
            json!({"projects": host.state.projects.values().filter(|project|project["archivedAt"].is_null()).collect::<Vec<_>>()})
        }
        "fetch_workspaces_request" => {
            json!({"entries":host.state.workspaces.values().filter(|workspace|workspace["archivedAt"].is_null()).collect::<Vec<_>>()})
        }
        "fetch_agents_request" => {
            let entries = enrich_batch(
                &host.home,
                &host.state,
                host.state
                    .agents
                    .values()
                    .filter(|agent| agent["archivedAt"].is_null()),
            );
            json!({"entries":entries})
        }
        "fetch_agent_request" => {
            let agent = host
                .state
                .agents
                .get(text(request, "agentId")?)
                .ok_or("Unknown agent")?;
            json!({"agent":enrich_agent(&host.home, &host.state, agent)})
        }
        "get_providers_snapshot_request" => {
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            crate::models::watch::check(shared, &mut host, &config);
            provider::snapshot(&config)
        }
        "experiments.get.request" | "experiments.set.request" => {
            let config = if kind == "experiments.set.request" {
                let patch = crate::experiments::patch(request)?;
                let config =
                    crate::config::update(&host.home, &patch).map_err(|error| error.to_string())?;
                host.experiments_changed(&config)?;
                if crate::habits::Settings::from_config(&config).enabled
                    && crate::habits::load(&host.home).last_analyzed_at.is_none()
                {
                    trigger_habit_analyze = true;
                }
                config
            } else {
                crate::config::read(&host.home).map_err(|error| error.to_string())?
            };
            json!({"experiments":config["experiments"]})
        }
        "get_daemon_config_request" => {
            json!({"config":crate::config::read(&host.home).map_err(|error|error.to_string())?})
        }
        "set_daemon_config_request" => {
            let config = crate::config::update(&host.home, &request["config"])
                .map_err(|error| error.to_string())?;
            // Turned off: nor does what already waits for a limit go on.
            if !crate::limits::enabled(&config) {
                let waiting: Vec<String> = host
                    .state
                    .agents
                    .iter_mut()
                    .filter_map(|(id, agent)| crate::limits::forget(agent).then(|| id.clone()))
                    .collect();
                if !waiting.is_empty() {
                    host.persist().map_err(|error| error.to_string())?;
                }
                host.update_agents(&waiting);
            }
            if request["config"].get("experiments").is_some() {
                host.experiments_changed(&config)?;
                if crate::habits::Settings::from_config(&config).enabled
                    && crate::habits::load(&host.home).last_analyzed_at.is_none()
                {
                    trigger_habit_analyze = true;
                }
            }
            host.restart_idle_sessions();
            if request["config"].get("providers").is_some()
                || request["config"].get("removeProviders").is_some()
            {
                crate::models::watch::check(shared, &mut host, &config);
            }
            host.publish("providers_snapshot_update", provider::snapshot(&config));
            if request["config"].get("todo").is_some() {
                host.publish("todo_update", json!({}));
            }
            if request["config"].get("archivedWorktreeCleanup").is_some()
                || request["config"]
                    .pointer("/orchestration/autoCleanupSettledWorktrees")
                    .is_some()
            {
                trigger_worktree_sweep = true;
            }
            json!({"config":config})
        }
        // `scope` "all": what every conversation made, on every project,
        // with no conversation named (the Artifacts page the sidebar opens).
        "agent.artifacts.request" if request["scope"] == "all" => {
            json!({"scope":"all","artifacts":host.artifacts_all()})
        }
        // What a conversation made (`scope` "agent"), or every conversation
        // of its project ("project"): the files their records say they
        // wrote or named, that are on this computer now, newest first.
        "agent.artifacts.request" => {
            let agent = text(request, "agentId")?;
            let artifacts = host.artifacts(agent, request["scope"] == "project")?;
            json!({"agentId":agent,"scope":request["scope"],"artifacts":artifacts})
        }
        "fetch_agent_timeline_request" => {
            let agent = text(request, "agentId")?;
            let epoch = host.epoch(agent);
            let mut page = host.timeline(agent)?.page(&epoch, request);
            page["agent"] = enrich_agent(&host.home, &host.state, &host.state.agents[agent]);
            page
        }
        // A call whole, for one a brief page of the timeline cut.
        "agent.tool_call.get.request" => {
            let (agent, call) = (text(request, "agentId")?, text(request, "callId")?);
            let item = host
                .timeline(agent)?
                .call(call)
                .map(crate::orchestration::brief::enrich_item)
                .ok_or("That call is not in this conversation")?;
            json!({"agentId":agent,"item":item})
        }
        // A message's pictures: kept here when it was sent, else in
        // Claude Code's record of it.
        "agent.pictures.request" => {
            let (agent, message) = (text(request, "agentId")?, text(request, "messageId")?);
            let mut pictures = crate::pictures::kept(&host.home, agent, message);
            if pictures.is_empty() {
                pictures = host.claude_pictures(agent, message);
            }
            json!({"agentId":agent,"messageId":message,"pictures":pictures})
        }
        "daemon.get_pairing_offer.request" => json!({"relayEnabled":false,"url":null}),
        // Back to before a message: asked of the agent's session, which
        // answers when it is done (`Event::Rewound`).
        "agent.rewind.request" => {
            let (agent_id, message) = (text(request, "agentId")?, text(request, "messageId")?);
            let mode = request["mode"].as_str().unwrap_or("conversation");
            let (files, conversation) = (mode != "conversation", mode != "files");
            if host
                .state
                .agents
                .get(agent_id)
                .is_some_and(|agent| agent["status"] == "running")
            {
                return Err("The agent is working: stop it first".into());
            }
            let turns = host.timeline(agent_id)?.turns_from(message);
            if turns == 0 {
                return Err("That message is not in this conversation".into());
            }
            if host
                .state
                .agents
                .get_mut(agent_id)
                .is_some_and(crate::limits::forget)
            {
                host.update_agent(agent_id);
            }
            let commands = session(shared, &mut host, agent_id)?;
            host.sessions.rewinds.insert(
                agent_id.to_owned(),
                (
                    request["requestId"].clone(),
                    message.to_owned(),
                    conversation,
                ),
            );
            let asked = commands.send(Command::Rewind {
                message: message.to_owned(),
                turns,
                files,
                conversation,
            });
            if asked.is_err() {
                host.sessions.rewinds.remove(agent_id);
                return Err("The agent's session ended".into());
            }
            return Ok(envelope(
                "agent.rewind.accepted",
                json!({"agentId":agent_id}),
            ));
        }
        // What was said, as a file a new conversation is given to read.
        "agent.fork_context.request" => {
            let agent_id = text(request, "agentId")?;
            let title = host.state.agents.get(agent_id).ok_or("Unknown agent")?["title"]
                .as_str()
                .unwrap_or("conversation")
                .to_owned();
            let mut words = format!("# {title}\n\nAn earlier conversation, for context.\n");
            let mut count = 0;
            for item in host.timeline(agent_id)?.items() {
                let said = item["text"].as_str().unwrap_or_default().trim();
                match item["type"].as_str() {
                    Some("user_message") if !said.is_empty() => {
                        words.push_str(&format!("\n## User\n\n{said}\n"))
                    }
                    Some("assistant_message") if !said.is_empty() => {
                        words.push_str(&format!("\n## Assistant\n\n{said}\n"))
                    }
                    Some("tool_call") => {
                        let what = ["command", "filePath", "query", "url", "description"]
                            .iter()
                            .find_map(|key| item["detail"][*key].as_str())
                            .unwrap_or_default();
                        words.push_str(&format!(
                            "\n- {} {what}\n",
                            item["name"].as_str().unwrap_or("tool")
                        ));
                    }
                    _ => continue,
                }
                count += 1;
            }
            if let Some(subagents) =
                crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
            {
                words.push('\n');
                words.push_str(&subagents);
                words.push('\n');
            }
            let uploads = host.home.join("uploads");
            std::fs::create_dir_all(&uploads).map_err(|error| error.to_string())?;
            let name = format!("{}.md", id());
            crate::state::write(&uploads, &name, words.as_bytes())
                .map_err(|error| error.to_string())?;
            let path =
                std::fs::canonicalize(uploads.join(&name)).map_err(|error| error.to_string())?;
            json!({"agentId":agent_id,"itemCount":count,"error":null,
                "attachment":{"type":"file","path":path,"fileName":format!("{}.md", title.chars().take(40).collect::<String>().replace('/', "-")),
                    "mimeType":"text/markdown","size":words.len()}})
        }
        "agent.background_work.list.request" => {
            let agent_id = text(request, "agentId")?;
            json!({"agentId":agent_id,"items":host.sessions.background.get(agent_id).cloned().unwrap_or_else(|| json!([]))})
        }
        "agent.background_work.stop.request" => {
            let agent_id = text(request, "agentId")?;
            let task = request["stopToken"]
                .as_str()
                .or(request["itemId"].as_str())
                .ok_or("Missing itemId")?;
            let told = host.sessions.live.get(agent_id).is_some_and(|session| {
                session
                    .commands
                    .send(Command::StopTask(task.to_owned()))
                    .is_ok()
            });
            if !told {
                return Err("Nothing of this agent's is running".into());
            }
            json!({"agentId":agent_id})
        }
        "provider.mcp.list.request" => {
            let name = text(request, "provider")?;
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][name];
            let family = provider::family(name, settings).ok_or("Unknown provider")?;
            let cwd = request["cwd"].as_str();
            let servers = match family {
                "antigravity" => provider::ops::sessions::list_mcp_servers(family, settings, cwd),
                _ => return Err(format!("{name} MCP servers are not managed here")),
            };
            json!({"provider":name,"servers":servers})
        }
        "provider.mcp.mutate.request" => {
            let name = text(request, "provider")?;
            let action = text(request, "action")?;
            let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][name];
            let family = provider::family(name, settings).ok_or("Unknown provider")?;
            let cwd = request["cwd"].as_str();
            let servers =
                provider::ops::sessions::mutate_mcp_server(family, settings, action, request, cwd)?;
            // Drop idle sessions for this provider so the next turn picks up the updated MCP config.
            let agents = &host.state.agents;
            let keep: HashSet<String> = host
                .sessions
                .live
                .keys()
                .filter(|agent| {
                    agents.get(*agent).is_some_and(|record| {
                        record["provider"] != name || record["status"] == "running"
                    })
                })
                .cloned()
                .collect();
            host.sessions.live.retain(|agent, _| keep.contains(agent));
            json!({"provider":name,"servers":servers})
        }
        // The service ships with the app: its newer version is the
        // app's, and starting again is how it is taken up.
        "restart_server_request" | "daemon.update.request" => {
            host.restart = true;
            json!({"status":"restarting"})
        }
        "agent.provider_subagents.list.request" => {
            let parent = resolve_subagent_parent(&host.state, request)?;
            host.sync_antigravity_subagents_from_disk(&parent);
            json!({"parentAgentId": parent,
                "subagents": host.state.subagents.get(&parent).cloned().unwrap_or_default()})
        }
        "agent.provider_subagents.delete.request" => {
            let parent = resolve_subagent_parent(&host.state, request)?;
            let all = request["all"].as_bool().unwrap_or(false);
            let force = request["force"].as_bool().unwrap_or(false);
            let mut ids: Vec<String> = Vec::new();
            if let Some(id) = request["subagentId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                ids.push(id.to_owned());
            }
            if let Some(arr) = request["subagentIds"].as_array() {
                for id in arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if !ids.iter().any(|existing| existing == id) {
                        ids.push(id.to_owned());
                    }
                }
            }
            host.delete_provider_subagents(&parent, &ids, all, force)?
        }
        "agent.provider_subagents.timeline.get.request" => {
            let (parent, started) = (
                text(request, "parentAgentId")?,
                text(request, "subagentId")?,
            );
            // Provider's own on-disk record of the subagent (Claude Code or
            // Antigravity): complete, and the only source for background agents.
            if let Some(items) = host.provider_subagent(parent, started) {
                let limit = request["limit"].as_u64().unwrap_or(300).clamp(1, 1000) as usize;
                let from = items.len().saturating_sub(limit);
                let rows: Vec<Value> = items[from..]
                    .iter()
                    .map(|item| json!({"item":item}))
                    .collect();
                json!({"parentAgentId":parent,"subagentId":started,"rows":rows,"hasOlder":from > 0})
            } else {
                let page = host.subtimeline(parent, started)?.page(started, request);
                json!({"parentAgentId":parent,"subagentId":started,"rows":page["entries"],"hasOlder":page["hasOlder"]})
            }
        }
        "list_provider_features_request" => {
            let draft = &request["draftConfig"];
            let provider = draft["provider"]
                .as_str()
                .or_else(|| request["provider"].as_str())
                .unwrap_or_default();
            let cwd = draft["cwd"].as_str().or_else(|| request["cwd"].as_str());
            let values = if draft["featureValues"].is_object() {
                &draft["featureValues"]
            } else {
                &request["featureValues"]
            };
            let features = if provider.is_empty() {
                Vec::new()
            } else {
                provider_features(&host.home, provider, cwd, values)
            };
            json!({"provider":provider,"features":features})
        }
        // The plan's limit is near: the app watches the plans, the push
        // goes from here.
        "aries.push.usage.request" => {
            host.push.usage(
                text(request, "label")?,
                request["percent"].as_u64().unwrap_or(0) as u32,
                request["ends"].as_str(),
            );
            json!({})
        }
        "fetch_agent_history_request" => {
            let query = request["search"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase();
            let mut entries: Vec<_> = host
                .state
                .agents
                .values()
                .filter(|agent| {
                    agent["title"]
                        .as_str()
                        .unwrap_or_default()
                        .to_lowercase()
                        .contains(&query)
                })
                .collect();
            entries.sort_by(|left, right| {
                right["updatedAt"].as_str().cmp(&left["updatedAt"].as_str())
            });
            // Where each one ran, archived workspaces too: their project and branch.
            let workspaces: Vec<_> = entries
                .iter()
                .filter_map(|agent| agent["workspaceId"].as_str())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .filter_map(|id| host.state.workspaces.get(id))
                .cloned()
                .collect();
            let enriched = enrich_batch(&host.home, &host.state, entries);
            json!({"entries":enriched,"workspaces":workspaces})
        }
        "update_agent_request"
        | "set_agent_model_request"
        | "set_agent_mode_request"
        | "set_agent_thinking_request"
        | "set_agent_feature_request"
        | "set_agent_additional_directories_request"
        | "archive_agent_request"
        | "clear_agent_attention"
        | "refresh_agent_request" => {
            let agent_id = text(request, "agentId")?;
            let host = &mut *host;
            let home = host.home.clone();
            let agent = host.state.agents.get_mut(agent_id).ok_or("Unknown agent")?;
            // Told to the agent's session if it has one; one started
            // later starts with what its record says.
            let tell = |command: Command| {
                if host.sessions.behind.contains(agent_id)
                    && matches!(command, Command::Model(_) | Command::Thinking(_))
                {
                    return;
                }
                if let Some(session) = host.sessions.live.get(agent_id) {
                    let _ = session.commands.send(command);
                }
            };
            let chosen = |key: &str| {
                request[key]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            };
            let mut restored = false;
            let mut archived = false;
            let mut archived_parent: Option<String> = None;
            let mut renamed = None;
            let mut restart_if_idle = false;
            let mut dismiss_paused: Option<bool> = None;
            match kind {
                "archive_agent_request" => {
                    archived_parent = agent
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned);
                    host.orch.settling_workers.remove(agent_id);
                    host.sessions.compacted_agents.remove(agent_id);
                    crate::orchestration::execution::clear_settling(agent);
                    agent["archivedAt"] = now();
                    agent["status"] = json!("idle");
                    agent["pendingPermissions"] = json!([]);
                    crate::orchestration::execution::mark_archived(agent);
                    crate::limits::forget(agent);
                    archived = true;
                }
                "set_agent_model_request" => {
                    agent["model"] = request["modelId"].clone();
                    tell(Command::Model(chosen("modelId")));
                }
                "set_agent_thinking_request" => {
                    agent["thinkingOptionId"] = request["thinkingOptionId"].clone();
                    tell(Command::Thinking(chosen("thinkingOptionId")));
                }
                "set_agent_mode_request" => {
                    let mode = text(request, "modeId")?;
                    if agent.pointer("/lineage/isolation").and_then(Value::as_str)
                        == Some("shared-readonly")
                        && agent.pointer("/lineage/visibility").and_then(Value::as_str)
                            == Some("supervised")
                    {
                        return Err("Read-only workers cannot change permission mode".into());
                    }
                    if !agent["availableModes"]
                        .as_array()
                        .is_some_and(|modes| modes.iter().any(|known| known["id"] == mode))
                    {
                        return Err("This agent has no such mode".into());
                    }
                    agent["currentModeId"] = json!(mode);
                    tell(Command::Mode(mode.to_owned()));
                }
                "set_agent_feature_request" => {
                    let feature_id = text(request, "featureId")?;
                    if !agent["featureValues"].is_object() {
                        agent["featureValues"] = feature_values_of(agent);
                    }
                    agent["featureValues"][feature_id] = request["value"].clone();
                    if let Some(provider) = agent["provider"].as_str().map(str::to_owned) {
                        let cwd = agent["cwd"].as_str().map(str::to_owned);
                        let features = provider_features(
                            &home,
                            &provider,
                            cwd.as_deref(),
                            &agent["featureValues"],
                        );
                        agent["features"] = Value::Array(features);
                    }
                    restart_if_idle = true;
                }
                "set_agent_additional_directories_request" => {
                    let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
                    let dirs = normalize_dirs(&request["additionalDirectories"], &cwd);
                    agent["additionalDirectories"] = json!(dirs);
                    restart_if_idle = true;
                }
                "clear_agent_attention" => {
                    agent["requiresAttention"] = json!(false);
                    if request["dismissCollaboration"] == true {
                        let was_collaboration_stopped = agent["collaborationStopped"] == true;
                        let was_breaker = agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                            >= crate::orchestration::MAX_CONSECUTIVE_FAILURES;
                        if was_collaboration_stopped {
                            agent["collaborationStopped"] = json!(false);
                        }
                        if was_breaker {
                            agent["consecutiveWorkerFailures"] = json!(0);
                        }
                        if was_collaboration_stopped || was_breaker {
                            dismiss_paused = Some(was_collaboration_stopped);
                        }
                    }
                }
                "refresh_agent_request" => {
                    if request["restore"] == true {
                        agent["archivedAt"] = Value::Null;
                        restored = true;
                    }
                }
                _ => {
                    if let Some(name) = request["name"].as_str() {
                        agent["title"] = json!(name);
                        agent["titleCustom"] = json!(true);
                        renamed = Some(name.to_owned());
                    }
                    if let Some(labels) = request["labels"].as_object() {
                        if !agent["labels"].is_object() {
                            agent["labels"] = json!({});
                        }
                        for (key, value) in labels {
                            agent["labels"][key] = value.clone()
                        }
                    }
                    if request["additionalDirectories"].is_array() {
                        let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
                        let dirs = normalize_dirs(&request["additionalDirectories"], &cwd);
                        agent["additionalDirectories"] = json!(dirs);
                        restart_if_idle = true;
                    }
                }
            }
            let dismissed_descendants = if let Some(was_collaboration_stopped) = dismiss_paused {
                crate::orchestration::on_dismiss_collaboration(
                    host,
                    agent_id,
                    was_collaboration_stopped,
                )
            } else {
                Vec::new()
            };
            if archived {
                host.drop_session(agent_id);
                let children = crate::orchestration::on_parent_archive(host, agent_id);
                archived_workers_cleanup.extend(children);
                if host.state.agents[agent_id]["lineage"].is_object() {
                    archived_workers_cleanup.push(agent_id.to_owned());
                }
                host.notify_worker_waiters();
                if let Some(parent_id) = archived_parent {
                    flush_parents.push(parent_id);
                }
            }
            // A worktree whose last conversation is put away goes with it,
            // as when its own row is archived: left, it is a row that shows
            // only its branch's name. Archived at the conversation's time,
            // so undoing the workspace's archive brings that one back too.
            let mut emptied = None;
            if archived
                && let Some(workspace_id) = host.state.agents[agent_id]["workspaceId"]
                    .as_str()
                    .map(str::to_owned)
                && let Some(workspace) = host.state.workspaces.get(&workspace_id)
                && workspace["workspaceKind"] == "worktree"
                && workspace["archivedAt"].is_null()
                && workspace["pinnedAt"].is_null()
                && !host.state.agents.values().any(|agent| {
                    agent["workspaceId"] == workspace_id.as_str() && agent["archivedAt"].is_null()
                })
            {
                let at = host.state.agents[agent_id]["archivedAt"].clone();
                host.state.workspaces.get_mut(&workspace_id).unwrap()["archivedAt"] = at;
                archived_workspaces_cleanup.push(workspace_id.clone());
                emptied = Some(workspace_id);
            }
            if restart_if_idle && host.state.agents[agent_id]["status"] != "running" {
                host.sessions.live.remove(agent_id);
            }
            // A conversation taken out of the archive comes back with its
            // workspace (and its project): archived with it, the workspace
            // is listed to no client, and the conversation had nowhere to
            // show. The workspace's other conversations stay archived.
            let mut back = Vec::new();
            if restored
                && let Some(workspace_id) = host.state.agents[agent_id]["workspaceId"]
                    .as_str()
                    .map(str::to_owned)
            {
                let (project, workspace) = activate_workspace_ancestors(host, &workspace_id);
                if let Some(project) = project {
                    back.push(("project.update", json!({"kind":"upsert","project":project})));
                }
                if let Some(workspace) = workspace {
                    back.push((
                        "workspace_update",
                        json!({"kind":"upsert","workspace":workspace}),
                    ));
                }
            }
            host.persist().map_err(|error| error.to_string())?;
            if kind == "archive_agent_request" || restored {
                tell_codex(host, &[agent_id.to_owned()], &Told::Archived(!restored));
            }
            if let Some(name) = renamed {
                tell_codex(host, &[agent_id.to_owned()], &Told::Named(name));
            }
            for (kind, payload) in back {
                host.publish(kind, payload);
            }
            let mut updated_ids = Vec::with_capacity(1 + dismissed_descendants.len());
            updated_ids.push(agent_id.to_owned());
            updated_ids.extend(dismissed_descendants.iter().cloned());
            host.update_agents(&updated_ids);
            if let Some(id) = emptied {
                host.publish("workspace_update", json!({"kind":"remove","id":id}));
            }
            json!({"agent":enrich_agent(&host.home, &host.state, &host.state.agents[agent_id])})
        }
        // `delete_agents_request` is handled asynchronously in `host::slow` so
        // git worktree/branch garbage collection never blocks the event loop.
        // The client's answer to what an agent asked. The session says
        // when it is settled; with no session left to tell (the service
        // started again since), it is settled here.
        // Someone started on an answer to a question that would have been
        // let go unanswered: it waits for them now.
        "agent_permission_snooze" => {
            let agent_id = text(request, "agentId")?.to_owned();
            let permission = text(request, "requestId")?.to_owned();
            let snoozed = host
                .state
                .agents
                .get_mut(&agent_id)
                .and_then(|record| record["pendingPermissions"].as_array_mut())
                .and_then(|asked| {
                    asked
                        .iter_mut()
                        .find(|asked| asked["id"] == permission.as_str())
                })
                .and_then(|asked| asked.as_object_mut()?.remove("autoResolveAt"))
                .is_some();
            if snoozed {
                host.update_agent(&agent_id);
            }
            return Ok(envelope(
                "agent_permission_snoozed",
                json!({"agentId":agent_id,"requestId":permission}),
            ));
        }
        "agent_permission_response" => {
            let agent_id = text(request, "agentId")?.to_owned();
            let permission = text(request, "requestId")?.to_owned();
            let told = host.sessions.live.get(&agent_id).is_some_and(|session| {
                session
                    .commands
                    .send(Command::Answer {
                        id: permission.clone(),
                        response: request["response"].clone(),
                    })
                    .is_ok()
            });
            if !told {
                host.heard(&agent_id, Event::Settled(permission.clone()));
                let shared_cb = shared.clone();
                let agent_cb = agent_id.clone();
                tokio::task::spawn_local(async move {
                    crate::orchestration::on_permission_settled(&shared_cb, &agent_cb);
                });
            }
            return Ok(envelope(
                "agent_permission_resolved",
                json!({"agentId":agent_id,"requestId":permission}),
            ));
        }
        // The workspace's conversations have been seen.
        "workspace.clear_attention.request" => {
            let workspace = text(request, "workspaceId")?;
            let seen: Vec<String> = host
                .state
                .agents
                .iter()
                .filter(|(_, agent)| {
                    agent["workspaceId"] == workspace && agent["requiresAttention"] == true
                })
                .map(|(id, _)| id.clone())
                .collect();
            for agent in &seen {
                host.state.agents.get_mut(agent).unwrap()["requiresAttention"] = json!(false);
            }
            host.persist().map_err(|error| error.to_string())?;
            host.update_agents(&seen);
            json!({"workspaceId":workspace})
        }
        // A workspace put away with its conversations, and brought back
        // with those put away with it. Its folder stays where it is: a
        // worktree's checkout is the user's to remove.
        "archive_workspace_request" | "workspace.archive.undo.request" => {
            let id = text(request, "workspaceId")?;
            let host = &mut *host;
            let workspace = host
                .state
                .workspaces
                .get_mut(id)
                .ok_or("Unknown workspace")?;
            let was = workspace["archivedAt"].clone();
            let at = if kind == "archive_workspace_request" {
                now()
            } else {
                Value::Null
            };
            workspace["archivedAt"] = at.clone();
            let workspace = workspace.clone();
            let (changed, restored_project) = if at.is_null() {
                let mut changed = Vec::new();
                for (agent_id, agent) in host
                    .state
                    .agents
                    .iter_mut()
                    .filter(|(_, agent)| agent["workspaceId"] == id)
                {
                    if !was.is_null() && agent["archivedAt"] == was {
                        agent["archivedAt"] = Value::Null;
                        changed.push(agent_id.clone());
                    }
                }
                let (project, _) = activate_workspace_ancestors(host, id);
                (changed, project)
            } else {
                let ids = HashSet::from([id.to_owned()]);
                let (changed, children) = archive_workspace_agents(host, &ids, &at);
                archived_workspaces_cleanup.push(id.to_owned());
                archived_workers_cleanup.extend(children);
                (changed, None)
            };
            host.persist().map_err(|error| error.to_string())?;
            tell_codex(host, &changed, &Told::Archived(!at.is_null()));
            if let Some(project) = restored_project {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
            }
            host.update_agents(&changed);
            host.publish(
                "workspace_update",
                if at.is_null() {
                    json!({"kind":"upsert","workspace":workspace})
                } else {
                    json!({"kind":"remove","id":id})
                },
            );
            json!({"workspace":workspace})
        }
        "workspace.title.set.request"
        | "workspace.pin.set.request"
        | "workspace.mark_unread.request" => {
            let workspace = host
                .state
                .workspaces
                .get_mut(text(request, "workspaceId")?)
                .ok_or("Unknown workspace")?;
            match kind {
                "workspace.title.set.request" => workspace["name"] = json!(text(request, "title")?),
                "workspace.mark_unread.request" => workspace["status"] = json!("attention"),
                _ => {
                    workspace["pinnedAt"] = if request["pinned"] == true {
                        now()
                    } else {
                        Value::Null
                    }
                }
            }
            let workspace = workspace.clone();
            host.persist().map_err(|error| error.to_string())?;
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({"workspace":workspace})
        }
        kind if kind == "file_explorer_request" || kind.starts_with("fs.") => {
            let cwd = text(request, "cwd")?;
            let known = host
                .state
                .workspaces
                .values()
                .any(|workspace| workspace["workspaceDirectory"] == cwd)
                || host
                    .state
                    .projects
                    .values()
                    .any(|project| project["projectRootPath"] == cwd);
            if known || artifact_read(&mut host, cwd, request) {
                crate::files::execute(std::path::Path::new(cwd), request).unwrap_or_else(|error| {
                    json!({
                    "cwd":cwd,"path":request["path"],"mode":request["mode"],"error":error.to_string(),
                    "result":{"status":"error","error":error.to_string()}})
                })
            } else if kind == "file_explorer_request"
                && request["mode"] == "list"
                && request["path"].as_str().is_none_or(|path| path == ".")
                && std::path::Path::new(cwd).is_absolute()
            {
                // A folder that is no project yet: its folders alone, for
                // the one who is choosing which to add as a project (the
                // phone, a paired computer: they have no picker of this
                // host's). No more than `directory_suggestions_request`
                // already says of any folder; its files stay unread.
                let mut listed = crate::files::execute(std::path::Path::new(cwd), request)
                    .map_err(|error| error.to_string())?;
                if let Some(entries) = listed
                    .pointer_mut("/directory/entries")
                    .and_then(Value::as_array_mut)
                {
                    entries.retain(|entry| entry["kind"] == "directory");
                }
                listed
            } else {
                return Err("Unknown workspace directory".into());
            }
        }
        "directory_suggestions_request" => crate::projects::suggestions(request)?,
        "sidebar.group.list.request" => json!({"groups": host.state.sidebar_groups}),
        "sidebar.group.set.request" => {
            let groups = host.set_sidebar_groups(&request["groups"])?;
            json!({"groups": groups})
        }
        "workspace.label.list.request" => {
            json!({"labels":host.state.labels.values().collect::<Vec<_>>()})
        }
        "workspace.label.assignment.set.request" => {
            let workspace_id = text(request, "workspaceId")?;
            let name = text(&request["label"], "name")?;
            let workspace = host
                .state
                .workspaces
                .get_mut(workspace_id)
                .ok_or("Unknown workspace")?;
            let mut labels = workspace["labels"].as_array().cloned().unwrap_or_default();
            labels.retain(|label| label != name);
            if request["assigned"] == true {
                labels.push(json!(name));
            }
            workspace["labels"] = json!(labels);
            let workspace = workspace.clone();
            host.state
                .labels
                .insert(name.into(), request["label"].clone());
            host.persist().map_err(|error| error.to_string())?;
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({})
        }
        "project.rename.request" => {
            let key = text(request, "projectId")?;
            let custom_name = text(request, "customName")?;
            let project = host.state.projects.get_mut(key).ok_or("Unknown project")?;
            project["projectDisplayName"] = json!(custom_name);
            let project = project.clone();
            let mut active_workspaces = Vec::new();
            for workspace in host
                .state
                .workspaces
                .values_mut()
                .filter(|workspace| workspace["projectId"] == key)
            {
                workspace["projectDisplayName"] = project["projectDisplayName"].clone();
                if workspace["archivedAt"].is_null() {
                    active_workspaces.push(workspace.clone());
                }
            }
            host.persist().map_err(|error| error.to_string())?;
            if project["archivedAt"].is_null() {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                for workspace in active_workspaces {
                    host.publish(
                        "workspace_update",
                        json!({"kind":"upsert","workspace":workspace}),
                    );
                }
            }
            json!({"project":project})
        }
        "project.remove.request" => {
            let key = text(request, "projectId")?;
            let host = &mut *host;
            let at = now();
            let project = host.state.projects.get_mut(key).ok_or("Unknown project")?;
            if project["archivedAt"].is_null() {
                project["archivedAt"] = at.clone();
            }
            let workspace_ids: HashSet<String> = host
                .state
                .workspaces
                .iter()
                .filter(|(_, workspace)| workspace["projectId"] == key)
                .map(|(id, _)| id.clone())
                .collect();
            let mut removed_workspaces = Vec::new();
            for (workspace_id, workspace) in host
                .state
                .workspaces
                .iter_mut()
                .filter(|(id, _)| workspace_ids.contains(*id))
            {
                if workspace["archivedAt"].is_null() {
                    workspace["archivedAt"] = at.clone();
                    removed_workspaces.push(workspace_id.clone());
                }
            }
            let (archived_agents, archived_children) =
                archive_workspace_agents(host, &workspace_ids, &at);
            archived_workers_cleanup.extend(archived_children);
            host.persist().map_err(|error| error.to_string())?;
            tell_codex(host, &archived_agents, &Told::Archived(true));
            host.update_agents(&archived_agents);
            host.publish("project.update", json!({"kind":"remove","projectId":key}));
            for workspace_id in removed_workspaces {
                archived_workspaces_cleanup.push(workspace_id.clone());
                host.publish(
                    "workspace_update",
                    json!({"kind":"remove","id":workspace_id}),
                );
            }
            json!({})
        }
        "project.add.request" | "project.create_directory.request" => {
            let cwd = if kind == "project.create_directory.request" {
                crate::projects::create_dir(request)?
            } else {
                text(request, "cwd")?.to_owned()
            };
            let project = host.state.project(&cwd)?;
            // With the folder's own workspace: a phone lists a project by
            // its workspaces and starts a conversation in one, so a project
            // without any never showed there and nothing could be started
            // in it.
            let workspace = host.state.workspace(&project);
            host.persist().map_err(|error| error.to_string())?;
            host.publish("project.update", json!({"kind":"upsert","project":project}));
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            json!({"project":project})
        }
        "workspace.create.request" | "create_agent_request" => {
            let key = request["idempotencyKey"].as_str();
            if let Some(agent) = key
                .and_then(|key| host.state.creations.get(key))
                .and_then(|agent| host.state.agents.get(agent))
            {
                let workspace = agent["workspaceId"]
                    .as_str()
                    .and_then(|id| host.state.workspaces.get(id));
                return Ok(envelope(
                    &response,
                    json!({"requestId":request["requestId"],"agent":enrich_agent(&host.home, &host.state, agent),"workspace":workspace}),
                ));
            }
            let input = request.get("agent").unwrap_or(request);
            let family = family_of(&host.home, input)?;
            let config = &input["config"];
            let provider = text(config, "provider")?;
            let (workspace, activated_project) = if kind == "create_agent_request" {
                let workspace_id = text(request, "workspaceId")?.to_owned();
                if !host.state.workspaces.contains_key(&workspace_id) {
                    return Err("Unknown workspace".into());
                }
                let (project, _) = activate_workspace_ancestors(&mut host, &workspace_id);
                (host.state.workspaces[&workspace_id].clone(), project)
            } else {
                let source = &request["source"];
                let worktree = match text(source, "kind")? {
                    "directory" => false,
                    "worktree" => true,
                    _ => return Err("Unknown workspace source".into()),
                };
                let project = host
                    .state
                    .project(text(source, if worktree { "cwd" } else { "path" })?)?;
                host.publish("project.update", json!({"kind":"upsert","project":project}));
                let workspace = if worktree {
                    let workspace = made
                        .take()
                        .ok_or("A worktree is checked out before its workspace is made")?;
                    host.state
                        .workspaces
                        .insert(text(&workspace, "id")?.to_owned(), workspace.clone());
                    workspace
                } else {
                    host.state.workspace(&project)
                };
                (workspace, None)
            };
            let agent_id = id();
            if let Some(key) = key {
                host.state
                    .creations
                    .insert(key.to_owned(), agent_id.clone());
            }
            let prompt = input["initialPrompt"].as_str().unwrap_or_default();
            let created = now();
            let labels = if input["labels"].is_object() {
                input["labels"].clone()
            } else {
                json!({})
            };
            let cwd = workspace["workspaceDirectory"].as_str().unwrap_or_default();
            let feature_values = if config["featureValues"].is_object() {
                config["featureValues"].clone()
            } else {
                json!({})
            };
            let features = provider_features(&host.home, provider, Some(cwd), &feature_values);
            let additional_directories = normalize_dirs(&config["additionalDirectories"], cwd);
            let mut agent = json!({"id":agent_id,"provider":provider,"cwd":workspace["workspaceDirectory"],
                "workspaceId":workspace["id"],"status":"idle","model":config["model"],
                "thinkingOptionId":config["thinkingOptionId"],"labels":labels,
                "currentModeId":provider::mode(family, config["modeId"].as_str()),
                "availableModes":provider::modes(family),"pendingPermissions":[],
                "title":prompt.chars().take(72).collect::<String>(),"createdAt":created,"updatedAt":created});
            if feature_values
                .as_object()
                .is_some_and(|map| !map.is_empty())
            {
                agent["featureValues"] = feature_values;
            }
            if !features.is_empty() {
                agent["features"] = Value::Array(features);
            }
            if !additional_directories.is_empty() {
                agent["additionalDirectories"] = json!(additional_directories);
            }
            host.state.agents.insert(agent_id.clone(), agent);
            host.persist().map_err(|error| error.to_string())?;
            if let Some(project) = activated_project {
                host.publish("project.update", json!({"kind":"upsert","project":project}));
            }
            host.publish(
                "workspace_update",
                json!({"kind":"upsert","workspace":workspace}),
            );
            host.update_agent(&agent_id);
            if !prompt.is_empty() {
                turn(
                    shared,
                    &mut host,
                    &agent_id,
                    prompt,
                    &input["clientMessageId"],
                    input,
                )?;
            }
            if kind == "create_agent_request" {
                response = "status".into();
            }
            json!({"workspace":workspace,"agent":enrich_agent(&host.home, &host.state, &host.state.agents[&agent_id]),"status":"agent_created"})
        }
        "send_agent_message_request" => {
            check_input(request)?;
            turn(
                shared,
                &mut host,
                text(request, "agentId")?,
                text(request, "text")?,
                &request["messageId"],
                request,
            )?
        }
        // Asked once, the agent is told to stop and says when it has.
        // Asked again before it has, or with no session to tell, its
        // process goes and the turn is over as of now.
        "cancel_agent_request" => {
            let agent = text(request, "agentId")?.to_owned();
            let is_scheduled_root = host
                .state
                .agents
                .get(&agent)
                .and_then(|a| a.pointer("/labels/aries.schedule-id"))
                .and_then(Value::as_str)
                .is_some();
            if is_scheduled_root {
                force_canceled.extend(crate::orchestration::teardown_automation_children(
                    &mut host, &agent, true,
                ));
                crate::schedule::cancel_run(&mut host, &agent);
            }
            if host.cancel_single(&agent) {
                force_canceled.push(agent.clone());
            }
            host.state.agents.get_mut(&agent).map(crate::limits::forget);
            if !is_scheduled_root {
                force_canceled.extend(crate::orchestration::on_parent_cancel(&mut host, &agent));
            }
            let _ = host.persist();
            host.update_agent(&agent);
            host.notify_worker_waiters();
            json!({"agentId":agent})
        }
        // A conversation that waits for a usage limit to lift stays stopped.
        "agent.continue.cancel.request" => {
            let agent = text(request, "agentId")?.to_owned();
            let canceled =
                crate::limits::forget(host.state.agents.get_mut(&agent).ok_or("Unknown agent")?);
            if canceled {
                host.persist().map_err(|error| error.to_string())?;
                host.update_agent(&agent);
            }
            json!({"agentId":agent,"canceled":canceled})
        }
        "retry_agent_request" => {
            let agent = text(request, "agentId")?.to_owned();
            let woken = host
                .sessions
                .active_turns
                .get(&agent)
                .filter(|active| active.recovering)
                .and_then(|active| active.wake.as_ref())
                .is_some_and(|wake| {
                    wake.notify_one();
                    true
                });
            json!({"agentId":agent,"woken":woken})
        }
        _ => return Err(format!("Unsupported service request: {kind}")),
    };
    drop(host);
    for id in force_canceled {
        crate::orchestration::on_finished(shared, &id, &Outcome::Canceled, None);
    }
    for parent_id in flush_parents {
        crate::orchestration::maybe_flush_inbox(shared, &parent_id);
        shared.borrow_mut().update_agent(&parent_id);
    }
    for ws_id in archived_workspaces_cleanup {
        crate::worktree_gc::maybe_cleanup_archived_workspace(shared, ws_id);
    }
    if !archived_workers_cleanup.is_empty() {
        crate::worktree_gc::spawn_cleanup_workers(shared, archived_workers_cleanup, true);
    }
    if trigger_worktree_sweep {
        crate::worktree_gc::spawn_periodic_sweep(shared);
    }
    if trigger_habit_analyze {
        crate::habits::spawn_analyze(shared, false);
    }
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&response, payload))
}
