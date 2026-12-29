//! Grok Build exposes ACP on the local `grok acp` command (not in its
//! help): the stable channel's from 1.0.100 on, and every unified 2.x.
//!
//! Its sign-in is the CLI's own, kept in its own folder (`GROK_HOME`):
//! Aries asks the CLI how it is signed in (`grok models`), starts its
//! sign-in with a code (`grok login --device-auth`) and its sign-out
//! (`grok logout`), and never reads or passes on its credentials.

use super::{
    AccessPolicy, Event, FailureKind, Outcome, Process, Start,
    acp::{
        engine::{AcpAsk, AcpCtx, AcpHooks, Sent, ToolAction},
        open::{AcpCapabilities, apply_config_options, available_modes},
        wire::{config_option, config_option_values, content_text, status},
    },
    runtime::{
        catalog::ProfileModelCache,
        rpc::{RpcClient, RpcError},
    },
    tool,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines},
    process::{ChildStderr, ChildStdout, Command},
};

pub(super) const DEFAULT_MODEL: &str = "default";
pub(super) const SIGN_IN: &str = "Sign in on the host with `grok login`, then try again";
const ACP_SINCE: [u64; 3] = [1, 0, 100];
pub(crate) const UPDATE: &str =
    "Aries requires Grok Build 1.0.100 or later on the host: update it with `grok update`";

thread_local! {
    static CACHE: ProfileModelCache =
        const { ProfileModelCache::new("grok", ".aries/providers/grok/models.json") };
}

pub(crate) fn profile(settings: &Value) -> String {
    CACHE.with(|cache| cache.profile(settings))
}

pub fn models(settings: &Value) -> Vec<Value> {
    CACHE
        .with(|cache| cache.get(settings))
        .unwrap_or_else(|| vec![json!({"id":DEFAULT_MODEL,"label":"CLI default","isDefault":true})])
}

/// Whether a model Grok Build lists is one its subscription's weekly
/// usage covers: its own Grok models, Cursor's Composer and Auto. The
/// rest of what it lists (Claude, GPT, Gemini…) needs credits bought on
/// top, and a turn on one fails ("not included in your weekly usage"),
/// so they are not offered.
fn included(id: &str) -> bool {
    id == DEFAULT_MODEL || id.starts_with("grok-") || id.starts_with("composer-")
}

pub(crate) fn initialize() -> Value {
    json!({"protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"session":{"compaction":{}}},
        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}})
}

pub(super) async fn spawn(
    settings: &Value,
    cwd: &str,
    env: &[(&str, &str)],
) -> io::Result<Process> {
    let executable = installed(settings)?;
    check(&executable, settings).await?;
    Process::spawn("grok", settings, cwd, &["acp".to_owned()], env)
}

fn installed(settings: &Value) -> io::Result<PathBuf> {
    super::executable("grok", settings)
        .ok_or_else(|| io::Error::other("Grok Build is not installed on this host"))
}

/// The provider's own variables (its `GROK_HOME`, a key), for the CLI.
fn variables(settings: &Value) -> impl Iterator<Item = (&String, &str)> {
    settings["env"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some((key, value.as_str()?)))
}

/// The CLI at `program` asked `args` with the provider's variables, from
/// the home folder (not the service's), with nothing to read.
fn asked(program: &Path, settings: &Value, args: &[&str]) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .envs(variables(settings))
        .current_dir(std::env::var_os("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from))
        .stdin(Stdio::null())
        .kill_on_drop(true);
    command
}

/// Whether the Grok Build at `program` is one Aries runs
/// (`supported_version`), before anything else is asked of it.
pub(crate) async fn check(program: &Path, settings: &Value) -> io::Result<()> {
    let version = tokio::time::timeout(
        Duration::from_secs(5),
        asked(program, settings, &["--version"]).output(),
    )
    .await
    .map_err(|_| io::Error::other("Grok Build did not report its version in time"))??;
    if version.status.success() && supported_version(&String::from_utf8_lossy(&version.stdout)) {
        Ok(())
    } else {
        Err(io::Error::other(UPDATE))
    }
}

/// `grok 1.0.100 (a43f92cc35ed) [stable]`, `grok 2.0.9 (…) [unified]` or
/// `2.1.0`: from [`ACP_SINCE`] on. Not a dated build (`2026.12.02-…`), which
/// is another CLI's.
fn supported_version(output: &str) -> bool {
    let mut words = output.split_whitespace();
    let version = match words.next() {
        Some("grok") => words.next(),
        first => first,
    };
    let Some(numbers) = version
        .map(|version| version.trim_start_matches('v'))
        .and_then(|version| version.split(['-', '+']).next())
        .map(|version| {
            version
                .split('.')
                .map(str::parse::<u64>)
                .collect::<Result<Vec<_>, _>>()
        })
        .and_then(Result::ok)
        .filter(|numbers| (1..=3).contains(&numbers.len()))
    else {
        return false;
    };
    let mut version = [0; 3];
    version[..numbers.len()].copy_from_slice(&numbers);
    version[0] < 100 && version >= ACP_SINCE
}

/// Grok Build's permission mode for an Aries mode: its name and the
/// `yoloMode` and `autoMode` of its sessions.
pub(super) fn permissions(mode: &str) -> (&'static str, bool, bool) {
    match mode {
        "bypassPermissions" => ("always-approve", true, false),
        "auto" => ("auto", false, true),
        _ => ("ask", false, false),
    }
}

/// What a session opened for `mode` says of its permissions, in its `_meta`.
pub(super) fn session_meta(client: &str, mode: &str) -> Value {
    let (_, yolo, auto) = permissions(mode);
    json!({"clientIdentifier":client,"yoloMode":yolo,"autoMode":auto})
}

/// The notification that changes the permission mode of the sessions of
/// `client` while they run.
pub(super) fn permissions_changed(client: &str, mode: &str) -> Value {
    let (name, yolo, auto) = permissions(mode);
    json!({"jsonrpc":"2.0","method":"_x.ai/yolo_mode_changed",
        "params":{"clientIdentifier":client,"permission_mode":name,"yolo_mode":yolo,"auto_mode":auto}})
}

/// A plan as Grok Build gives it to approve, without the front matter
/// (its name, overview and todos) that heads it.
pub(super) fn plan_text(content: &str) -> String {
    let body = content
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---\n"))
        .map_or(content, |(_, body)| body);
    body.trim().to_owned()
}

/// The session mode of Grok Build an Aries mode is.
pub(super) fn session_mode(mode: &str) -> &'static str {
    if mode == "plan" { "plan" } else { "default" }
}

