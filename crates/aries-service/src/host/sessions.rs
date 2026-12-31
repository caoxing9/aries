use super::{
    Host, Shared, projection::feature_values_of, text, turn_events::handle_event, turns::ActiveTurn,
};
use crate::provider::{self, Command, Outcome};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
    time::{Duration, Instant},
};
use tokio::sync::mpsc::UnboundedSender;

pub(super) struct LiveSession {
    pub(super) experiments: crate::experiments::LiveExperiments,
    pub(super) commands: UnboundedSender<Command>,
    pub(super) session_commands: Option<Value>,
    pub(super) task: tokio::task::JoinHandle<()>,
    pub(super) generation: u64,
}

pub(super) fn clear_prediction(record: &mut Value, live: Option<&LiveSession>) {
    record["promptSuggestion"] = Value::Null;
    if let Some(live) = live {
        live.experiments.awaiting_user.set(false);
    }
}

impl Drop for LiveSession {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(super) struct SessionPool {
    pub(super) live: HashMap<String, LiveSession>,
    pub(super) next_gen: u64,
    pub(super) stopping: HashSet<String>,
    pub(super) background: HashMap<String, Value>,
    pub(super) rewinds: HashMap<String, (Value, String, bool)>,
    pub(super) commands: HashMap<(String, String), (Instant, Value)>,
    pub(super) behind: HashSet<String>,
    pub(super) active_turns: HashMap<String, ActiveTurn>,
    pub(super) compacted_agents: HashSet<String>,
    pub(super) last_keepalive: Instant,
}

impl SessionPool {
    pub(super) fn new() -> Self {
        Self {
            live: HashMap::new(),
            next_gen: 0,
            stopping: HashSet::new(),
            background: HashMap::new(),
            rewinds: HashMap::new(),
            commands: HashMap::new(),
            behind: HashSet::new(),
            active_turns: HashMap::new(),
            compacted_agents: HashSet::new(),
            last_keepalive: Instant::now(),
        }
    }

    fn next_generation(&mut self) -> u64 {
        self.next_gen = self.next_gen.wrapping_add(1).max(1);
        self.next_gen
    }
}

pub(super) fn normalize_dirs(value: &Value, cwd: &str) -> Vec<String> {
    let cwd_trimmed = cwd.trim_end_matches('/');
    let mut out = Vec::new();
    for entry in value.as_array().into_iter().flatten() {
        let Some(raw) = entry.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let normalized = raw.trim_end_matches('/');
        let candidate = if normalized.is_empty() {
            "/"
        } else {
            normalized
        };
        if !cwd_trimmed.is_empty() && candidate == cwd_trimmed {
            continue;
        }
        if !out.iter().any(|existing: &String| existing == candidate) {
            out.push(candidate.to_owned());
        }
    }
    out
}

fn set_env(env: &mut Vec<(String, String)>, key: &str, value: String) {
    env.retain(|(name, _)| name != key);
    env.push((key.to_owned(), value));
}

impl Host {
    pub(super) fn experiments_changed(&mut self, config: &Value) -> Result<(), String> {
        let habit_enabled = crate::habits::Settings::from_config(config).enabled;
        if !habit_enabled {
            crate::habits::cancel_all(&self.home);
        }
        let mut cleared = Vec::new();
        for (id, agent) in &mut self.state.agents {
            let mut agent_cleared =
                !habit_enabled && crate::habits::clear_for_agent(&self.home, id, agent);
            let live = self.sessions.live.get(id);
            if (live.is_some() || agent["promptSuggestion"].is_string())
                && let Some(name) = agent["provider"].as_str()
                && let Some(family) = provider::family(name, &config["providers"][name])
            {
                let next = crate::experiments::Experiments::for_agent(config, agent, family);
                if let Some(live) = live {
                    let previous = live.experiments.settings.replace(next);
                    if previous.background_compaction != next.background_compaction
                        || (provider::experiment_support(family)
                            .is_some_and(|support| support.restarts_on_suggestions_change)
                            && previous.suggestions != next.suggestions)
                    {
                        self.sessions.behind.insert(id.clone());
                    }
                }
                if !next.suggestions {
                    if agent["promptSuggestion"].is_string() {
                        agent_cleared = true;
                    }
                    clear_prediction(agent, live);
                }
            }
            if agent_cleared {
                cleared.push(id.clone());
            }
        }
        if !cleared.is_empty() {
            self.persist().map_err(|error| error.to_string())?;
            self.update_agents(&cleared);
        }
        self.publish(
            "experiments_update",
            json!({"experiments":config["experiments"]}),
        );
        Ok(())
    }

