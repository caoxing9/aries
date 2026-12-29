//! DeepSeek Harness (`dsh`) serves the Agent Client Protocol on its `acp`
//! profile (`dsh --profile acp`, from 0.3.0-rc.3 on): sessions it keeps
//! in its own home (`DSH_HOME`, `~/.dsh`), listed, resumed and closed
//! over the protocol, a model and a reasoning effort as the session's
//! options.
//!
//! Its key is its own: saved by its web app (`dsh web`, Settings → Models)
//! in its home, or `DEEPSEEK_API_KEY` in the provider's environment. Aries
//! never reads it.
//!
//! It asks nothing before a tool runs: its file sandbox is the boundary
//! (`DSH_PERMISSION_MODE`, the process's for its life), and it asks only
//! when the model wants one operation run outside it.

use super::{
    AccessPolicy, Outcome, Process,
    acp::{
        engine::{AcpCtx, AcpHooks, ToolAction},
        open::{AcpCapabilities, apply_config_options},
        wire::{config_option, config_option_values, initial_prompt_prefix},
    },
    runtime::{
        catalog::ProfileModelCache,
        rpc::{RpcClient, RpcError},
    },
};
use serde_json::{Value, json};
use std::{io, path::PathBuf, time::Duration};

pub(super) const NAME: &str = "DeepSeek Harness";
pub(super) const DEFAULT_MODEL: &str = "default";

thread_local! {
    static CACHE: ProfileModelCache =
        const { ProfileModelCache::new("dsh", ".aries/providers/dsh/models.json") };
}

pub(crate) fn profile(settings: &Value) -> String {
    CACHE.with(|cache| cache.profile(settings))
}

pub fn models(settings: &Value) -> Vec<Value> {
    CACHE.with(|cache| cache.get(settings)).unwrap_or_else(|| {
        vec![
            json!({"id":DEFAULT_MODEL,"label":"CLI default","isDefault":true,"thinkingOptions":[]}),
        ]
    })
}

pub(super) fn remember(settings: &Value, session: &Value) -> bool {
    let Some(model) = config_option(session, "model") else {
        return false;
    };
    let effort = config_option(session, "thought_level");
    let thinking: Vec<Value> = effort
        .into_iter()
        .flat_map(config_option_values)
        .filter_map(|choice| {
            let id = choice["value"].as_str()?;
            Some(
                json!({"id":id,"label":choice["name"].as_str().unwrap_or(id),
                "description":choice["description"]}),
            )
        })
        .collect();
    let level = effort.and_then(|option| option["currentValue"].as_str());
    let mut list: Vec<Value> = config_option_values(model)
        .filter_map(|entry| {
            let id = entry["value"].as_str()?;
            Some(json!({"id":id,"label":entry["name"].as_str().unwrap_or(id),
                "description":entry["description"],"isDefault":false,
                "thinkingOptions":thinking,"defaultThinkingOptionId":level}))
        })
        .collect();
    if list.is_empty() {
        return false;
    }
    CACHE.with(|cache| {
        cache.update(settings, |previous| {
            let default = previous
                .and_then(|known| known.iter().find(|model| model["isDefault"] == true))
                .map(|model| model["id"].clone())
                .filter(|id| list.iter().any(|model| model["id"] == *id))
                .unwrap_or_else(|| model["currentValue"].clone());
            for entry in &mut list {
                entry["isDefault"] = json!(entry["id"] == default);
            }
            Some(list)
        })
    })
}

/// Its home: `DSH_HOME` of the provider's settings or the host, else `~/.dsh`.
pub(crate) fn home(settings: &Value) -> PathBuf {
    crate::models::kept(settings, "DSH_HOME", ".dsh")
}

/// Whether a key is there for it, without reading one: named in the
/// provider's or the host's environment, or its home keeps credentials
/// (or a `.env`, which it reads). Only how big those files are is looked at.
pub(super) fn signed_in(settings: &Value) -> bool {
    let named = settings
        .pointer("/env/DEEPSEEK_API_KEY")
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty())
        || std::env::var_os("DEEPSEEK_API_KEY").is_some_and(|key| !key.is_empty());
    let dir = home(settings);
    named
        || [".credentials.yaml", ".env"].iter().any(|name| {
            std::fs::metadata(dir.join(name)).is_ok_and(|file| file.is_file() && file.len() > 8)
        })
}

/// The sandbox its process runs under (`DSH_PERMISSION_MODE`) for an
/// Aries mode: a read-only conversation's is read-only whatever its mode.
pub(super) fn permission(mode: &str, read_only: bool) -> &'static str {
    match mode {
        _ if read_only => "read-only",
        "read-only" | "plan" => "read-only",
        "full-access" | "bypassPermissions" => "danger-full-access",
        _ => "workspace-write",
    }
}