/// The context window of `model`, as the session's model list says.
pub(super) fn context_window(session: &Value, model: Option<&str>) -> Option<u64> {
    let models = &session["models"];
    let model = model
        .filter(|model| !model.is_empty())
        .or_else(|| models["currentModelId"].as_str())?;
    models["availableModels"]
        .as_array()?
        .iter()
        .find(|entry| entry["modelId"] == model)?["_meta"]["totalContextTokens"]
        .as_u64()
}

/// Whether a call is Grok Build's own bookkeeping, not shown as a row: its
/// todo list (shown as the plan it updates) and its search for tools.
pub(super) fn hidden(call: &Value) -> bool {
    matches!(
        call["_meta"]["x.ai/tool"]["name"].as_str(),
        Some("todo_write" | "search_tool")
    ) || call["rawInput"]["variant"] == "TodoWrite"
}

/// A call as Grok Build gives it, made ready for a row: its title without
/// the code marks around its target, and no words while it runs that are
/// only its description said again as output.
pub(super) fn tidy(call: &Value) -> Value {
    let mut call = call.clone();
    if let Some(title) = call["title"].as_str() {
        call["title"] = json!(title.replace('`', ""));
    }
    // Its listing and finding of files: searches, by what they look for.
    if matches!(
        call["_meta"]["x.ai/tool"]["name"].as_str(),
        Some("glob" | "list_dir")
    ) && call["kind"] != "search"
    {
        call["kind"] = json!("search");
        let input = &call["rawInput"];
        if input["pattern"].is_null() && input["query"].is_null() {
            let target = input["glob_pattern"]
                .as_str()
                .or_else(|| input["target_directory"].as_str())
                .map(str::to_owned);
            if let Some(target) = target {
                call["rawInput"]["pattern"] = json!(target);
            }
        }
    }
    let description = call["rawInput"]["description"].as_str().map(str::to_owned);
    if call["kind"] == "execute"
        && !matches!(call["status"].as_str(), Some("completed" | "failed"))
        && let Some(description) = description
        && let Some(content) = call["content"].as_array()
        && content
            .iter()
            .all(|block| block["content"]["text"].as_str() == Some(description.as_str()))
    {
        call["content"] = json!([]);
    }
    call
}

pub(super) fn remember(settings: &Value, session: &Value, refresh: bool) -> bool {
    let Some(model) = config_option(session, "model") else {
        return false;
    };
    let effort = config_option(session, "thought_level");
    let mut list: Vec<_> = config_option_values(model)
        .filter_map(|entry| {
            let id = entry["value"].as_str()?;
            let current = model["currentValue"] == id;
            if !current && !included(id) {
                return None;
            }
            let thinking: Vec<_> = effort
                .filter(|_| current)
                .into_iter()
                .flat_map(config_option_values)
                .filter_map(|choice| {
                    let id = choice["value"].as_str()?;
                    Some(json!({"id":id,"label":choice["name"].as_str().unwrap_or(id),"description":choice["description"]}))
                })
                .collect();
            Some(json!({"id":id,"label":entry["name"].as_str().unwrap_or(id),
                "description":entry["description"],"isDefault":current,
                "thinkingOptions":thinking,"defaultThinkingOptionId":effort.filter(|_| current).and_then(|option| option["currentValue"].as_str())}))
        })
        .collect();
    if list.is_empty() {
        return false;
    }
    CACHE.with(|cache| {
        cache.update(settings, |previous| {
            if let Some(previous) = previous {
                let default = previous.iter().find(|model| model["isDefault"] == true);
                let keep_default = !refresh
                    && default.is_some_and(|default| {
                        list.iter().any(|model| model["id"] == default["id"])
                    });
                for current in &mut list {
                    if keep_default {
                        current["isDefault"] =
                            json!(default.is_some_and(|model| model["id"] == current["id"]));
                    }
                    if model["currentValue"] != current["id"]
                        && let Some(known) =
                            previous.iter().find(|known| known["id"] == current["id"])
                    {
                        current["thinkingOptions"] = known["thinkingOptions"].clone();
                        current["defaultThinkingOptionId"] =
                            known["defaultThinkingOptionId"].clone();
                    }
                }
            }
            Some(list)
        })
    })
}

fn map_rpc_error(error: RpcError) -> io::Error {
    if error.code == -32000 {
        io::Error::other(SIGN_IN)
    } else {
        io::Error::other(error.message)
    }
}

fn attach_grok_rules(
    params: &mut Value,
    append_system_prompt: Option<&str>,
    fallback_context: Option<&str>,
) {
    if let Some(rules) = super::join_instructions(append_system_prompt, fallback_context) {
        params["_meta"]["rules"] = json!(rules);
    }
}

fn grok_load_params(mut params: Value, session: &str, start: &Start) -> Value {
    params["sessionId"] = json!(session);
    attach_grok_rules(&mut params, start.append_system_prompt.as_deref(), None);
    params
}

fn grok_new_params(mut params: Value, start: &Start) -> Value {
    attach_grok_rules(
        &mut params,
        start.append_system_prompt.as_deref(),
        start.fork_fallback_context.as_deref(),
    );
    params
}

pub(super) enum GrokAsk {
    Plan,
    Question { questions: Vec<String> },
}