    pub(crate) fn cli_changed(&mut self, provider: &str) {
        self.sessions
            .commands
            .retain(|(name, _), _| name != provider);
        for id in self.sessions.live.keys() {
            if self
                .state
                .agents
                .get(id)
                .is_some_and(|agent| agent["provider"] == provider)
            {
                self.sessions.behind.insert(id.clone());
            }
        }
    }

    pub fn restart_idle_sessions(&mut self) {
        let agents = &self.state.agents;
        let busy: HashSet<String> = self
            .sessions
            .live
            .keys()
            .filter(|agent| {
                agents
                    .get(*agent)
                    .is_some_and(|record| record["status"] == "running")
            })
            .cloned()
            .collect();
        self.sessions.live.retain(|agent, _| busy.contains(agent));
    }

    pub(crate) fn has_live_session(&self, id: &str) -> bool {
        self.sessions.live.contains_key(id)
    }

    pub(crate) fn drop_session(&mut self, agent: &str) {
        self.orch
            .review_patches
            .retain(|(worker, ..)| worker != agent);
        if let Some(session) = self.sessions.live.remove(agent) {
            session.task.abort();
        }
        if let Some(active) = self.sessions.active_turns.remove(agent)
            && let Some(wake) = active.wake
        {
            wake.notify_one();
        }
    }

    pub(crate) fn cancel_single(&mut self, agent: &str) -> bool {
        if self
            .sessions
            .active_turns
            .get(agent)
            .is_some_and(|active| active.recovering)
        {
            if let Some(active) = self.sessions.active_turns.remove(agent)
                && let Some(wake) = active.wake
            {
                wake.notify_one();
            }
            self.finished(agent, &Outcome::Canceled);
            return true;
        }
        if self.state.agents.get(agent).is_some_and(|record| {
            matches!(record["status"].as_str(), Some("running" | "initializing"))
        }) {
            let told = !self.sessions.stopping.contains(agent)
                && self
                    .sessions
                    .live
                    .get(agent)
                    .is_some_and(|session| session.commands.send(Command::Interrupt).is_ok());
            if told {
                self.sessions.stopping.insert(agent.to_owned());
            } else {
                self.drop_session(agent);
                self.finished(agent, &Outcome::Canceled);
                return true;
            }
        }
        false
    }

