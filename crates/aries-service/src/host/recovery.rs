use super::{Host, Shared, sessions::session};
use crate::{
    provider::{self, Command, FailureKind, Outcome},
    state::id,
};
use serde_json::{Value, json};
use std::{
    rc::Rc,
    time::{Duration, Instant},
};
use tokio::sync::Notify;

pub(super) const LAST_ERROR: usize = 300;
const RECOVERY_CONTINUE_PROMPT: &str = "The previous turn was interrupted by a transient network issue before completion. Continue seamlessly from where you left off without repeating work you already completed.";
const DEFAULT_RECOVERY_MAX_ATTEMPTS: u32 = 3;
const DEFAULT_RECOVERY_BASE_MS: u64 = 3_000;
const DEFAULT_RECOVERY_MAX_DELAY_MS: u64 = 30_000;
const DEFAULT_RECOVERY_WINDOW_MS: u64 = 5 * 60 * 1_000;
const DEFAULT_RECOVERY_PROBE_MS: u64 = 4_000;

fn recovery_env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(default)
}

fn auto_retry_enabled() -> bool {
    std::env::var("ARIES_AUTO_RETRY")
        .ok()
        .is_none_or(|v| !matches!(v.trim(), "0" | "false" | "off" | "no"))
}

fn recovery_delay(attempt: u32) -> Duration {
    let base = recovery_env_u64("ARIES_RECOVERY_BASE_MS", DEFAULT_RECOVERY_BASE_MS);
    Duration::from_millis(
        base.saturating_mul(1u64 << attempt.saturating_sub(1).min(5))
            .min(DEFAULT_RECOVERY_MAX_DELAY_MS.max(base)),
    )
}

fn recovery_probe_interval(offline_checks: u32) -> Duration {
    let base = recovery_env_u64("ARIES_RECOVERY_PROBE_MS", DEFAULT_RECOVERY_PROBE_MS);
    Duration::from_millis(
        base.saturating_mul(1u64 << offline_checks.min(2))
            .min(10_000.max(base)),
    )
}

pub(super) fn host_port_of_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://").unwrap_or(("https", trimmed));
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, hp)| hp)
        .trim();
    if host_port.is_empty() {
        return None;
    }
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "http" => 80u16,
        "socks5" | "socks5h" | "socks4" => 1080u16,
        _ => 443u16,
    };
    if let Some(rest_v6) = host_port.strip_prefix('[') {
        let (addr, tail) = rest_v6.split_once(']')?;
        if addr.is_empty() {
            return None;
        }
        if let Some(port) = tail.strip_prefix(':').filter(|p| p.parse::<u16>().is_ok()) {
            return Some(format!("[{addr}]:{port}"));
        }
        return Some(format!("[{addr}]:{default_port}"));
    }
    if let Some((host, port)) = host_port.rsplit_once(':')
        && !host.is_empty()
        && port.parse::<u16>().is_ok()
    {
        return Some(format!("{host}:{port}"));
    }
    Some(format!("{host_port}:{default_port}"))
}

enum ProbeTarget {
    Skip,
    Fail,
    Tcp(String),
}

fn env_setting(settings: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        settings["env"][*key]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                std::env::var(key)
                    .ok()
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty())
            })
    })
}

fn probe_target_for(family: &str, settings: &Value) -> ProbeTarget {
    if let Ok(override_addr) = std::env::var("ARIES_RECOVERY_PROBE_ADDR") {
        let trimmed = override_addr.trim();
        if trimmed.eq_ignore_ascii_case("skip") {
            return ProbeTarget::Skip;
        }
        if trimmed.eq_ignore_ascii_case("fail") {
            return ProbeTarget::Fail;
        }
        if !trimmed.is_empty() {
            return ProbeTarget::Tcp(
                host_port_of_url(trimmed).unwrap_or_else(|| trimmed.to_owned()),
            );
        }
    }
    let proxy = env_setting(
        settings,
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"],
    );
    if let Some(addr) = proxy.as_deref().and_then(host_port_of_url) {
        return ProbeTarget::Tcp(addr);
    }
    let (custom_keys, default_host) = provider::probe_network_spec(family);
    if let Some(addr) = env_setting(settings, custom_keys)
        .as_deref()
        .and_then(host_port_of_url)
    {
        return ProbeTarget::Tcp(addr);
    }
    ProbeTarget::Tcp(default_host.to_owned())
}

async fn probe_reachable(target: &ProbeTarget) -> bool {
    match target {
        ProbeTarget::Skip => true,
        ProbeTarget::Fail => false,
        ProbeTarget::Tcp(addr) => tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::TcpStream::connect(addr.as_str()),
        )
        .await
        .is_ok_and(|res| res.is_ok()),
    }
}

fn recovery_active(host: &Host, agent_id: &str, generation: u64) -> bool {
    host.state
        .agents
        .get(agent_id)
        .is_some_and(|record| record["status"] == "running")
        && !host.sessions.stopping.contains(agent_id)
        && host
            .sessions
            .active_turns
            .get(agent_id)
            .is_some_and(|active| active.recovering && active.recovery_gen == generation)
}

async fn wait_or_wake(wait: Duration, wake: &Notify) {
    tokio::select! {
        _ = tokio::time::sleep(wait) => {}
        _ = wake.notified() => {}
    }
}

fn retry_event(
    attempt: u32,
    max_attempts: u32,
    message: &str,
    wait: Duration,
    offline: bool,
) -> Value {
    provider::retry_item(
        attempt,
        max_attempts,
        None,
        message,
        wait.as_millis() as u64,
        "aries",
        offline,
    )
}

