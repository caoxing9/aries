use super::{
    Process, Start,
    acp::{
        engine::{AcpCtx, AcpHooks},
        open::{AcpCapabilities, available_modes},
        wire::{initial_prompt_prefix, initialize_params, resume_fallback_prompt_prefix},
    },
};
use serde_json::{Value, json};
use std::{io, path::PathBuf, time::Duration};

pub(crate) fn folder(settings: &Value) -> Option<PathBuf> {
    let named = settings
        .pointer("/env/GEMINI_CLI_HOME")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("GEMINI_CLI_HOME").map(PathBuf::from));
    Some(match named {
        Some(home) => home.join(".gemini"),
        None => PathBuf::from(std::env::var_os("HOME")?).join(".gemini"),
    })
}

fn with_agents_md(mut existing: Value) -> Option<Value> {
    const AGENTS: &str = "AGENTS.md";
    let files = match &existing["context"]["fileName"] {
        Value::Null => vec![json!(AGENTS), json!("GEMINI.md")],
        Value::String(name) if name == AGENTS => return None,
        Value::String(name) => vec![json!(AGENTS), json!(name)],
        Value::Array(names) if names.iter().any(|name| name == AGENTS) => return None,
        Value::Array(names) => std::iter::once(json!(AGENTS))
            .chain(names.iter().cloned())
            .collect(),
        _ => return None,
    };
    if !existing.is_object() {
        existing = json!({});
    }
    if !existing["context"].is_object() {
        existing["context"] = json!({});
    }
    existing["context"]["fileName"] = json!(files);
    Some(existing)
}

fn system_defaults(settings: &Value, env: &[(&str, &str)]) -> Option<PathBuf> {
    let named = |name: &str| {
        env.iter()
            .find(|(own, _)| *own == name)
            .map(|(_, value)| value.to_string())
            .or_else(|| {
                settings
                    .pointer(&format!("/env/{name}"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| std::env::var(name).ok())
            .filter(|value| !value.is_empty())
    };
    if named("GEMINI_CLI_SYSTEM_DEFAULTS_PATH").is_some() {
        return None;
    }
    let system = named("GEMINI_CLI_SYSTEM_SETTINGS_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(if cfg!(target_os = "macos") {
                "/Library/Application Support/GeminiCli/settings.json"
            } else if cfg!(windows) {
                "C:\\ProgramData\\gemini-cli\\settings.json"
            } else {
                "/etc/gemini-cli/settings.json"
            })
        });
    let existing = system
        .parent()
        .and_then(|dir| std::fs::read_to_string(dir.join("system-defaults.json")).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(json!({}));
    let defaults = with_agents_md(existing)?;
    let path = std::env::temp_dir()
        .join("aries")
        .join("gemini-system-defaults.json");
    std::fs::create_dir_all(path.parent()?).ok()?;
    std::fs::write(&path, defaults.to_string()).ok()?;
    Some(path)
}

fn dotenv(text: &str) -> Vec<(String, String)> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (name, value) = line.split_once('=')?;
            let name = name.trim();
            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
                .unwrap_or(value);
            (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
                .then(|| (name.to_owned(), value.to_owned()))
        })
        .collect()
}