    pub(crate) fn keepalive_waiting_parents(&mut self) {
        if self.sessions.last_keepalive.elapsed() < Duration::from_secs(60) {
            return;
        }
        self.sessions.last_keepalive = Instant::now();
        let index = crate::orchestration::AgentIndex::build(&self.state);
        let waiting: Vec<String> = self
            .sessions
            .live
            .keys()
            .filter(|id| {
                self.state.agents.get(*id).is_some_and(|agent| {
                    agent["archivedAt"].is_null()
                        && agent["status"] != "running"
                        && index.has_active_notifying_subtree(&self.state, id)
                })
            })
            .cloned()
            .collect();
        for id in waiting {
            if let Some(session) = self.sessions.live.get(&id) {
                let _ = session.commands.send(Command::KeepAlive);
            }
        }
    }
}

pub(super) fn session(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
) -> Result<UnboundedSender<Command>, String> {
    if host.sessions.behind.contains(agent_id)
        && host
            .state
            .agents
            .get(agent_id)
            .is_some_and(|agent| agent["status"] != "running")
        && !host
            .state
            .subagents
            .get(agent_id)
            .is_some_and(|agents| agents.iter().any(|agent| agent["status"] == "running"))
        && host
            .sessions
            .background
            .get(agent_id)
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    {
        host.sessions.live.remove(agent_id);
    }
    if let Some(session) = host
        .sessions
        .live
        .get(agent_id)
        .filter(|session| !session.commands.is_closed())
    {
        return Ok(session.commands.clone());
    }
    if !host.state.agents.contains_key(agent_id) {
        return Err("Unknown agent".into());
    }
    if let Some(peer) = crate::peers::of(&host.state.agents[agent_id]) {
        return Ok(peer_session(shared, host, agent_id, peer));
    }
    let borrowed = host.state.agents[agent_id]["cwd"]
        .as_str()
        .is_some_and(|cwd| crate::borrow::of_cwd(&host.home, cwd).is_some());
    let (mut env, references) = if borrowed {
        Default::default()
    } else {
        crate::vars::for_agents(&host.home)
    };
    let var_names: Vec<String> = env
        .iter()
        .map(|(name, _)| name.clone())
        .chain(references.iter().map(|(name, _, _)| name.clone()))
        .collect();
    if !borrowed {
        for (key, value) in crate::orchestration::environment(host, agent_id) {
            match env.iter_mut().find(|(name, _)| *name == key) {
                Some(entry) => entry.1 = value,
                None => env.push((key, value)),
            }
        }
    }
    let config = crate::config::read(&host.home).map_err(|error| error.to_string())?;
    let mut tokens_dirty = false;
    let memory_on = !borrowed && crate::memory::enabled(&config);
    let todo_on = !borrowed && crate::todo::enabled(&config);
    if let Some(agent) = host.state.agents.get_mut(agent_id) {
        for (enabled, field, env_key, ensure) in [
            (
                memory_on,
                "memoryToken",
                "ARIES_MEMORY_TOKEN",
                crate::memory::ensure_token as fn(&mut Value) -> String,
            ),
            (
                todo_on,
                "todoToken",
                "ARIES_TODO_TOKEN",
                crate::todo::ensure_token as fn(&mut Value) -> String,
            ),
            (
                borrowed,
                "folderToken",
                "ARIES_FOLDER_TOKEN",
                crate::borrow::ensure_token as fn(&mut Value) -> String,
            ),
        ] {
            if enabled {
                tokens_dirty |= agent[field].as_str().is_none_or(str::is_empty);
                set_env(&mut env, env_key, ensure(agent));
            }
        }
    }
    if tokens_dirty {
        let _ = host.persist();
    }
    let agent = host.state.agents.get(agent_id).ok_or("Unknown agent")?;
    let provider = text(agent, "provider")?;
    let settings = config["providers"][provider].clone();
    if settings["enabled"] == false {
        return Err("Provider is disabled".into());
    }
    let family = provider::family(provider, &settings).ok_or("Unknown provider")?;
    if borrowed && family != crate::borrow::FAMILY {
        return Err("This agent cannot be kept to another computer's folder".into());
    }
    let field = |key: &str| {
        agent[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let cwd = text(agent, "cwd")?.to_owned();
    if !borrowed {
        crate::skills::for_session(&host.home, family, &settings);
    }
    let can_orch = !borrowed
        && crate::orchestration::can_orchestrate_in(Some(&host.home), &host.state, agent_id);
    let can_message =
        !borrowed && crate::orchestration::can_message_in(Some(&host.home), &host.state, agent_id);
    let access_policy = crate::orchestration::access_policy_for(agent);
    let may_act = !borrowed && !matches!(access_policy, provider::AccessPolicy::ReadOnly);
    let computer = may_act
        .then(|| crate::computer::for_session(&host.home, &config))
        .flatten();
    let skydive = computer
        .as_ref()
        .and_then(|_| crate::computer::skydive_for_session(&host.home, &config));
    let mut plugins = if family == "claude" {
        crate::schedule::brought(host, agent)
    } else {
        Vec::new()
    };
    if family == "claude" {
        let orch_dir = if can_orch {
            crate::orchestration::ensure_claude_plugin(&host.home)
        } else if can_message {
            crate::orchestration::ensure_claude_messages_plugin(&host.home)
        } else {
            None
        };
        let dirs = [
            orch_dir,
            memory_on
                .then(|| crate::memory::ensure_claude_plugin(&host.home))
                .flatten(),
            todo_on
                .then(|| crate::todo::ensure_claude_plugin(&host.home))
                .flatten(),
            computer.as_deref().and_then(|driver| {
                crate::computer::ensure_claude_plugin(&host.home, driver, skydive.as_deref())
            }),
        ];
        plugins.extend(dirs.into_iter().flatten().map(|d| d.display().to_string()));
    }
    if computer.is_some() {
        for (name, value) in crate::computer::QUIET {
            set_env(&mut env, name, value.to_owned());
        }
    }
    let user_prompt = config["appendSystemPrompt"]
        .as_str()
        .filter(|_| !borrowed)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);
    let orch_hint = (family != "claude")
        .then(|| {
            crate::orchestration::system_prompt_hint(&host.home, &config, &host.state, agent_id)
        })
        .flatten();
    let worker_instructions = field("workerInstructions");
    let computer_hint = computer
        .is_some()
        .then(|| crate::computer::hint(skydive.is_some()));
    let folder_hint = borrowed.then(|| crate::borrow::hint(&cwd));
    let names: Vec<&str> = var_names.iter().map(String::as_str).collect();
    let vars_hint = crate::vars::hint(&names);
    let memory = memory_on
        .then(|| crate::memory::digest_for(&host.home, &config, &cwd, family))
        .flatten();
    let session_id = agent
        .pointer("/persistence/sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let active_subagents = session_id.as_ref().and_then(|_| {
        crate::orchestration::active_workers_compaction_summary(&host.state, agent_id)
    });
    let append_system_prompt = [
        user_prompt.as_deref(),
        orch_hint.as_deref(),
        computer_hint.as_deref(),
        folder_hint.as_deref(),
        vars_hint.as_deref(),
        memory.as_deref(),
        todo_on.then(crate::todo::prompt_hint),
        active_subagents.as_deref(),
        worker_instructions.as_deref(),
    ]
    .into_iter()
    .fold(None, |acc, part| {
        provider::join_instructions(acc.as_deref(), part)
    });
    let fork_from = session_id.is_none().then(|| field("forkFrom")).flatten();
    let fork_fallback_context = session_id
        .is_none()
        .then(|| field("forkFallbackContext"))
        .flatten();
    let orchestration = provider::OrchestrationPolicy {
        can_orchestrate: can_orch,
        can_message,
        aries_home: Some(host.home.clone()),
        memory: memory_on,
        todo: todo_on,
        borrowed,
    };
    let mut additional_directories = normalize_dirs(&agent["additionalDirectories"], &cwd);
    if let Some(board_shared) =
        crate::orchestration::board_shared_dir_if_exists(&host.home, &host.state, agent_id)
        && board_shared != cwd.trim_end_matches('/')
        && !additional_directories.iter().any(|d| d == &board_shared)
    {
        additional_directories.push(board_shared);
    }
    let experiments = Rc::new(crate::experiments::SessionExperiments {
        settings: crate::experiments::Experiments::for_agent(&config, agent, family).into(),
        ..Default::default()
    });
    let start = provider::Start {
        family,
        cwd: cwd.clone(),
        settings,
        session: session_id,
        model: field("model"),
        thinking: field("thinkingOptionId"),
        mode: provider::mode(family, agent["currentModeId"].as_str()),
        cost: agent
            .pointer("/lastUsage/totalCostUsd")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        env,
        plugins,
        record: Some(
            host.home
                .join("timelines")
                .join(format!("{agent_id}.jsonl")),
        ),
        append_system_prompt,
        additional_directories,
        features: feature_values_of(agent),
        fork_from,
        fork_fallback_context,
        access_policy,
        orchestration,
        computer: computer.filter(|_| family != "claude"),
        skydive: skydive.filter(|_| family != "claude"),
    };
    let generation = host.sessions.next_generation();
    let usage = if start.session.is_some() {
        &agent["lastUsage"]
    } else {
        &Value::Null
    };
    let (shared, agent) = (shared.clone(), agent_id.to_owned());
    let outdated = host.models.track(provider, family, &start.settings);
    let home = host.home.clone();
    let extra_env = async move {
        if references.is_empty() {
            return Vec::new();
        }
        let (values, failed) = crate::vars::resolve(Some(home.as_path()), &references).await;
        for (name, why) in failed {
            eprintln!("Environment variable {name} not set from 1Password: {why}");
        }
        values
    };
    let (commands, task) = provider::start(
        start,
        experiments.clone(),
        extra_env,
        outdated,
        provider::compaction::track(
            usage,
            Box::new(move |event| handle_event(&shared, &agent, generation, event)),
        ),
    );
    host.sessions.live.insert(
        agent_id.to_owned(),
        LiveSession {
            experiments,
            commands: commands.clone(),
            session_commands: None,
            task,
            generation,
        },
    );
    host.sessions.behind.remove(agent_id);
    Ok(commands)
}

fn peer_session(
    shared: &Shared,
    host: &mut Host,
    agent_id: &str,
    peer: crate::peers::Peer,
) -> UnboundedSender<Command> {
    let agent = &host.state.agents[agent_id];
    let field = |key: &str| {
        agent[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let start = crate::peers::Start {
        peer,
        worker: agent_id.to_owned(),
        cwd: field("cwd").unwrap_or_default(),
        record: agent["agentHost"].clone(),
        model: field("model"),
        thinking: field("thinkingOptionId"),
        mode: provider::mode(crate::peers::FAMILY, agent["currentModeId"].as_str()),
        intro: field("workerInstructions"),
    };
    let generation = host.sessions.next_generation();
    let (heard, agent) = (shared.clone(), agent_id.to_owned());
    let commands = crate::peers::start(
        shared,
        start,
        Box::new(move |event| handle_event(&heard, &agent, generation, event)),
    );
    host.sessions.live.insert(
        agent_id.to_owned(),
        LiveSession {
            experiments: Rc::default(),
            commands: commands.clone(),
            session_commands: None,
            task: tokio::task::spawn_local(async {}),
            generation,
        },
    );
    host.sessions.behind.remove(agent_id);
    commands
}
