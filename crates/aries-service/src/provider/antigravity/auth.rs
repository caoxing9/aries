use super::super::Process;
use super::catalog::{Choice, offered_models, probe_levels, save_models, save_plan};
use super::ephemeral::EphemeralAcp;
use super::oauth::{Pending, code_sign_in_link, sign_in_link};
use super::profile::{
    APP_DATA, LINK_LINE, LINK_MARK, REMOVED_CODE_LOGIN, RunDir, auth_error, environment,
    forget_account, home, method, prepare, private, sanitized_settings, save_auth_state,
};
use serde_json::{Value, json};
use std::{future::Future, io, pin::Pin, time::Duration};
use tokio::sync::mpsc::UnboundedSender;

pub(super) async fn verify_and_cache_models(
    settings: &Value,
    discover_levels: bool,
) -> Result<(), String> {
    let cwd = std::env::temp_dir().display().to_string();
    let (mut acp, _) = EphemeralAcp::start(settings, &cwd, None, Duration::from_secs(120))
        .await
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(60), acp.authenticate())
        .await
        .map_err(|_| "Antigravity timed out while verifying sign-in".to_owned())?
        .map_err(|e| e.to_string())?
        .map_err(|(code, said)| auth_error(code, said, acp.method))?;
    let opened = tokio::time::timeout(
        Duration::from_secs(60),
        acp.request("session/new", json!({"cwd": cwd, "mcpServers": []})),
    )
    .await
    .map_err(|_| "Antigravity timed out while loading models".to_owned())?
    .map_err(|e| e.to_string())?
    .map_err(|_| {
        "Antigravity signed in, but could not open a session or list its models".to_owned()
    })?;
    let mut models = offered_models(&opened);
    let mut survey = Ok(());
    if let Some(session) = opened["sessionId"].as_str().filter(|id| !id.is_empty()) {
        if discover_levels && let Some(choice) = Choice::of(&opened, "model") {
            survey = probe_levels(&mut acp, session, &choice, &mut models).await;
        }
        acp.close_session(session).await;
    }
    let saved = save_models(&acp.home, models, false, acp.process.as_ref());
    save_plan(&acp.home, &opened, true, acp.process.as_ref());
    if discover_levels {
        saved.map_err(|error| error.to_string())?;
    }
    save_auth_state(&acp.home, acp.method, "authenticated");
    survey.map_err(|error| error.to_string())
}

pub async fn refresh_models(settings: &Value) -> Result<(), String> {
    verify_and_cache_models(settings, true).await
}

