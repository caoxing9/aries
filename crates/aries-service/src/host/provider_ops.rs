use super::{Shared, envelope, text};
use crate::provider;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    path::Path,
    time::{Duration, Instant},
};
use tokio::sync::mpsc::UnboundedSender;

const COMMANDS_KEPT: Duration = Duration::from_secs(5 * 60);

const LOGIN_WAIT: Duration = Duration::from_secs(15 * 60);

struct Login {
    outcome: tokio::sync::watch::Receiver<Option<Result<(), String>>>,
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
    pending: Option<provider::ops::auth::LoginPending>,
    submit: Option<UnboundedSender<String>>,
}

thread_local! {
    static LOGINS: RefCell<HashMap<String, Login>> = RefCell::new(HashMap::new());
}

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

fn with_providers(home: &Path, mut install: Value) -> Value {
    let config = crate::config::read(home).unwrap_or_default();
    let family = install["family"].as_str();
    let providers: Vec<_> = provider::names(&config)
        .into_iter()
        .filter(|name| provider::family(name, &config["providers"][*name]) == family)
        .collect();
    install["providers"] = json!(providers);
    install
}

fn tell_install(shared: &Shared, update: Value) {
    let host = shared.borrow();
    host.publish(
        "provider.install.update",
        with_providers(&host.home, update),
    );
}

pub(super) fn provider_of(
    shared: &Shared,
    name: &str,
) -> Result<(Value, Option<&'static str>), String> {
    let config = crate::config::read(&shared.borrow().home).map_err(|error| error.to_string())?;
    let settings = config["providers"][name].clone();
    let family = provider::family(name, &settings);
    Ok((settings, family))
}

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

pub(super) async fn handle_async(
    shared: &Shared,
    kind: &str,
    request: &Value,
    reply: impl Fn(Value) -> Value,
) -> Option<Result<Value, String>> {
    Some(match kind {
        "provider.login.start.request" => async {
            let name = text(request, "provider")?;
            let (settings, family) = provider_of(shared, name)?;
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
                                &shared_done,
                                &mut host,
                                &signed_in,
                                &config["providers"][&signed_in],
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
            Ok(reply(
                json!({"provider":name,"success":ended.is_ok(),"error":ended.err()}),
            ))
        }
        .await,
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
                    submit.send(answer).map_err(|_| {
                        "Antigravity is no longer waiting for this sign-in".to_owned()
                    })?;
                }
                provider::ops::auth::LoginReply::Forwarded => {}
            }
            Ok(reply(json!({"provider":name})))
        }
        .await,
        "provider.login.cancel.request" => text(request, "provider").map(|name| {
            cancel_login(name);
            reply(json!({"provider":name}))
        }),
        "provider.logout.request" => async {
            let name = text(request, "provider")?;
            let (settings, family) = provider_of(shared, name)?;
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
        "provider.install.request" => async {
            let name = text(request, "provider")?;
            let (_, family) = provider_of(shared, name)?;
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
        "provider.installs.request" => {
            let home = shared.borrow().home.clone();
            let installs: Vec<_> = provider::install::running()
                .into_iter()
                .map(|install| with_providers(&home, install))
                .collect();
            Ok(reply(json!({"installs":installs})))
        }
        "provider.install.cancel.request" => text(request, "provider").and_then(|name| {
            let (_, family) = provider_of(shared, name)?;
            if let Some(family) = family {
                provider::install::cancel(family);
            }
            Ok(reply(json!({"provider":name})))
        }),
        "provider_diagnostic_request" => async {
            let name = text(request, "provider")?;
            let (settings, _) = provider_of(shared, name)?;
            Ok(reply(
                json!({"provider":name,"diagnostic":provider::diagnostic(name, &settings).await}),
            ))
        }
        .await,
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
                let (settings, family) = provider_of(shared, name)?;
                if let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) = family {
                    crate::models::watch::refresh(shared, name, family, settings).await?;
                }
            } else {
                let config = crate::config::read(&shared.borrow().home)
                    .map_err(|error| error.to_string())?;
                let mut tasks = Vec::new();
                for name in provider::names(&config) {
                    let settings = &config["providers"][name];
                    let Some(family @ ("antigravity" | "claude" | "grok" | "dsh")) =
                        provider::family(name, settings)
                    else {
                        continue;
                    };
                    if settings["enabled"] == false
                        || provider::unattended_executable(family, settings).is_none()
                        || (matches!(family, "antigravity" | "claude")
                            && !provider::local_signed_in(family, settings))
                    {
                        continue;
                    }
                    tasks.push(crate::models::watch::refresh(
                        shared,
                        name,
                        family,
                        settings.clone(),
                    ));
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
        _ => return None,
    })
}