fn sign_in(settings: &Value, env: &[(String, String)]) -> Option<String> {
    let chosen = folder(settings)
        .and_then(|dir| std::fs::read(dir.join("settings.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|kept| {
            kept.pointer("/security/auth/selectedType")
                .or_else(|| kept.get("selectedAuthType"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    chosen.or_else(|| {
        let has = |name: &str| {
            env.iter()
                .any(|(key, value)| key == name && !value.is_empty())
                || std::env::var(name).is_ok_and(|value| !value.is_empty())
        };
        if has("GEMINI_API_KEY") {
            Some("gemini-api-key".to_owned())
        } else if has("GOOGLE_API_KEY") || has("GOOGLE_CLOUD_PROJECT") {
            Some("vertex-ai".to_owned())
        } else {
            None
        }
    })
}

fn spawn(start: &Start) -> io::Result<(Process, Option<String>)> {
    let settings = &start.settings;
    let mut args = vec!["--acp".to_owned()];
    if let Some(model) = start.model.clone().filter(|model| !model.is_empty()) {
        args.extend(["--model".to_owned(), model]);
    }
    let kept = folder(settings)
        .and_then(|dir| std::fs::read_to_string(dir.join(".env")).ok())
        .map(|text| dotenv(&text))
        .unwrap_or_default();
    let given: Vec<(String, String)> = kept
        .into_iter()
        .filter(|(name, _)| std::env::var_os(name).is_none())
        .filter(|(name, _)| !start.env.iter().any(|(own, _)| own == name))
        .collect();
    let way = sign_in(settings, &given);
    let mut env: Vec<_> = given
        .iter()
        .chain(start.env.iter())
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    let defaults = system_defaults(settings, &env);
    let defaults = defaults.as_deref().and_then(|path| path.to_str());
    if let Some(path) = defaults {
        env.push(("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", path));
    }
    let process = Process::spawn("gemini", settings, &start.cwd, &args, &env)?;
    Ok((process, way))
}

pub(super) struct GeminiHooks;

impl GeminiHooks {
    pub(super) fn new() -> Self {
        Self
    }
}

impl AcpHooks for GeminiHooks {
    type AskExtra = ();
    const CLI_NAME: &'static str = "Gemini CLI";

    async fn open(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()> {
        let (process, way) = spawn(ctx.start)?;
        ctx.rpc.attach(process);
        let cwd = ctx.start.cwd.clone();
        let wanted = ctx.session.clone();
        let opening = async {
            let started = ctx
                .call_acp("initialize", initialize_params(None), Self::CLI_NAME)
                .await?
                .map_err(|error| io::Error::other(error.message))?;
            let caps = AcpCapabilities::from_initialize(&started);
            let extra_dirs = if caps.additional_dirs {
                super::resolved_extra_dirs(ctx.start)
            } else {
                Vec::new()
            };
            let with_dirs = |mut params: Value| -> Value {
                if !extra_dirs.is_empty() {
                    params["additionalDirectories"] = json!(extra_dirs);
                }
                params
            };
            let has_fallback_context = ctx.start.fork_fallback_context.is_some();
            let gemini_prefix = initial_prompt_prefix(ctx.start);
            let mcp_servers = super::acp_orch_mcp_servers(ctx.start);
            let mut signed = false;
            loop {
                let opened = match wanted.as_deref().filter(|_| caps.load_session) {
                    Some(session) => {
                        let loaded = ctx
                            .call_acp(
                                "session/load",
                                with_dirs(
                                    json!({"sessionId":session,"cwd":cwd,"mcpServers":mcp_servers}),
                                ),
                                Self::CLI_NAME,
                            )
                            .await?;
                        match loaded {
                            Ok(result) => Ok((session.to_owned(), result, None, None)),
                            Err(error) if error.code != -32000 => {
                                eprintln!(
                                    "gemini: session {session} could not be loaded ({}): a new one",
                                    error.message
                                );
                                let earlier = super::earlier_conversation_handoff(
                                    ctx.start.record.as_deref(),
                                    60_000,
                                );
                                let resume_prefix =
                                    resume_fallback_prompt_prefix(ctx.start, earlier.as_deref());
                                ctx.call_acp(
                                    "session/new",
                                    with_dirs(json!({"cwd":cwd,"mcpServers":mcp_servers})),
                                    Self::CLI_NAME,
                                )
                                .await?
                                .map(|result| {
                                    (
                                        result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                        result,
                                        None,
                                        resume_prefix,
                                    )
                                })
                            }
                            Err(error) => Err(error),
                        }
                    }
                    None => {
                        if let Some(parent) = ctx.start.fork_from.clone().filter(|_| caps.fork) {
                            match ctx
                                .call_acp(
                                    "session/fork",
                                    with_dirs(json!({"sessionId":parent,"cwd":cwd,"mcpServers":mcp_servers})),
                                    Self::CLI_NAME,
                                )
                                .await?
                            {
                                Ok(result) => Ok((
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    Some("fork"),
                                    None,
                                )),
                                Err(error) if error.code != -32000 => {
                                    eprintln!(
                                        "gemini: session/fork from {parent} failed ({}); falling back to portable context",
                                        error.message
                                    );
                                    let mode = has_fallback_context.then_some("brief");
                                    ctx.call_acp(
                                        "session/new",
                                        with_dirs(json!({"cwd":cwd,"mcpServers":mcp_servers})),
                                        Self::CLI_NAME,
                                    )
                                    .await?
                                    .map(|result| {
                                        (
                                            result["sessionId"]
                                                .as_str()
                                                .unwrap_or_default()
                                                .to_owned(),
                                            result,
                                            mode,
                                            gemini_prefix.clone(),
                                        )
                                    })
                                }
                                Err(error) => Err(error),
                            }
                        } else {
                            let mode = has_fallback_context.then_some("brief");
                            ctx.call_acp(
                                "session/new",
                                with_dirs(json!({"cwd":cwd,"mcpServers":mcp_servers})),
                                Self::CLI_NAME,
                            )
                            .await?
                            .map(|result| {
                                (
                                    result["sessionId"].as_str().unwrap_or_default().to_owned(),
                                    result,
                                    mode,
                                    gemini_prefix.clone(),
                                )
                            })
                        }
                    }
                };
                match opened {
                    Ok(opened) => return Ok(opened),
                    Err(error)
                        if error.code == -32000 && !signed && !caps.auth_methods.is_empty() =>
                    {
                        signed = true;
                        let method = way
                            .clone()
                            .filter(|way| caps.auth_methods.contains(way))
                            .unwrap_or_else(|| caps.auth_methods[0].clone());
                        ctx.call_acp("authenticate", json!({"methodId":method}), Self::CLI_NAME)
                            .await?
                            .map_err(|error| io::Error::other(error.message))?;
                    }
                    Err(error) => return Err(io::Error::other(error.message)),
                }
            }
        };
        let (session, opened, context_mode, pending_prefix) =
            tokio::time::timeout(Duration::from_secs(60), opening)
                .await
                .map_err(|_| io::Error::other("Gemini CLI did not start in time"))??;
        if session.is_empty() {
            return Err(io::Error::other("Gemini CLI opened no session"));
        }
        ctx.finalize_session(
            session,
            context_mode,
            pending_prefix,
            available_modes(&opened),
        );
        let current = opened["modes"]["currentModeId"]
            .as_str()
            .unwrap_or_default();
        let mode = ctx.start.mode.clone();
        if !mode.is_empty() && current != mode {
            ctx.set_mode_if_supported(&mode).await?;
        }
        Ok(())
    }

    fn restart_on_model_change(&self) -> bool {
        true
    }

    fn on_thought(&mut self, text: &str, ctx: &mut AcpCtx<'_>) -> bool {
        if !text.starts_with("[Retry ") {
            return false;
        }
        ctx.core.retries = ctx.core.retries.saturating_add(1);
        let (header, why) = text
            .strip_prefix("[Retry ")
            .and_then(|rest| rest.split_once("] "))
            .unwrap_or(("", text));
        let (attempt, max) = header
            .split_once('/')
            .and_then(|(a, b)| Some((a.trim().parse::<u32>().ok()?, b.trim().parse::<u32>().ok()?)))
            .unwrap_or((ctx.core.retries, 0));
        ctx.core.item(
            ctx.emit,
            super::retry_item(attempt, max, None, why, 0, "gemini", false),
        );
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agents_md_is_added_to_what_gemini_reads_unless_it_is_there() {
        assert_eq!(
            with_agents_md(json!({})),
            Some(json!({"context":{"fileName":["AGENTS.md","GEMINI.md"]}}))
        );
        assert_eq!(
            with_agents_md(json!({"ui":{"theme":"x"},"context":{"fileName":"RULES.md"}})),
            Some(json!({"ui":{"theme":"x"},"context":{"fileName":["AGENTS.md","RULES.md"]}}))
        );
        assert_eq!(
            with_agents_md(json!({"context":{"fileName":["GEMINI.md","AGENTS.md"]}})),
            None
        );
        assert_eq!(
            with_agents_md(json!({"context":{"fileName":"AGENTS.md"}})),
            None
        );
    }

    #[test]
    fn a_dotenv_file_is_its_variables() {
        let text = "# keys\nGEMINI_API_KEY=\"k-1\"\nexport GOOGLE_GEMINI_BASE_URL=https://g.example\n\nbad line\nEMPTY=\n";
        assert_eq!(
            dotenv(text),
            [
                ("GEMINI_API_KEY".into(), "k-1".into()),
                ("GOOGLE_GEMINI_BASE_URL".into(), "https://g.example".into()),
                ("EMPTY".into(), String::new()),
            ]
        );
    }
}
