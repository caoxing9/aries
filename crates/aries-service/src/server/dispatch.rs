use super::{
    guards::{Done, SessionAuth, WatchedAgentsGuard, WatchedDiffGuard},
    workspace,
};
use crate::{
    account, borrow, computer, git, habits,
    host::{self, Shared, envelope},
    lens, mcp_servers, memory, orchestration, peers, plugin, projects, schedule, skills, speech,
    terminal, todo, transfer, vars,
};
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::sync::{Semaphore, broadcast, mpsc};
use tokio_tungstenite::tungstenite::Message;

const RESTART_RPCS: &[&str] = &[
    "env/set",
    "env/import",
    "env/agents/import",
    "env/remove",
    "env/settings",
    "env/op/service-account",
    "skills/share",
    "skills/remove",
    "skills/create",
    "skills/install",
    "skills/add",
    "skills/agents",
    "skills/keep",
];

pub(super) enum RequestOutcome {
    Reply(Value),
    Handled,
    Disconnect,
}

pub(super) type TerminalOutputRx = broadcast::Receiver<(String, u64, Arc<[u8]>)>;

pub(super) struct SessionContext {
    pub(super) shared: Shared,
    pub(super) session_auth: SessionAuth,
    pub(super) who: borrow::Connection,
    pub(super) desk: peers::Connection,
    pub(super) bridged: bool,
    pub(super) watched_agents: WatchedAgentsGuard,
    pub(super) watched_diff: WatchedDiffGuard,
    pub(super) terminal_output: Option<TerminalOutputRx>,
    pub(super) slots: HashMap<String, (u8, u64)>,
    pub(super) uploads: HashMap<String, transfer::Upload>,
    pub(super) done: mpsc::UnboundedSender<Done>,
    pub(super) out_tx: mpsc::Sender<Message>,
    pub(super) dl_tx: mpsc::Sender<Message>,
    pub(super) download_sem: Arc<Semaphore>,
}

impl SessionContext {
    pub(super) fn home(&self) -> PathBuf {
        self.shared.borrow().home.clone()
    }

    pub(super) fn spawn_reply(
        &self,
        id: &Value,
        fut: impl Future<Output = Result<Value, String>> + 'static,
    ) -> RequestOutcome {
        self.spawn_opt(id, async move { Some(fut.await) })
    }

    fn spawn_opt(
        &self,
        id: &Value,
        fut: impl Future<Output = Option<Result<Value, String>>> + 'static,
    ) -> RequestOutcome {
        let (done, id) = (self.done.clone(), id.clone());
        tokio::task::spawn_local(async move {
            if let Some(res) = fut.await {
                let _ = done.send(Done::Reply(res.unwrap_or_else(|e| rpc_error(&id, e))));
            }
        });
        RequestOutcome::Handled
    }

    fn spawn_shared<Fut: Future<Output = Result<Value, String>> + 'static>(
        &self,
        req: &Value,
        f: impl FnOnce(Shared, Value) -> Fut,
    ) -> RequestOutcome {
        self.spawn_reply(&req["requestId"], f(self.shared.clone(), req.clone()))
    }
}

pub(super) fn rpc_error(id: &Value, error: impl AsRef<str>) -> Value {
    envelope(
        "rpc_error",
        json!({"requestId": id, "error": error.as_ref()}),
    )
}

pub(super) fn response_envelope(kind: &str, id: &Value, mut payload: Value) -> Value {
    payload["requestId"] = id.clone();
    envelope(kind, payload)
}

fn reply(id: &Value, res: Result<Value, String>) -> RequestOutcome {
    RequestOutcome::Reply(res.unwrap_or_else(|e| rpc_error(id, e)))
}

fn opt_reply(id: &Value, res: Option<Result<Value, String>>) -> RequestOutcome {
    res.map_or(RequestOutcome::Handled, |r| reply(id, r))
}