fn fail_recovery(shared: &Shared, agent: &str, expected_gen: u64, message: String) {
    let outcome = Outcome::failed_with(FailureKind::TransientNetwork, message);
    let reply = {
        let mut host = shared.borrow_mut();
        if !host
            .sessions
            .active_turns
            .get(agent)
            .is_some_and(|active| active.recovery_gen == expected_gen)
        {
            return;
        }
        host.finished(agent, &outcome)
    };
    if let Some(reply) = reply {
        crate::orchestration::on_finished(shared, agent, &outcome, reply.as_deref());
    }
}

pub(super) fn schedule_recovery(shared: &Shared, agent: &str, outcome: &Outcome) -> bool {
    if !outcome.is_transient_network() || !auto_retry_enabled() {
        return false;
    }
    let max_attempts = u32::try_from(recovery_env_u64(
        "ARIES_RECOVERY_MAX_ATTEMPTS",
        u64::from(DEFAULT_RECOVERY_MAX_ATTEMPTS),
    ))
    .unwrap_or(DEFAULT_RECOVERY_MAX_ATTEMPTS);
    if max_attempts == 0 {
        return false;
    }
    let max_window = Duration::from_millis(recovery_env_u64(
        "ARIES_RECOVERY_WINDOW_MS",
        DEFAULT_RECOVERY_WINDOW_MS,
    ));
    let message = outcome
        .failure_message()
        .unwrap_or("Network connection interrupted")
        .to_owned();

    let (generation, attempt, delay, started, wake, probe_target) = {
        let mut host = shared.borrow_mut();
        if host.sessions.stopping.contains(agent) {
            return false;
        }
        let Some(provider_name) = host
            .state
            .agents
            .get(agent)
            .filter(|record| record["status"] == "running")
            .and_then(|record| record["provider"].as_str())
            .map(str::to_owned)
        else {
            return false;
        };
        let Some(active) = host.sessions.active_turns.get_mut(agent) else {
            return false;
        };
        if active.recovering || active.recovery_attempts >= max_attempts {
            return false;
        }
        let started = *active.recovery_started.get_or_insert_with(Instant::now);
        if started.elapsed() >= max_window {
            return false;
        }
        let attempt = active.recovery_attempts + 1;
        let delay = recovery_delay(attempt);
        active.recovering = true;
        active.recovery_gen = active.recovery_gen.wrapping_add(1);
        let generation = active.recovery_gen;
        let wake = Rc::new(Notify::new());
        active.wake = Some(wake.clone());

        let unfinished = host
            .timeline(agent)
            .map(|timeline| timeline.unfinished("failed"))
            .unwrap_or_default();
        for item in unfinished {
            let _ = host.append(agent, item);
        }
        let _ = host.append(
            agent,
            retry_event(attempt, max_attempts, &message, delay, false),
        );
        let config = crate::config::read(&host.home).unwrap_or_else(|_| json!({}));
        let settings = &config["providers"][&provider_name];
        let family = provider::family(&provider_name, settings).unwrap_or("claude");
        let probe_target = probe_target_for(family, settings);
        (generation, attempt, delay, started, wake, probe_target)
    };

    let shared = shared.clone();
    let agent_id = agent.to_owned();
    tokio::task::spawn_local(async move {
        if !delay.is_zero() {
            wait_or_wake(delay, &wake).await;
        }
        let mut offline_checks: u32 = 0;
        loop {
            if !recovery_active(&shared.borrow(), &agent_id, generation) {
                return;
            }
            if probe_reachable(&probe_target).await {
                break;
            }
            if started.elapsed() >= max_window {
                fail_recovery(&shared, &agent_id, generation, message);
                return;
            }
            let wait = recovery_probe_interval(offline_checks);
            offline_checks = offline_checks.saturating_add(1);
            {
                let mut host = shared.borrow_mut();
                if !host
                    .sessions
                    .active_turns
                    .get(&agent_id)
                    .is_some_and(|active| active.recovering && active.recovery_gen == generation)
                {
                    return;
                }
                let _ = host.append(
                    &agent_id,
                    retry_event(attempt, max_attempts, &message, wait, true),
                );
            }
            wait_or_wake(wait, &wake).await;
        }

        let dispatch_err: Option<String> = {
            let mut host = shared.borrow_mut();
            if !recovery_active(&host, &agent_id, generation) {
                return;
            }
            let (cmd_id, text, images) = {
                let active = host.sessions.active_turns.get_mut(&agent_id).unwrap();
                active.recovery_attempts = attempt;
                active.recovering = false;
                active.wake = None;
                if active.progressed {
                    (id(), RECOVERY_CONTINUE_PROMPT.to_owned(), Vec::new())
                } else {
                    (
                        active.message_id.clone(),
                        active.provider_prompt.clone(),
                        active.images.clone(),
                    )
                }
            };
            let _ = host.append(
                &agent_id,
                provider::resuming_item(attempt, max_attempts, &message),
            );
            match session(&shared, &mut host, &agent_id) {
                Ok(commands) => commands
                    .send(Command::Prompt {
                        id: cmd_id,
                        text,
                        images,
                    })
                    .err()
                    .map(|_| "The agent's session ended".to_owned()),
                Err(err) => Some(err),
            }
        };
        if let Some(err) = dispatch_err {
            fail_recovery(&shared, &agent_id, generation, err);
        }
    });
    true
}