pub async fn login(
    settings: &Value,
) -> io::Result<(
    Value,
    Option<Pending>,
    Option<UnboundedSender<String>>,
    Pin<Box<dyn Future<Output = Result<(), String>>>>,
)> {
    let settings = settings.clone();
    let method = method(&settings);

    if method == "oauth-personal" {
        let home = home(&settings).ok_or_else(|| io::Error::other("No folder for Antigravity"))?;
        let browser = prepare(&home, &settings, method)?;
        let run = home.join("runs").join(crate::state::id());
        std::fs::create_dir_all(&run)?;
        private(&run, 0o700)?;
        let mut run_guard = RunDir(Some(run.clone()));
        let given = environment(&home, &run, &browser, method);
        let env: Vec<(&str, &str)> = given
            .iter()
            .map(|(n, v)| (n.as_str(), v.as_str()))
            .collect();
        let args: Vec<String> = [
            "acp",
            "--gemini-dir",
            &home.display().to_string(),
            "--app-data-dir",
            APP_DATA,
            "--login",
        ]
        .map(str::to_owned)
        .into();
        let clean = sanitized_settings(&settings, method);
        let cwd = std::env::temp_dir().display().to_string();
        let mut process = Some(Process::spawn_without(
            "antigravity",
            &clean,
            &cwd,
            &args,
            &env,
            REMOVED_CODE_LOGIN,
        )?);
        let url = tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let Some(line) = super::super::line(&mut process).await else {
                    let why = match process.take() {
                        Some(p) => p.ended().await,
                        None => String::new(),
                    };
                    return Err(io::Error::other(format!("Antigravity stopped ({why})")));
                };
                let trimmed = line.trim();
                let candidate = trimmed
                    .strip_prefix(LINK_LINE.trim_end())
                    .map(str::trim)
                    .unwrap_or(trimmed);
                if candidate.starts_with("https://accounts.google.com/") {
                    return Ok(candidate.to_owned());
                }
            }
        })
        .await
        .map_err(|_| io::Error::other("Antigravity did not start sign-in in time"))??;
        let pending = code_sign_in_link(&url).ok_or_else(|| {
            io::Error::other("Antigravity gave a sign-in link that is not Google's")
        })?;
        let (submit_tx, mut submit_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let reply = json!({"authUrl": url, "codeLogin": true});
        let done_guard = RunDir(run_guard.0.take());
        let done = Box::pin(async move {
            let login_run = done_guard;
            let code = loop {
                tokio::select! {
                    received = submit_rx.recv() => {
                        match received {
                            Some(code) => break code,
                            None => return Err("Canceled".to_owned()),
                        }
                    }
                    line = super::super::line(&mut process) => {
                        if line.is_none() {
                            let why = match process.take() {
                                Some(p) => p.ended().await,
                                None => String::new(),
                            };
                            return Err(format!("Antigravity sign-in stopped unexpectedly ({why})"));
                        }
                    }
                }
            };
            if let Some(p) = process.as_mut() {
                p.send_line_and_close(&code)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            tokio::time::timeout(Duration::from_secs(60), async {
                while super::super::line(&mut process).await.is_some() {}
            })
            .await
            .map_err(|_| "Antigravity timed out while finishing Google sign-in".to_owned())?;
            let Some(p) = process.take() else {
                return Err("Antigravity sign-in stopped unexpectedly".to_owned());
            };
            let (status, said) = p
                .wait_with_stderr(Duration::from_secs(10))
                .await
                .map_err(|_| "Antigravity sign-in did not exit in time".to_owned())?
                .map_err(|e| e.to_string())?;
            if !status.success() {
                return Err(if said.contains("SUBSCRIPTION_REQUIRED") {
                    "Google requires an eligible Antigravity subscription for this account"
                        .to_owned()
                } else if said.is_empty() {
                    "Antigravity could not finish Google sign-in. Start sign-in again.".to_owned()
                } else {
                    format!("Antigravity could not finish Google sign-in ({said})")
                });
            }
            drop(login_run);
            verify_and_cache_models(&settings, false).await
        });
        return Ok((reply, Some(pending), Some(submit_tx), done));
    }

    let cwd = std::env::temp_dir().display().to_string();
    let (mut acp, _) = EphemeralAcp::start(&settings, &cwd, None, Duration::from_secs(120)).await?;
    let auth_id = acp
        .send_request("authenticate", json!({"methodId": acp.method}))
        .await?;
    let mut early = None;
    let waited = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let tick = tokio::time::sleep(Duration::from_millis(250));
            tokio::select! {
                line = super::super::line(&mut acp.process) => {
                    let Some(line) = line else {
                        let why = match acp.process.take() {
                            Some(p) => p.ended().await,
                            None => String::new(),
                        };
                        return Err(io::Error::other(format!("Antigravity stopped ({why})")));
                    };
                    match serde_json::from_str::<Value>(&line) {
                        Ok(message)
                            if message["id"].as_u64() == Some(auth_id)
                                && message["method"].is_null() =>
                        {
                            early = Some(message);
                            return Ok(());
                        }
                        Ok(_) => {}
                        Err(_) => {
                            if let Some(url) = line.trim().strip_prefix(LINK_LINE.trim_end()) {
                                acp.link.get_or_insert_with(|| url.trim().to_owned());
                            }
                        }
                    }
                }
                _ = tick => {}
            }
            if acp.link.is_none()
                && let Some(p) = acp.process.as_ref()
            {
                acp.link = p.find_stderr(|line| {
                    line.strip_prefix(LINK_MARK)
                        .map(|url| url.trim().to_owned())
                        .filter(|url| !url.is_empty())
                });
            }
            if acp.link.is_some() {
                return Ok(());
            }
        }
    })
    .await
    .map_err(|_| {
        io::Error::other(
            "Antigravity could not reach Google: check this computer's network, then try again",
        )
    })?;
    waited?;
    let pending = match &acp.link {
        Some(url) => Some(sign_in_link(url).ok_or_else(|| {
            io::Error::other("Antigravity gave a sign-in link that is not Google's")
        })?),
        None => None,
    };
    let reply = json!({"authUrl": acp.link.as_deref().unwrap_or(""), "codeLogin": false});
    let done = Box::pin(async move {
        let authenticated = match early {
            Some(message) => match message.get("error") {
                Some(error) if !error.is_null() => Err((
                    error["code"].as_i64().unwrap_or_default(),
                    error["message"].as_str().unwrap_or("failed").to_owned(),
                )),
                _ => Ok(message["result"].clone()),
            },
            None => acp
                .answer_with_updates(auth_id, |_| {})
                .await
                .map_err(|e| e.to_string())?,
        };
        authenticated.map_err(|(code, said)| auth_error(code, said, acp.method))?;
        let opened = acp
            .request("session/new", json!({"cwd": cwd, "mcpServers": []}))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|_| {
                "Antigravity signed in, but could not open a session or list its models".to_owned()
            })?;
        let _ = save_models(
            &acp.home,
            offered_models(&opened),
            false,
            acp.process.as_ref(),
        );
        save_plan(&acp.home, &opened, true, acp.process.as_ref());
        save_auth_state(&acp.home, acp.method, "authenticated");
        drop(acp);
        Ok(())
    });
    Ok((reply, pending, None, done))
}

pub async fn logout(settings: &Value) -> Result<(), String> {
    let cwd = std::env::temp_dir().display().to_string();
    let (mut acp, started) = EphemeralAcp::start_unchecked(
        settings,
        &cwd,
        None,
        Duration::from_secs(90),
        "Antigravity sign-out timed out",
    )
    .await
    .map_err(|e| e.to_string())?;
    let can_logout = !started["agentCapabilities"]["auth"]["logout"].is_null()
        && started["agentCapabilities"]["auth"]["logout"] != false;
    if !can_logout {
        return Err(
            "This Antigravity version does not support sign-out. Update it first.".to_owned(),
        );
    }
    tokio::time::timeout(Duration::from_secs(30), acp.request("logout", json!({})))
        .await
        .map_err(|_| "Antigravity sign-out timed out".to_owned())?
        .map_err(|e| e.to_string())?
        .map_err(|(_, said)| said)?;
    forget_account(&acp.home);
    save_auth_state(&acp.home, acp.method, "unauthenticated");
    drop(acp);
    Ok(())
}