pub(super) struct GrokHooks {
    options: Value,
    client: String,
    mode: String,
}

impl GrokHooks {
    pub(super) fn new() -> Self {
        Self {
            options: Value::Null,
            client: format!("aries:{}", crate::state::id()),
            mode: String::new(),
        }
    }

    async fn rpc_call(ctx: &mut AcpCtx<'_>, method: &str, params: Value) -> io::Result<Value> {
        ctx.call_acp(method, params, Self::CLI_NAME)
            .await?
            .map_err(map_rpc_error)
    }

    fn publish_models(options: &Value, ctx: &mut AcpCtx<'_>) {
        ctx.publish_models(|settings| remember(settings, options, false));
    }

    async fn set_grok_mode(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()> {
        let wanted = session_mode(&ctx.start.mode);
        if ctx.session.is_none()
            || self.mode == wanted
            || !ctx.modes.iter().any(|mode| mode == wanted)
        {
            return Ok(());
        }
        self.mode = wanted.to_owned();
        let params = json!({"sessionId":ctx.session,"modeId":wanted});
        ctx.rpc
            .request("session/set_mode", params, Sent::Other)
            .await
            .map(drop)
    }

    fn ask_question(
        request: &Value,
        params: &Value,
        ctx: &mut AcpCtx<'_>,
        asks: &mut HashMap<String, AcpAsk<GrokAsk>>,
    ) {
        let asked: Vec<&Value> = params["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .collect();
        let questions: Vec<Value> = asked
            .iter()
            .map(|question| {
                let text = question["question"].as_str().unwrap_or_default();
                json!({"id":text,"header":text,"question":text,
                    "options":question["options"].as_array().cloned().unwrap_or_default(),
                    "multiSelect":question["multiSelect"] == true})
            })
            .collect();
        let texts: Vec<String> = asked
            .iter()
            .filter_map(|question| question["question"].as_str().map(str::to_owned))
            .collect();
        let id = crate::state::id();
        let mut payload = json!({"id":id,"provider":"grok","name":"AskUserQuestion","kind":"question",
            "title":"Question","input":{"questions":questions},"detail":Value::Null,"actions":[]});
        let planning = params["mode"] == "plan" || ctx.start.mode == "plan";
        if !planning {
            payload["autoResolveAt"] = json!(super::auto_resolve_at());
        }
        (ctx.emit)(Event::Asked(payload));
        asks.insert(
            id,
            AcpAsk::Custom {
                request: request.clone(),
                extra: GrokAsk::Question { questions: texts },
            },
        );
    }
}

impl AcpHooks for GrokHooks {
    type AskExtra = GrokAsk;
    const CLI_NAME: &'static str = "Grok Build";

    async fn open(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()> {
        let env: Vec<_> = ctx
            .start
            .env
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        let mut settings = ctx.start.settings.clone();
        if let Some(enabled) = ctx.experiments.settings.get().background_compaction {
            settings["env"]["GROK_TWO_PASS_COMPACTION"] = json!(enabled.to_string());
        }
        ctx.rpc
            .attach(spawn(&settings, &ctx.start.cwd, &env).await?);
        let cwd = ctx.start.cwd.clone();
        let client = self.client.clone();
        let opening = async {
            let initialized = Self::rpc_call(ctx, "initialize", initialize()).await?;
            let caps = AcpCapabilities::from_initialize(&initialized);
            let mcp_servers = super::acp_orch_mcp_servers(ctx.start);
            let params = json!({"cwd":cwd,"mcpServers":mcp_servers,
                "_meta":session_meta(&client, &ctx.start.mode)});
            let (session, opened, context_mode) = if let Some(session) = ctx.session.clone() {
                if !caps.load_session {
                    return Err(io::Error::other(
                        "This Grok Build CLI cannot reload the conversation",
                    ));
                }
                let load_params = grok_load_params(params, &session, ctx.start);
                let opened = Self::rpc_call(ctx, "session/load", load_params).await?;
                (session, opened, None)
            } else if let Some(parent) = ctx.start.fork_from.clone().filter(|_| caps.fork) {
                let mut fork_params = params.clone();
                fork_params["sessionId"] = json!(parent);
                match Self::rpc_call(ctx, "session/fork", fork_params).await {
                    Ok(opened) => {
                        let session = opened["sessionId"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| io::Error::other("Grok Build opened no session"))?;
                        (session.to_owned(), opened, Some("fork"))
                    }
                    Err(error) => {
                        eprintln!(
                            "grok: session/fork from {parent} failed ({error}); falling back to portable context"
                        );
                        let has_brief = ctx.start.fork_fallback_context.is_some();
                        let new_params = grok_new_params(params, ctx.start);
                        let opened = Self::rpc_call(ctx, "session/new", new_params).await?;
                        let session = opened["sessionId"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| io::Error::other("Grok Build opened no session"))?;
                        (session.to_owned(), opened, has_brief.then_some("brief"))
                    }
                }
            } else {
                let has_brief = ctx.start.fork_fallback_context.is_some();
                let new_params = grok_new_params(params, ctx.start);
                let opened = Self::rpc_call(ctx, "session/new", new_params).await?;
                let session = opened["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| io::Error::other("Grok Build opened no session"))?;
                (session.to_owned(), opened, has_brief.then_some("brief"))
            };
            Ok::<_, io::Error>((session, opened, context_mode))
        };
        let (session, opened, context_mode) =
            tokio::time::timeout(Duration::from_secs(45), opening)
                .await
                .map_err(|_| io::Error::other("Grok Build did not start in time"))??;
        self.options = opened;
        let modes = available_modes(&self.options);
        ctx.finalize_session(session, context_mode, None, modes);
        self.mode = self.options["modes"]["currentModeId"]
            .as_str()
            .unwrap_or("default")
            .to_owned();
        Self::publish_models(&self.options, ctx);
        self.set_grok_mode(ctx).await
    }

    fn on_close(&mut self) {
        self.options = Value::Null;
    }

    async fn before_prompt(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()> {
        tokio::time::timeout(
            Duration::from_secs(20),
            apply_config_options(
                ctx,
                &mut self.options,
                DEFAULT_MODEL,
                Self::CLI_NAME,
                map_rpc_error,
                Self::publish_models,
            ),
        )
        .await
        .map_err(|_| {
            io::Error::other(format!(
                "{} did not apply session settings in time",
                Self::CLI_NAME
            ))
        })?
    }

    async fn on_mode(&mut self, mode: &str, ctx: &mut AcpCtx<'_>) -> io::Result<bool> {
        ctx.rpc
            .send(&permissions_changed(&self.client, mode))
            .await?;
        self.set_grok_mode(ctx).await?;
        Ok(true)
    }

    async fn on_server_request(
        &mut self,
        method: &str,
        request: &Value,
        params: &Value,
        ctx: &mut AcpCtx<'_>,
        asks: &mut HashMap<String, AcpAsk<Self::AskExtra>>,
    ) -> io::Result<bool> {
        if matches!(method, "_x.ai/exit_plan_mode" | "x.ai/exit_plan_mode") {
            if ctx.start.access_policy == AccessPolicy::ReadOnly {
                ctx.rpc
                    .respond(
                        request,
                        json!({
                            "outcome":"cancelled",
                            "feedback":"Read-only side/review session: reply directly with your findings in text instead of calling ExitPlanMode."
                        }),
                    )
                    .await?;
                return Ok(true);
            }
            let plan = plan_text(params["planContent"].as_str().unwrap_or_default());
            let asked = crate::state::id();
            (ctx.emit)(Event::Asked(
                json!({"id":asked,"provider":"grok","name":"ExitPlanMode",
                "kind":"plan","title":"Plan","input":{"plan":plan},
                "detail":{"type":"plan","text":plan},
                "actions":[{"id":"reject","label":"Reject","behavior":"deny"},
                    {"id":"implement","label":"Implement","behavior":"allow"}]}),
            ));
            asks.insert(
                asked,
                AcpAsk::Custom {
                    request: request.clone(),
                    extra: GrokAsk::Plan,
                },
            );
            return Ok(true);
        }
        if matches!(method, "_x.ai/ask_user_question" | "x.ai/ask_user_question") {
            Self::ask_question(request, params, ctx, asks);
            return Ok(true);
        }
        Ok(false)
    }

    async fn on_answer_custom(
        &mut self,
        id: String,
        request: Value,
        extra: Self::AskExtra,
        response: &Value,
        ctx: &mut AcpCtx<'_>,
    ) -> io::Result<()> {
        let allowed = response["behavior"] == "allow";
        let result = match extra {
            GrokAsk::Question { questions } => {
                let given = &response["updatedInput"]["answers"];
                let mut answers = serde_json::Map::new();
                for question in questions.iter().filter(|_| allowed) {
                    if let Some(answer) = given[question].as_str().filter(|a| !a.trim().is_empty())
                    {
                        answers.insert(question.clone(), json!(answer));
                    }
                }
                if answers.is_empty() {
                    json!({"outcome":"cancelled"})
                } else {
                    json!({"outcome":"accepted","answers":answers})
                }
            }
            GrokAsk::Plan => {
                let mut result = json!({"outcome": if allowed { "approved" } else { "cancelled" }});
                if let Some(said) = response["message"]
                    .as_str()
                    .filter(|said| !allowed && !said.trim().is_empty())
                {
                    result["feedback"] = json!(said);
                }
                result
            }
        };
        (ctx.emit)(Event::Settled(id));
        ctx.rpc.respond(&request, result).await
    }

    fn tidy_permission_call(&self, call: Value) -> Value {
        tidy(&call)
    }

    fn handle_tool_update(
        &mut self,
        _kind: &str,
        id: &str,
        call: &Value,
        _ctx: &mut AcpCtx<'_>,
    ) -> ToolAction {
        if hidden(call) {
            return ToolAction::Skip;
        }
        if call["title"] == "CreatePlan" {
            let plan = plan_text(&content_text(call));
            return ToolAction::Emit(tool(
                id,
                "ExitPlanMode",
                status(call),
                json!({"type":"plan","text":plan}),
                None,
            ));
        }
        ToolAction::Row(tidy(call))
    }

    fn on_update(&mut self, kind: &str, update: &Value, ctx: &mut AcpCtx<'_>) -> bool {
        match kind {
            "config_option_update" => {
                self.options["configOptions"] = update["configOptions"].clone();
                Self::publish_models(&self.options, ctx);
                true
            }
            "session_info_update" => {
                if let Some(title) = update["title"].as_str().filter(|title| !title.is_empty()) {
                    (ctx.emit)(Event::Title(title.to_owned()));
                }
                true
            }
            "current_mode_update" => {
                let Some(mode) = update["currentModeId"].as_str() else {
                    return true;
                };
                self.mode = mode.to_owned();
                if ctx.start.access_policy == AccessPolicy::ReadOnly {
                    return true;
                }
                let shown = match (mode, ctx.start.mode.as_str()) {
                    ("plan", current) if current != "plan" => Some("plan"),
                    (other, "plan") if other != "plan" => Some("default"),
                    _ => None,
                };
                if let Some(shown) = shown {
                    ctx.start.sync_mode(shown);
                    (ctx.emit)(Event::Mode(shown.to_owned()));
                }
                true
            }
            _ => false,
        }
    }

    fn classify_prompt_error(&self, code: i64, error: &str) -> Outcome {
        if code == -32000 {
            Outcome::failed_with(FailureKind::Auth, error)
        } else {
            Outcome::failed(error)
        }
    }

    fn on_prompt_result(&mut self, message: &Value, ctx: &mut AcpCtx<'_>) {
        if let Some(used) = message["result"]["_meta"]["totalTokens"].as_u64() {
            let model = message["result"]["_meta"]["modelId"].as_str();
            let window = context_window(&self.options, model);
            (ctx.emit)(Event::Usage(
                json!({"contextWindowUsedTokens":used,"contextWindowMaxTokens":window}),
            ));
        }
    }

    async fn on_prompt_finished(
        &mut self,
        message: &Value,
        can_suggest: bool,
        ctx: &mut AcpCtx<'_>,
    ) -> io::Result<()> {
        if can_suggest && ctx.experiments.should_predict() {
            let generation = message["id"].as_u64().unwrap_or_default();
            let params = json!({"sessionId":ctx.session,"generation":generation});
            let _ = ctx
                .rpc
                .request("_x.ai/suggestPrompt", params, Sent::Suggestion(generation))
                .await;
        }
        Ok(())
    }
}

pub async fn refresh(settings: &Value, cwd: &str) -> io::Result<bool> {
    tokio::time::timeout(Duration::from_secs(25), async {
        let process = spawn(settings, cwd, &[]).await?;
        let mut rpc = RpcClient::new(process, "Grok Build");
        rpc.call_result("initialize", initialize())
            .await?
            .map_err(map_rpc_error)?;
        let opened = rpc
            .call_result("session/new", json!({"cwd":cwd,"mcpServers":[]}))
            .await?
            .map_err(map_rpc_error)?;
        if !rpc.process().is_some_and(Process::current)
            || !config_option(&opened, "model").is_some_and(|model| {
                config_option_values(model).any(|entry| entry["value"].is_string())
            })
        {
            return Err(io::Error::other(
                "Grok Build did not return a current model list",
            ));
        }
        Ok(remember(settings, &opened, true))
    })
    .await
    .map_err(|_| io::Error::other("Grok Build model discovery timed out"))?
}

// ------------------------------------------------------------------ Sign-in

/// How a Grok Build is signed in, as `grok models` says it first: with an
/// account (`grok.com`, or a team's sign-in), a key, or not at all.
#[derive(Debug, PartialEq)]
enum Sign {
    In(String),
    Out,
}

fn sign(said: &str) -> Option<Sign> {
    said.lines().map(str::trim).find_map(|line| {
        if let Some(with) = line.strip_prefix("You are logged in with ") {
            let with = with.trim_end_matches('.').trim();
            Some(Sign::In(
                if with.is_empty() { "grok.com" } else { with }.to_owned(),
            ))
        } else if line.starts_with("You are using XAI_API_KEY") {
            Some(Sign::In("xai-api-key".to_owned()))
        } else if line.starts_with("You are authenticated via deployment key") {
            Some(Sign::In("deployment-key".to_owned()))
        } else if line.starts_with("You are not authenticated")
            || line.starts_with("You are not logged in")
        {
            Some(Sign::Out)
        } else {
            None
        }
    })
}

/// What `grok models` says of the sign-in, when it ends cleanly: the text
/// of a CLI that failed is never read as an answer.
async fn signed(program: &Path, settings: &Value) -> Option<Sign> {
    let out = tokio::time::timeout(
        Duration::from_secs(15),
        asked(program, settings, &["models"]).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    sign(&String::from_utf8_lossy(&out.stdout))
        .or_else(|| sign(&String::from_utf8_lossy(&out.stderr)))
}

/// The sign-in of provider `name`, as its diagnostic's `Auth`: how the CLI
/// says it is signed in, its folder, and the plan its usage last named.
/// Its credentials are never read: when the CLI cannot say, only whether
/// their file is there.
pub(crate) async fn account(name: &str, settings: &Value) -> Option<Value> {
    let program = super::executable("grok", settings)?;
    check(&program, settings).await.ok()?;
    let mut said = signed(&program, settings).await;
    // A run that finds its token expired says it is signed out and then
    // renews it: asked again, it says how it is (as T3 Code asks).
    if said == Some(Sign::Out) {
        said = signed(&program, settings).await.or(said);
    }
    let mut account = match said {
        Some(Sign::In(method)) => {
            json!({"loggedIn":true,"authStatus":"authenticated","authMethod":method})
        }
        Some(Sign::Out) => json!({"loggedIn":false,"authStatus":"unauthenticated"}),
        None => {
            json!({"loggedIn":super::local_signed_in("grok", settings),"authStatus":"unknown"})
        }
    };
    let home = crate::models::kept(settings, "GROK_HOME", ".grok");
    account["configDirectory"] = json!(home.display().to_string());
    if let Some(plan) = crate::agent_usage::cached(name)
        .and_then(|usage| usage["planLabel"].as_str().map(str::to_owned))
    {
        account["planTier"] = json!(plan);
    }
    Some(account)
}

/// What a CLI writes on both its streams, line by line as it comes, as a
/// person reads it: without colours, and only the last of a line written
/// over itself.
struct Said {
    out: Option<Lines<BufReader<ChildStdout>>>,
    err: Option<Lines<BufReader<ChildStderr>>>,
}

impl Said {
    async fn next(&mut self) -> Option<String> {
        loop {
            let (line, from_out) = match (self.out.as_mut(), self.err.as_mut()) {
                (None, None) => return None,
                (Some(out), None) => (out.next_line().await, true),
                (None, Some(err)) => (err.next_line().await, false),
                (Some(out), Some(err)) => tokio::select! {
                    line = out.next_line() => (line, true),
                    line = err.next_line() => (line, false),
                },
            };
            match line {
                Ok(Some(line)) => return Some(plain(&line)),
                _ if from_out => self.out = None,
                _ => self.err = None,
            }
        }
    }
}

fn plain(line: &str) -> String {
    let line = line.rsplit('\r').next().unwrap_or(line);
    let mut text = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // A CSI sequence ends at its final byte, `@` to `~`.
            if chars.next() == Some('[') {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
        } else if !c.is_control() {
            text.push(c);
        }
    }
    text.trim().to_owned()
}

/// Whether `url` is xAI's page to sign in to Grok with a code on
/// (`https://accounts.x.ai/oauth2/device…`). No other site's address is
/// ever shown or opened, so output that changed or was forged cannot send
/// a person anywhere else (as Lody checks it).
fn trusted(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if url.len() > 2048 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host = rest[..end].to_ascii_lowercase();
    let path = &rest[end..];
    !host.contains(['@', ':'])
        && (host == "x.ai" || host.ends_with(".x.ai"))
        && (path.starts_with("/oauth2/device") || path.starts_with("/device"))
}

/// A code `grok login` shows to confirm in the browser: `ABCD-EFGH`.
fn code(text: &str) -> Option<&str> {
    let mut parts = text.split('-');
    let ok = text.len() <= 24
        && text.contains('-')
        && parts.all(|part| {
            (4..=8).contains(&part.len())
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
        });
    ok.then_some(text)
}

/// The code in a sign-in page's address (`…?user_code=ABCD-EFGH`).
fn code_in(url: &str) -> Option<String> {
    let query = url.split_once('?')?.1.split('#').next()?;
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix("user_code="))
        .and_then(code)
        .map(str::to_owned)
}

/// The page and code `grok login --device-auth` gives: as soon as the page
/// is known with its code. `Err` with the last it said when it ends first.
async fn prompt(said: &mut Said) -> Result<(String, Option<String>), String> {
    let mut page: Option<String> = None;
    let mut last = String::new();
    while let Some(line) = said.next().await {
        if line.is_empty() {
            continue;
        }
        if let Some(found) = &page {
            if let Some(shown) = code(&line) {
                return Ok((found.clone(), Some(shown.to_owned())));
            }
            if line.starts_with("Waiting for authorization") {
                return Ok((found.clone(), None));
            }
        } else {
            page = line
                .split_whitespace()
                .find(|word| trusted(word))
                .map(str::to_owned);
            if let Some(found) = &page
                && let Some(shown) = code_in(found)
            {
                return Ok((found.clone(), Some(shown)));
            }
        }
        last = line;
    }
    Err(if last.is_empty() || page.is_some() {
        "Grok Build stopped before it gave a page to sign in on".to_owned()
    } else {
        last
    })
}

/// Starts Grok Build's own sign-in with a code (`grok login --device-auth`,
/// in the provider's folder): the page to confirm it on, which works from
/// any device (`verificationUrl`, `userCode`). The CLI waits there for the
/// person and keeps what it is given in its own folder; the sign-in ends
/// with the future (dropped, the CLI ends and the sign-in with it).
pub async fn login(
    settings: &Value,
) -> io::Result<(
    Value,
    impl std::future::Future<Output = Result<(), String>> + use<>,
)> {
    let program = installed(settings)?;
    check(&program, settings).await?;
    // Another account's own folder: made for it, and for it alone.
    if let Some(home) = settings.pointer("/env/GROK_HOME").and_then(Value::as_str) {
        let mut folder = std::fs::DirBuilder::new();
        folder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
        folder.create(home)?;
    }
    let mut child = asked(&program, settings, &["login", "--device-auth"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut said = Said {
        out: child.stdout.take().map(|out| BufReader::new(out).lines()),
        err: child.stderr.take().map(|err| BufReader::new(err).lines()),
    };
    let (page, code) = tokio::time::timeout(Duration::from_secs(30), prompt(&mut said))
        .await
        .map_err(|_| {
            io::Error::other(
                "Grok Build gave no xAI page to sign in on: run `grok login` on the host instead",
            )
        })?
        .map_err(io::Error::other)?;
    let done = async move {
        let mut last = String::new();
        while let Some(line) = said.next().await {
            if !line.is_empty() {
                last = line;
            }
        }
        match child.wait().await {
            Ok(status) if status.success() => Ok(()),
            Ok(_) if !last.is_empty() && !last.starts_with("Waiting for authorization") => {
                Err(last)
            }
            Ok(_) => Err("The sign-in did not finish".to_owned()),
            Err(error) => Err(error.to_string()),
        }
    };
    Ok((json!({"verificationUrl":page,"userCode":code}), done))
}

/// Signs the Grok Build out by its own `grok logout`: its credentials leave
/// its folder.
pub async fn logout(settings: &Value) -> Result<(), String> {
    let program = installed(settings).map_err(|error| error.to_string())?;
    check(&program, settings)
        .await
        .map_err(|error| error.to_string())?;
    let out = tokio::time::timeout(
        Duration::from_secs(30),
        asked(&program, settings, &["logout"]).output(),
    )
    .await
    .map_err(|_| "Grok Build did not sign out in time".to_owned())?
    .map_err(|error| error.to_string())?;
    if out.status.success() {
        CACHE.with(|cache| cache.remove(settings));
        return Ok(());
    }
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Err(text
        .lines()
        .map(plain)
        .rfind(|line| !line.is_empty())
        .unwrap_or_else(|| "Grok Build could not sign out".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_only_a_grok_cli_whose_acp_command_is_there() {
        assert!(supported_version("grok 2.0.5 (abc123)\n"));
        assert!(supported_version(
            "grok 2.0.9 (a43f92cc35ed, public 1.0.100) [unified]\n"
        ));
        assert!(supported_version("2.1.0\n"));
        assert!(supported_version("grok 1.0.100 (a43f92cc35ed) [stable]\n"));
        assert!(supported_version("grok 1.1.0 (abc) [stable]\n"));
        assert!(!supported_version("grok 1.0.98 (abc123)\n"));
        assert!(!supported_version("grok 0.9.150\n"));
        assert!(!supported_version("2026.12.02-5c6ebdc\n"));
        assert!(!supported_version("grok\n"));
        assert!(!supported_version(""));
    }

    #[test]
    fn the_sign_in_is_what_grok_models_says_first() {
        let said = "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n";
        assert_eq!(sign(said), Some(Sign::In("grok.com".to_owned())));
        assert_eq!(
            sign("You are using XAI_API_KEY.\n"),
            Some(Sign::In("xai-api-key".to_owned()))
        );
        assert_eq!(
            sign("You are authenticated via deployment key.\n"),
            Some(Sign::In("deployment-key".to_owned()))
        );
        assert_eq!(
            sign("You are not authenticated.\n\nDefault model: grok-4.6\n"),
            Some(Sign::Out)
        );
        // A model list, or help, says nothing of it.
        assert_eq!(sign("Available models:\n  * grok-4.7 (default)\n"), None);
        assert_eq!(sign("Usage: grok [OPTIONS] [PROMPT]...\n"), None);
    }

    #[test]
    fn only_xai_s_own_device_page_is_trusted() {
        assert!(trusted(
            "https://accounts.x.ai/oauth2/device?user_code=XBWT-HB38"
        ));
        assert!(trusted("https://accounts.x.ai/device"));
        assert!(trusted("https://auth.x.ai/oauth2/device"));
        for forged in [
            "http://accounts.x.ai/oauth2/device",
            "https://accounts.x.ai.evil.com/oauth2/device",
            "https://evilx.ai/oauth2/device",
            "https://x.ai@evil.com/oauth2/device",
            "https://accounts.x.ai:8443/oauth2/device",
            "https://accounts.x.ai/oauth2/authorize?next=/device",
            "https://evil.com/oauth2/device?u=https://accounts.x.ai/oauth2/device",
        ] {
            assert!(!trusted(forged), "{forged}");
        }
    }

    #[test]
    fn a_line_is_read_as_a_person_sees_it() {
        assert_eq!(
            plain("\r\u{1b}[K\u{2713} Signed in as a@b.c"),
            "\u{2713} Signed in as a@b.c"
        );
        assert_eq!(
            plain("\u{1b}[90mOnly continue with a code you requested.\u{1b}[0m"),
            "Only continue with a code you requested."
        );
        assert_eq!(plain("  XBWT-HB38  "), "XBWT-HB38");
    }

    #[test]
    fn a_sign_in_code_looks_like_one() {
        assert_eq!(code("XBWT-HB38"), Some("XBWT-HB38"));
        assert_eq!(code("ABCD-EFGH-1234"), Some("ABCD-EFGH-1234"));
        assert_eq!(code("Waiting for authorization..."), None);
        assert_eq!(code("abcd-efgh"), None);
        assert_eq!(code("ABCDEFGH"), None);
        assert_eq!(code("AB-CD"), None);
        assert_eq!(
            code_in("https://accounts.x.ai/oauth2/device?user_code=XBWT-HB38"),
            Some("XBWT-HB38".to_owned())
        );
        assert_eq!(
            code_in("https://accounts.x.ai/oauth2/device?user_code=<b>"),
            None
        );
        assert_eq!(code_in("https://accounts.x.ai/oauth2/device"), None);
    }

    /// What `prompt` reads of a CLI that runs `script` (it writes as
    /// `grok login --device-auth` does, on its error stream).
    async fn prompt_of(script: &str) -> Result<(String, Option<String>), String> {
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut said = Said {
            out: child.stdout.take().map(|out| BufReader::new(out).lines()),
            err: child.stderr.take().map(|err| BufReader::new(err).lines()),
        };
        prompt(&mut said).await
    }

    #[tokio::test]
    async fn the_page_and_its_code_are_read_as_the_cli_gives_them() {
        let page = "https://accounts.x.ai/oauth2/device?user_code=XBWT-HB38";
        // As Grok Build 1.0.100 says it, then waits for the person.
        let given = prompt_of(&format!(
            "printf '\\nTo sign in, open this URL in your browser:\\n\\n  {page}\\n\\nConfirm this code in your browser:\\n\\n  XBWT-HB38\\n\\n\\033[90mOnly continue with a code you requested.\\033[0m\\n\\nWaiting for authorization...\\n' >&2; sleep 5"
        ))
        .await;
        assert_eq!(given, Ok((page.to_owned(), Some("XBWT-HB38".to_owned()))));
        // A page without its code in it: the code shown after it.
        let given = prompt_of(
            "printf 'Open this URL in your browser to approve:\\n  https://accounts.x.ai/oauth2/device\\nThen enter this code:\\n  ABCD-EFGH\\n' >&2; sleep 5",
        )
        .await;
        assert_eq!(
            given,
            Ok((
                "https://accounts.x.ai/oauth2/device".to_owned(),
                Some("ABCD-EFGH".to_owned())
            ))
        );
    }

    #[tokio::test]
    async fn no_other_page_is_given_and_a_refusal_is_said() {
        let refused = prompt_of(
            "echo 'Device-code login is not available for this deployment. Try `grok login` or set XAI_API_KEY instead.' >&2; exit 1",
        )
        .await;
        assert_eq!(
            refused,
            Err("Device-code login is not available for this deployment. Try `grok login` or set XAI_API_KEY instead.".to_owned())
        );
        let forged = prompt_of(
            "printf 'To sign in, open this URL in your browser:\\n  https://accounts.x.ai.evil.com/oauth2/device?user_code=XBWT-HB38\\n  XBWT-HB38\\nWaiting for authorization...\\n' >&2",
        )
        .await;
        assert!(forged.is_err(), "{forged:?}");
    }

    #[test]
    fn modes_are_grok_permission_and_session_modes() {
        assert_eq!(
            permissions("bypassPermissions"),
            ("always-approve", true, false)
        );
        assert_eq!(permissions("auto"), ("auto", false, true));
        assert_eq!(permissions("acceptEdits"), ("ask", false, false));
        assert_eq!(session_mode("plan"), "plan");
        assert_eq!(session_mode("auto"), "default");
        assert_eq!(
            permissions_changed("aries:1", "bypassPermissions")["params"],
            json!({"clientIdentifier":"aries:1","permission_mode":"always-approve","yolo_mode":true,"auto_mode":false})
        );
    }

    #[test]
    fn bookkeeping_is_hidden_and_titles_tidied() {
        let todo = json!({"_meta":{"x.ai/tool":{"name":"todo_write"}}});
        assert!(hidden(&todo));
        assert!(hidden(
            &json!({"kind":"think","rawInput":{"variant":"TodoWrite"}})
        ));
        assert!(!hidden(&json!({"_meta":{"x.ai/tool":{"name":"write"}}})));
        let running = tidy(&json!({"kind":"execute","title":"Execute `ls`",
            "rawInput":{"command":"ls","description":"List"},
            "content":[{"type":"content","content":{"type":"text","text":"List"}}]}));
        assert_eq!(running["title"], "Execute ls");
        assert_eq!(running["content"], json!([]));
        let done = tidy(
            &json!({"kind":"execute","status":"completed","rawInput":{"description":"List"},
            "content":[{"type":"content","content":{"type":"text","text":"a\n"}}]}),
        );
        assert_eq!(done["content"][0]["content"]["text"], "a\n");
        let listed = tidy(&json!({"kind":"other","title":"List `/w`",
            "rawInput":{"target_directory":"/w"},"_meta":{"x.ai/tool":{"name":"glob"}}}));
        assert_eq!(
            (&listed["kind"], &listed["rawInput"]["pattern"]),
            (&json!("search"), &json!("/w"))
        );
    }

    #[test]
    fn only_models_the_subscription_covers_are_offered() {
        let session = json!({"configOptions":[{"id":"model","category":"model","currentValue":"grok-4.7",
            "options":[{"value":"default","name":"Auto"},{"value":"grok-4.7","name":"Grok 4.7"},
                {"value":"composer-2.5","name":"Composer 2.5"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"},
                {"value":"gpt-5.5","name":"GPT-5.5"}]}]});
        let settings = json!({"command":"only-models-test"});
        assert!(remember(&settings, &session, true));
        let ids: Vec<_> = models(&settings)
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, ["default", "grok-4.7", "composer-2.5"]);
        // A conversation already on another keeps it listed.
        let mut on_gpt = session.clone();
        on_gpt["configOptions"][0]["currentValue"] = json!("gpt-5.5");
        remember(&settings, &on_gpt, true);
        assert!(models(&settings).iter().any(|m| m["id"] == "gpt-5.5"));
    }

    #[test]
    fn the_models_outlive_the_service() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("grok").join("models.json");
        CACHE.with(|cache| cache.set_test_store(Some(path.clone())));
        let settings = json!({"command":"outlive-test","env":{"XAI_API_KEY":"secret"}});
        let session = json!({"configOptions":[{"id":"model","category":"model","currentValue":"grok-4.7",
            "options":[{"value":"default","name":"Auto"},{"value":"grok-4.7","name":"Grok 4.7"}]}]});
        assert!(remember(&settings, &session, true));
        let kept = std::fs::read_to_string(&path).unwrap();
        assert!(!kept.contains("secret"));
        CACHE.with(|cache| cache.reset_memory());
        let ids: Vec<_> = models(&settings).iter().map(|m| m["id"].clone()).collect();
        assert_eq!(ids, [json!("default"), json!("grok-4.7")]);
        assert_eq!(profile(&settings), profile(&settings.clone()));
        CACHE.with(|cache| cache.set_test_store(None));
    }

    #[test]
    fn grok_load_and_new_params_preserve_system_prompt_rules() {
        let mut start = Start {
            family: "grok",
            cwd: "/repo".into(),
            settings: json!({}),
            session: None,
            model: None,
            thinking: None,
            mode: "default".into(),
            cost: 0.0,
            env: Vec::new(),
            plugins: Vec::new(),
            record: None,
            append_system_prompt: Some("  root orchestration rules  ".into()),
            additional_directories: Vec::new(),
            features: json!({}),
            fork_from: None,
            fork_fallback_context: Some("portable brief".into()),
            access_policy: AccessPolicy::Standard,
            orchestration: super::super::OrchestrationPolicy::default(),
            computer: None,
            skydive: None,
        };
        let base = json!({
            "cwd": "/repo",
            "mcpServers": [],
            "_meta": session_meta("aries:test", "auto"),
        });

        let loaded = grok_load_params(base.clone(), "sess-42", &start);
        assert_eq!(loaded["sessionId"], "sess-42");
        assert_eq!(loaded["_meta"]["rules"], "root orchestration rules");
        assert_eq!(loaded["_meta"]["autoMode"], true);

        let created = grok_new_params(base.clone(), &start);
        assert_eq!(
            created["_meta"]["rules"],
            "root orchestration rules\n\nportable brief"
        );

        start.append_system_prompt = Some("   ".into());
        let loaded_empty = grok_load_params(base, "sess-42", &start);
        assert_eq!(loaded_empty["sessionId"], "sess-42");
        assert!(loaded_empty["_meta"].get("rules").is_none());
    }

    #[test]
    fn a_plan_is_shown_without_its_front_matter() {
        assert_eq!(
            plan_text("---\nname: A\ntodos: []\n---\n\n# Add b\n\n- do it\n"),
            "# Add b\n\n- do it"
        );
        assert_eq!(plan_text("# Plain\n"), "# Plain");
    }

    #[test]
    fn the_context_window_is_the_models() {
        let session = json!({"models":{"currentModelId":"grok-4.7","availableModels":[
            {"modelId":"grok-4.7","_meta":{"totalContextTokens":256000}},
            {"modelId":"gpt-5.5","_meta":{"totalContextTokens":400000}}]}});
        assert_eq!(context_window(&session, None), Some(256000));
        assert_eq!(context_window(&session, Some("gpt-5.5")), Some(400000));
        assert_eq!(context_window(&session, Some("nope")), None);
    }
}