pub(super) async fn handle_request(ctx: &mut SessionContext, request: &Value) -> RequestOutcome {
    let kind = request["type"].as_str().unwrap_or_default();
    if let SessionAuth::TodoAgent { ref agent_token } = ctx.session_auth {
        if matches!(
            kind,
            "todo/agent/propose" | "todo/agent/list" | "todo/agent/resolve"
        ) {
            let todo_session = todo::TodoSession::agent(agent_token.clone());
            return ctx.spawn_shared(request, move |s, r| async move {
                todo::handle(&s, &r, &todo_session).await
            });
        }
        return RequestOutcome::Reply(rpc_error(
            &request["requestId"],
            "Todo agent connections are restricted to todo/agent/* RPCs",
        ));
    }
    let admitted;
    let (request, kind) = if ctx.who.lent().is_some() {
        match lens::admit(&ctx.shared, &ctx.who, request) {
            Ok(next) => admitted = next,
            Err(e) => return RequestOutcome::Reply(rpc_error(&request["requestId"], e)),
        }
        (&admitted, admitted["type"].as_str().unwrap_or_default())
    } else {
        (request, kind)
    };
    let req_id = &request["requestId"];
    if ctx.bridged
        && matches!(
            kind,
            "push.register.request"
                | "push.sync_auth.request"
                | "aries.push.usage.request"
                | "pictures.storage.request"
                | "pictures.clear.request"
                | "agent.pictures.find_legacy.request"
                | "agent.history.stamps.request"
                | "usage.disk.request"
                | "usage.space_limits.request"
                | "usage.space_cap.set.request"
                | "provider.cli.inspect.request"
                | "provider.cli.update.request"
                | "provider.endpoint_models.request"
                | "provider.claude.background.list.request"
                | "provider.claude.background.stop.request"
        )
    {
        return RequestOutcome::Reply(rpc_error(
            req_id,
            "This RPC is not available over bridged connections",
        ));
    }
    if (ctx.bridged || ctx.who.lent().is_some())
        && matches!(
            kind,
            "send_agent_message_request" | "create_agent_request" | "workspace.create.request"
        )
        && let Some(error) = crate::usage_scan::space_cap_refusal(ctx.home()).await
    {
        return RequestOutcome::Reply(rpc_error(req_id, error));
    }
    match kind {
        "send_agent_message_request" => {
            let result = host::send_message(&ctx.shared, request).await;
            reply(
                req_id,
                result.map(|payload| {
                    response_envelope("send_agent_message_response", req_id, payload)
                }),
            )
        }
        "agent.timeline.set_subscription.request" => {
            let ids = request["agentIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            ctx.watched_agents.set(ids);
            RequestOutcome::Reply(response_envelope(
                "agent.timeline.set_subscription.response",
                req_id,
                json!({}),
            ))
        }
        "unsubscribe_checkout_diff_request" => {
            ctx.watched_diff.clear();
            RequestOutcome::Reply(response_envelope(
                "unsubscribe_checkout_diff_response",
                req_id,
                json!({}),
            ))
        }
        "file.upload.request" => workspace::handle_upload(ctx, request),
        kind if kind.starts_with("schedule/") => {
            reply(req_id, schedule::handle(&ctx.shared, request))
        }
        "borrow/agent/call" => {
            let (shared, req, done) = (ctx.shared.clone(), request.clone(), ctx.done.clone());
            tokio::task::spawn_local(async move {
                let res = tokio::select! {
                    res = borrow::call(&shared, &req) => res,
                    () = done.closed() => return,
                };
                let _ = done.send(Done::Reply(
                    res.unwrap_or_else(|e| rpc_error(&req["requestId"], e)),
                ));
            });
            RequestOutcome::Handled
        }
        kind if kind.starts_with("borrow/") => {
            let done = ctx.done.clone();
            opt_reply(
                req_id,
                borrow::handle(&ctx.home(), request, &ctx.who, move |e| {
                    done.send(Done::Reply(e)).is_ok()
                }),
            )
        }
        kind if kind.starts_with("peers/") => {
            if ctx.bridged {
                return RequestOutcome::Reply(rpc_error(
                    req_id,
                    "This RPC is not available over bridged connections",
                ));
            }
            let (shared, req) = (ctx.shared.clone(), request.clone());
            let (key, done) = (ctx.desk.key(), ctx.done.clone());
            ctx.spawn_opt(
                req_id,
                peers::handle(shared, req, key, move |e| done.send(Done::Reply(e)).is_ok()),
            )
        }
        kind if kind.starts_with("computer/") => {
            reply(req_id, computer::handle(&ctx.home(), request))
        }
        "speech/start" | "speech/audio" | "speech/abort" => {
            let done = ctx.done.clone();
            opt_reply(
                req_id,
                speech::live(&ctx.home(), request, move |e| {
                    let _ = done.send(Done::Reply(e));
                }),
            )
        }
        kind if kind.starts_with("speech/") => {
            let (home, req) = (ctx.home(), request.clone());
            ctx.spawn_reply(req_id, async move { speech::handle(home, &req).await })
        }
        kind if kind.starts_with("env/") || kind.starts_with("skills/") => {
            let is_env = kind.starts_with("env/");
            ctx.spawn_shared(request, move |shared, req| async move {
                let home = shared.borrow().home.clone();
                let res = if is_env {
                    vars::handle(home, &req).await?
                } else {
                    skills::handle(&home, &req).await?
                };
                if req["type"]
                    .as_str()
                    .is_some_and(|t| RESTART_RPCS.contains(&t))
                {
                    shared.borrow_mut().restart_idle_sessions();
                }
                Ok(res)
            })
        }
        kind if kind.starts_with("memory/") => reply(req_id, memory::handle(&ctx.shared, request)),
        kind if kind.starts_with("habits/") => reply(req_id, habits::handle(&ctx.shared, request)),
        kind if kind.starts_with("todo/") => {
            let todo_session = ctx.session_auth.todo_session();
            ctx.spawn_shared(request, move |s, r| async move {
                todo::handle(&s, &r, &todo_session).await
            })
        }
        kind if kind.starts_with("mcp/") => {
            let res = mcp_servers::handle(&ctx.home(), request);
            if res.is_ok() && kind != "mcp/list" {
                ctx.shared.borrow_mut().restart_idle_sessions();
            }
            reply(req_id, res)
        }
        kind if kind.starts_with("plugin/") => {
            ctx.spawn_shared(request, |s, r| async move { plugin::handle(&s, &r).await })
        }
        "automation/act" | "automation/trigger" | "automation/try" => {
            ctx.spawn_shared(request, |s, r| async move { schedule::asked(&s, &r).await })
        }
        "read_project_config_request" | "write_project_config_request" => {
            let payload = projects::settings(&ctx.shared, request).unwrap_or_else(
                |e| json!({"ok":false,"error":{"message":e},"repoRoot":request["repoRoot"]}),
            );
            RequestOutcome::Reply(response_envelope(
                &kind.replace("request", "response"),
                req_id,
                payload,
            ))
        }
        "file_explorer_request" if request["acceptBinary"] == true => {
            workspace::handle_binary_download(ctx, request)
        }
        "agent.artifacts.request" => ctx.spawn_shared(request, |s, r| async move {
            host::artifacts_request_async(&s, &r)
                .await
                .map(|p| response_envelope("agent.artifacts.response", &r["requestId"], p))
        }),
        "agent.history.stamps.request" => {
            let (home, req) = (ctx.home(), request.clone());
            ctx.spawn_reply(req_id, async move {
                let items: Vec<(String, String, String)> = req["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|item| {
                        (
                            item["provider"].as_str().unwrap_or_default().to_owned(),
                            item["cwd"].as_str().unwrap_or_default().to_owned(),
                            item["session"].as_str().unwrap_or_default().to_owned(),
                        )
                    })
                    .collect();
                let stamps = tokio::task::spawn_blocking(move || {
                    let config = crate::config::read(&home).unwrap_or_default();
                    crate::history::stamps(&config, &items)
                })
                .await
                .map_err(|error| error.to_string())?;
                let payload = Value::Array(
                    stamps
                        .into_iter()
                        .map(|entry| match entry {
                            Some((size, modified)) => json!({"size": size, "modified": modified}),
                            None => Value::Null,
                        })
                        .collect(),
                );
                Ok(response_envelope(
                    "agent.history.stamps.response",
                    &req["requestId"],
                    json!({"stamps": payload}),
                ))
            })
        }
        kind if kind == "file_explorer_request" || kind.starts_with("fs.") => {
            workspace::handle_files(ctx, kind, request)
        }
        "provider.usage.list.request"
        | "provider.credits.list.request"
        | "provider.credits.use.request" => {
            let (kind, req, home) = (kind.to_owned(), request.clone(), ctx.home());
            ctx.spawn_reply(req_id, async move {
                account::handle(&req, &home).await.map(|p| {
                    response_envelope(&kind.replace("request", "response"), &req["requestId"], p)
                })
            })
        }
        "provider.cli.inspect.request" => {
            let (path, id) = (
                request["path"].as_str().unwrap_or_default().to_owned(),
                req_id.clone(),
            );
            ctx.spawn_reply(req_id, async move {
                let payload = crate::provider::update::inspect(&path).await;
                Ok(response_envelope(
                    "provider.cli.inspect.response",
                    &id,
                    payload,
                ))
            })
        }
        "provider.cli.update.request" => {
            let (path, id) = (
                request["path"].as_str().unwrap_or_default().to_owned(),
                req_id.clone(),
            );
            ctx.spawn_reply(req_id, async move {
                let payload = crate::provider::update::update_agent(&path).await;
                Ok(response_envelope(
                    "provider.cli.update.response",
                    &id,
                    payload,
                ))
            })
        }
        "provider.endpoint_models.request" => {
            let (req, id) = (request.clone(), req_id.clone());
            ctx.spawn_reply(req_id, async move {
                let payload = match (
                    req["base"].as_str(),
                    req["endpoint"].as_str(),
                    req["key"].as_str(),
                ) {
                    (Some(base), Some(endpoint), Some(key)) => {
                        crate::models::endpoint::fetch(base, endpoint, key).await
                    }
                    _ => json!({ "ok": false, "error": "bad request" }),
                };
                Ok(response_envelope(
                    "provider.endpoint_models.response",
                    &id,
                    payload,
                ))
            })
        }
        "provider.claude.background.list.request" => {
            let id = req_id.clone();
            ctx.spawn_reply(req_id, async move {
                let sessions = crate::provider::claude_background_sessions().await;
                Ok(response_envelope(
                    "provider.claude.background.list.response",
                    &id,
                    json!({ "sessions": sessions }),
                ))
            })
        }
        "provider.claude.background.stop.request" => {
            let (session, id) = (
                request["session"].as_str().unwrap_or_default().to_owned(),
                req_id.clone(),
            );
            ctx.spawn_reply(req_id, async move {
                let payload = match crate::provider::stop_claude_background_session(&session).await
                {
                    Ok(()) => json!({ "ok": true }),
                    Err(error) => json!({ "ok": false, "error": error }),
                };
                Ok(response_envelope(
                    "provider.claude.background.stop.response",
                    &id,
                    payload,
                ))
            })
        }
        "usage.disk.request" => {
            let (home, id) = (ctx.home(), req_id.clone());
            ctx.spawn_reply(req_id, async move {
                crate::platform::disk::usage(home)
                    .await
                    .map(|p| response_envelope("usage.disk.response", &id, p))
            })
        }
        "usage.local.request" => {
            let (home, id) = (ctx.home(), req_id.clone());
            ctx.spawn_reply(req_id, async move {
                crate::usage_scan::local_usage(home)
                    .await
                    .map(|p| response_envelope("usage.local.response", &id, p))
            })
        }
        "github.run.request" => {
            let req = request.clone();
            ctx.spawn_reply(req_id, async move {
                crate::github::run(&req)
                    .await
                    .map(|p| response_envelope("github.run.response", &req["requestId"], p))
            })
        }
        "usage.space_limits.request" => {
            let (home, id) = (ctx.home(), req_id.clone());
            ctx.spawn_reply(req_id, async move {
                crate::usage_scan::space_limits(home)
                    .await
                    .map(|p| response_envelope("usage.space_limits.response", &id, p))
            })
        }
        "usage.space_cap.set.request" => {
            let Some(target_home) = request["home"].as_str().map(str::to_owned) else {
                return RequestOutcome::Reply(rpc_error(req_id, "Missing space home"));
            };
            let cap = match &request["cap"] {
                Value::Null => None,
                value => match value.as_f64() {
                    Some(v) => Some(v),
                    None => {
                        return RequestOutcome::Reply(rpc_error(req_id, "Invalid space cap"));
                    }
                },
            };
            let (home, id) = (ctx.home(), req_id.clone());
            ctx.spawn_reply(req_id, async move {
                crate::usage_scan::set_space_cap(home, target_home, cap)
                    .await
                    .map(|p| response_envelope("usage.space_cap.set.response", &id, p))
            })
        }
        "subscribe_terminal_request" => workspace::subscribe_terminal(ctx, request).await,
        "unsubscribe_terminal_request" => workspace::unsubscribe_terminal(ctx, request),
        "subscribe_terminals_request"
        | "create_terminal_request"
        | "kill_terminal_request"
        | "terminal_input" => reply(req_id, terminal::dispatch(&ctx.shared, request)),
        kind if host::handles_async(kind) => {
            let (s, r) = (ctx.shared.clone(), request.clone());
            ctx.spawn_opt(req_id, async move { host::slow(&s, &r).await })
        }
        kind if orchestration::handles_async(kind) => {
            let (s, r) = (ctx.shared.clone(), request.clone());
            ctx.spawn_opt(
                req_id,
                async move { orchestration::handle_async(&s, &r).await },
            )
        }
        "list_commands_request" => {
            ctx.spawn_shared(request, |s, r| async move { host::commands(&s, &r).await })
        }
        "workspace.create.request" => {
            ctx.spawn_shared(request, |s, r| async move { host::create(&s, &r).await })
        }
        kind if git::handles(kind) => workspace::handle_git(ctx, kind, request),
        _ => reply(req_id, host::dispatch(&ctx.shared, request)),
    }
}