pub(crate) fn initialize() -> Value {
    json!({"protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
        "clientInfo":{"name":"aries","title":"Aries","version":env!("CARGO_PKG_VERSION")}})
}

pub(super) fn spawn(settings: &Value, cwd: &str, env: &[(&str, &str)]) -> io::Result<Process> {
    if super::executable("dsh", settings).is_none() {
        return Err(io::Error::other(
            "DeepSeek Harness is not installed on this host: `npm install -g @deepseek-ai/dsh`",
        ));
    }
    let args = ["--profile".to_owned(), "acp".to_owned()];
    Process::spawn("dsh", settings, cwd, &args, env)
}

/// What a failure of its says to do, where it is one of the key's.
pub(super) fn explained(error: &str) -> Option<&'static str> {
    (error.contains("no API key for provider route")
        || error.contains("MISSING_CREDENTIAL")
        || error.contains("INVALID_CREDENTIAL"))
    .then_some(
        "DeepSeek Harness has no usable API key: add one in `dsh web` (Settings → Models) on the host, or set DEEPSEEK_API_KEY for this agent, then try again",
    )
}

/// Whether a call is its own bookkeeping, shown another way: its todo
/// list (the plan it updates).
pub(super) fn todos(call: &Value) -> Option<Value> {
    if call["title"] != "todo_write" {
        return None;
    }
    let items: Vec<Value> = call["rawInput"]["todos"]
        .as_array()?
        .iter()
        .map(|todo| {
            let status = todo["status"].as_str().unwrap_or("pending");
            json!({"text":todo["content"],"completed":status == "completed","status":status})
        })
        .collect();
    Some(json!({"type":"todo","items":items,"tasks":true}))
}

/// A call as `dsh` gives it (its tool's name for a title, no kind), made
/// ready for a row: the kind of thing its tool does, and for a patch the
/// file it first names.
pub(super) fn tidy(call: &Value) -> Value {
    let mut call = call.clone();
    let name = call["title"].as_str().unwrap_or_default().to_owned();
    let kind = match name.as_str() {
        "bash" | "pwsh" => "execute",
        "read" | "read_image" => "read",
        "write" | "edit" | "apply_patch" => "edit",
        "glob" | "grep" | "web_search" => "search",
        "web_fetch" => "fetch",
        _ => return call,
    };
    call["kind"] = json!(kind);
    let input = &call["rawInput"];
    match name.as_str() {
        "bash" | "pwsh" => {
            if let Some(dir) = input["workdir"].as_str().map(str::to_owned) {
                call["rawInput"]["cwd"] = json!(dir);
            }
        }
        "apply_patch" => {
            let file = input["input"].as_str().and_then(|patch| {
                patch.lines().find_map(|line| {
                    ["*** Update File: ", "*** Add File: ", "*** Delete File: "]
                        .iter()
                        .find_map(|mark| line.strip_prefix(mark))
                        .map(|path| path.trim().to_owned())
                })
            });
            if let Some(file) = file {
                call["rawInput"]["file_path"] = json!(file);
            }
        }
        "web_search" => {
            let asked = input["queries"].as_array().map(|queries| {
                queries
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            if let Some(asked) = asked {
                call["rawInput"]["query"] = json!(asked);
            }
        }
        _ => {}
    }
    call
}

fn map_rpc_error(error: RpcError) -> io::Error {
    io::Error::other(explained(&error.message).map_or(error.message, str::to_owned))
}

pub(super) struct DshHooks {
    options: Value,
    sandbox: &'static str,
}

impl DshHooks {
    pub(super) fn new() -> Self {
        Self {
            options: Value::Null,
            sandbox: "",
        }
    }

    async fn rpc_call(ctx: &mut AcpCtx<'_>, method: &str, params: Value) -> io::Result<Value> {
        ctx.call_acp(method, params, Self::CLI_NAME)
            .await?
            .map_err(map_rpc_error)
    }

    fn publish_models(options: &Value, ctx: &mut AcpCtx<'_>) {
        ctx.publish_models(|settings| remember(settings, options));
    }
}

impl AcpHooks for DshHooks {
    type AskExtra = ();
    const CLI_NAME: &'static str = NAME;

    async fn open(&mut self, ctx: &mut AcpCtx<'_>) -> io::Result<()> {
        let read_only = ctx.start.access_policy == AccessPolicy::ReadOnly;
        let sandbox = permission(&ctx.start.mode, read_only);
        let mut env: Vec<_> = ctx
            .start
            .env
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        env.push(("DSH_PERMISSION_MODE", sandbox));
        ctx.rpc
            .attach(spawn(&ctx.start.settings, &ctx.start.cwd, &env)?);
        self.sandbox = sandbox;
        let cwd = ctx.start.cwd.clone();
        let wanted = ctx.session.clone();
        let opening = async {
            let initialized = Self::rpc_call(ctx, "initialize", initialize()).await?;
            let caps = AcpCapabilities::from_initialize(&initialized);
            let mcp_servers = super::acp_orch_mcp_servers(ctx.start);
            let told = initial_prompt_prefix(ctx.start);
            let mode = ctx.start.fork_fallback_context.is_some().then_some("brief");
            let params = json!({"cwd":cwd,"mcpServers":mcp_servers});
            if let Some(session) = wanted.filter(|_| caps.resume) {
                let mut resume = params.clone();
                resume["sessionId"] = json!(session);
                match ctx
                    .call_acp("session/resume", resume, Self::CLI_NAME)
                    .await?
                {
                    Ok(opened) => return Ok((session, opened, None, None, caps.images)),
                    Err(error) => {
                        eprintln!(
                            "dsh: session {session} could not be resumed ({}): a new one",
                            error.message
                        );
                    }
                }
                let earlier =
                    super::earlier_conversation_handoff(ctx.start.record.as_deref(), 60_000);
                let prefix = super::join_instructions(told.as_deref(), earlier.as_deref());
                let opened = Self::rpc_call(ctx, "session/new", params).await?;
                let session = opened["sessionId"].as_str().unwrap_or_default().to_owned();
                return Ok((session, opened, None, prefix, caps.images));
            }
            let opened = Self::rpc_call(ctx, "session/new", params).await?;
            let session = opened["sessionId"].as_str().unwrap_or_default().to_owned();
            Ok::<_, io::Error>((session, opened, mode, told, caps.images))
        };
        let (session, opened, context_mode, prefix, images) =
            tokio::time::timeout(Duration::from_secs(60), opening)
                .await
                .map_err(|_| io::Error::other("DeepSeek Harness did not start in time"))??;
        if session.is_empty() {
            return Err(io::Error::other("DeepSeek Harness opened no session"));
        }
        *ctx.images = images;
        ctx.finalize_session(session, context_mode, prefix, Vec::new());
        self.options = opened;
        Self::publish_models(&self.options, ctx);
        Ok(())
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
        let read_only = ctx.start.access_policy == AccessPolicy::ReadOnly;
        if permission(mode, read_only) != self.sandbox {
            ctx.core.restart = true;
        }
        Ok(true)
    }

    fn tidy_permission_call(&self, call: Value) -> Value {
        tidy(&call)
    }

    fn handle_tool_update(
        &mut self,
        kind: &str,
        _id: &str,
        call: &Value,
        _ctx: &mut AcpCtx<'_>,
    ) -> ToolAction {
        if let Some(todo) = todos(call) {
            if kind == "tool_call" {
                return ToolAction::Emit(todo);
            }
            return ToolAction::Skip;
        }
        ToolAction::Row(tidy(call))
    }

    fn on_update(&mut self, kind: &str, update: &Value, ctx: &mut AcpCtx<'_>) -> bool {
        if kind == "config_option_update" {
            self.options["configOptions"] = update["configOptions"].clone();
            Self::publish_models(&self.options, ctx);
            return true;
        }
        false
    }

    fn classify_prompt_error(&self, _code: i64, error: &str) -> Outcome {
        Outcome::failed(explained(error).unwrap_or(error))
    }
}

pub async fn refresh(settings: &Value, cwd: &str) -> io::Result<bool> {
    tokio::time::timeout(Duration::from_secs(40), async {
        let process = spawn(settings, cwd, &[("DSH_PERMISSION_MODE", "read-only")])?;
        let mut rpc = RpcClient::new(process, NAME);
        rpc.call("initialize", initialize()).await?;
        let opened = rpc
            .call("session/new", json!({"cwd":cwd,"mcpServers":[]}))
            .await?;
        if let Some(session) = opened["sessionId"].as_str() {
            let _ = rpc
                .call("session/close", json!({"sessionId":session}))
                .await;
        }
        if !rpc.process().is_some_and(Process::current) {
            return Err(io::Error::other(
                "DeepSeek Harness changed while it was asked",
            ));
        }
        Ok(remember(settings, &opened))
    })
    .await
    .map_err(|_| io::Error::other("DeepSeek Harness model discovery timed out"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(current: &str) -> Value {
        json!({"configOptions":[
            {"id":"model","category":"model","currentValue":current,"options":[
                {"group":"deepseek-official","name":"DeepSeek API","options":[
                    {"value":"[\"deepseek-official\",\"deepseek-flash\"]","name":"DeepSeek-V4.1-Flash"},
                    {"value":"[\"deepseek-official\",\"deepseek-v4-pro\"]","name":"DeepSeek-V4-Pro","description":"Stronger"}]}]},
            {"id":"reasoning_effort","category":"thought_level","currentValue":"high","options":[
                {"value":"off","name":"Off"},{"value":"high","name":"High"}]}]})
    }

    #[test]
    fn the_models_a_session_offers_are_kept_with_its_efforts() {
        let dir = tempfile::tempdir().unwrap();
        CACHE.with(|cache| cache.set_test_store(Some(dir.path().join("dsh").join("models.json"))));
        let settings = json!({});
        assert_eq!(models(&settings)[0]["id"], DEFAULT_MODEL);
        let flash = "[\"deepseek-official\",\"deepseek-flash\"]";
        let pro = "[\"deepseek-official\",\"deepseek-v4-pro\"]";
        assert!(remember(&settings, &session(flash)));
        assert!(!remember(&settings, &session(flash)), "nothing changed");
        assert!(!remember(&settings, &session(pro)));
        let list = models(&settings);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["label"], "DeepSeek-V4.1-Flash");
        assert_eq!(list[0]["isDefault"], true);
        assert_eq!(list[1]["isDefault"], false);
        assert_eq!(list[1]["thinkingOptions"][1]["id"], "high");
        assert_eq!(list[1]["defaultThinkingOptionId"], "high");
        CACHE.with(|cache| cache.reset_memory());
        assert_eq!(models(&settings), list);
        CACHE.with(|cache| cache.set_test_store(None));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refresh_refuses_server_requests_without_deadlocking() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-dsh.sh");
        let body = r#"#!/bin/sh
read -r _init
printf '{"jsonrpc":"2.0","id":1,"result":{}}\n'
read -r _new
printf '{"jsonrpc":"2.0","id":99,"method":"fs/read_text_file","params":{}}\n'
read -r refusal
case "$refusal" in
  *'"id":99'*) ;;
  *) exit 1 ;;
esac
case "$refusal" in
  *'-32601'*) ;;
  *) exit 1 ;;
esac
printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","configOptions":[{"id":"model","category":"model","currentValue":"m1","options":[{"value":"m1","name":"Model One"}]}]}}\n'
read -r _close
printf '{"jsonrpc":"2.0","id":3,"result":{}}\n'
"#;
        std::fs::write(&script, body).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        CACHE.with(|cache| cache.set_test_store(Some(dir.path().join("dsh").join("models.json"))));
        let settings = json!({"command": [script.display().to_string()]});
        let changed = refresh(&settings, dir.path().to_str().unwrap())
            .await
            .unwrap();
        assert!(changed);
        let list = models(&settings);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["id"], "m1");
        CACHE.with(|cache| cache.set_test_store(None));
    }

    #[test]
    fn a_call_is_the_kind_its_tool_does() {
        let bash = tidy(
            &json!({"title":"bash","kind":"other","rawInput":{"command":"ls","workdir":"/w"}}),
        );
        assert_eq!(bash["kind"], "execute");
        assert_eq!(bash["rawInput"]["cwd"], "/w");
        assert_eq!(
            tidy(&json!({"title":"write","rawInput":{"file_path":"/a"}}))["kind"],
            "edit"
        );
        assert_eq!(tidy(&json!({"title":"grep"}))["kind"], "search");
        let patch = tidy(&json!({"title":"apply_patch","rawInput":{
            "input":"*** Begin Patch\n*** Update File: src/a.rs\n@@\n-x\n+y\n*** End Patch"}}));
        assert_eq!(patch["rawInput"]["file_path"], "src/a.rs");
        let search = tidy(&json!({"title":"web_search","rawInput":{"queries":["a","b"]}}));
        assert_eq!(search["rawInput"]["query"], "a, b");
        assert_eq!(
            tidy(&json!({"title":"subagent","kind":"other"}))["kind"],
            "other"
        );
        let todo = todos(&json!({"title":"todo_write","rawInput":{"todos":[
            {"content":"A","status":"completed"},{"content":"B","status":"in_progress"}]}}))
        .unwrap();
        assert_eq!(todo["items"][0]["completed"], true);
        assert_eq!(todo["items"][1]["status"], "in_progress");
        assert!(todos(&json!({"title":"bash"})).is_none());
    }

    #[test]
    fn the_sandbox_is_the_modes() {
        assert_eq!(permission("auto", false), "workspace-write");
        assert_eq!(permission("read-only", false), "read-only");
        assert_eq!(permission("full-access", false), "danger-full-access");
        assert_eq!(permission("full-access", true), "read-only");
        assert!(explained("llm: MISSING_CREDENTIAL for DEEPSEEK_API_KEY").is_some());
        let none = explained(
            "turn failed: llm-deepseek: no API key for provider route \"deepseek-official\"",
        );
        assert_eq!(
            super::super::classify_failure(None, none.unwrap()),
            super::super::FailureKind::Auth
        );
        assert!(explained("rate limited").is_none());
    }
}
