use super::{
    compat::legacy_compactions,
    session::{MAX_CONSECUTIVE_OUT_FRAMES, next_writer_message},
};
use crate::host::envelope;
use serde_json::json;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

#[test]
fn legacy_live_compaction_never_announces_an_unsuccessful_result_as_success() {
    for (status, message) in [
        ("loading", "Context compaction started"),
        ("failed", "Context compaction failed"),
        ("canceled", "Context compaction canceled"),
        ("unconfirmed", "Context compaction unconfirmed"),
    ] {
        let mut frame = envelope(
            "agent_stream",
            json!({"event":{"type":"timeline",
            "item":{"type":"compaction","status":status}}}),
        );
        legacy_compactions(&mut frame);
        assert_eq!(
            frame["message"]["payload"]["event"]["item"],
            json!({"type":"notification","message":message})
        );
    }
}

#[tokio::test]
async fn next_writer_message_does_not_starve_downloads_under_saturated_out_rx() {
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(32);
    let (dl_tx, mut dl_rx) = mpsc::channel::<Message>(8);
    for i in 0..20 {
        out_tx
            .send(Message::text(format!("out-{i}")))
            .await
            .unwrap();
    }
    dl_tx.send(Message::binary(vec![0x11, 1])).await.unwrap();
    dl_tx.send(Message::binary(vec![0x11, 2])).await.unwrap();
    let mut dl_open = true;
    let mut out_streak = 0usize;
    let mut saw_dl = 0usize;
    for _ in 0..(MAX_CONSECUTIVE_OUT_FRAMES * 2 + 4) {
        let msg = next_writer_message(&mut out_rx, &mut dl_rx, &mut dl_open, &mut out_streak)
            .await
            .unwrap();
        if matches!(msg, Message::Binary(_)) {
            saw_dl += 1;
        }
    }
    assert_eq!(saw_dl, 2);
}

#[tokio::test]
async fn bridged_sessions_cannot_invoke_push_rpcs_or_receive_push_forgotten() {
    use super::serve_connection;
    use crate::{
        host::{Host, Shared},
        state::State,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use std::{cell::RefCell, rc::Rc, time::Duration};
    use tokio::{net::TcpListener, time::timeout};
    use tokio_tungstenite::connect_async;

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
            let shared: Shared = Rc::new(RefCell::new(host));
            shared
                .borrow_mut()
                .push
                .forget_from_gateway("victim-dev", "victim-tok");

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let token = Rc::new("secret-cred".to_owned());

            let accept_shared = shared.clone();
            let accept_token = token.clone();
            let server_task = tokio::task::spawn_local(async move {
                for _ in 0..2 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let s = accept_shared.clone();
                    let t = accept_token.clone();
                    tokio::task::spawn_local(async move {
                        let _ = serve_connection(stream, s, t).await;
                    });
                }
            });

            let url = format!("ws://{addr}");
            let (mut bridged_ws, _) = connect_async(&url).await.unwrap();
            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "bridged": true,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let info: Value =
                serde_json::from_str(bridged_ws.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(info["message"]["payload"]["status"], "server_info");

            let (mut local_ws, _) = connect_async(&url).await.unwrap();
            local_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let local_info: Value =
                serde_json::from_str(local_ws.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(local_info["message"]["payload"]["status"], "server_info");

            for (req_id, kind, extra) in [
                (
                    "b1",
                    "push.sync_auth.request",
                    json!({ "tokens": ["attacker"], "gateway": "evil.example:443", "tls": true }),
                ),
                (
                    "b2",
                    "push.register.request",
                    json!({ "pairing": "attacker", "device": "d", "token": "abcd" }),
                ),
                (
                    "b3",
                    "aries.push.usage.request",
                    json!({ "label": "Claude", "percent": 90 }),
                ),
            ] {
                let mut msg = extra;
                msg["type"] = json!(kind);
                msg["requestId"] = json!(req_id);
                bridged_ws
                    .send(Message::text(
                        json!({ "type": "session", "message": msg }).to_string(),
                    ))
                    .await
                    .unwrap();
                let resp: Value = serde_json::from_str(
                    bridged_ws.next().await.unwrap().unwrap().to_text().unwrap(),
                )
                .unwrap();
                assert_eq!(resp["message"]["type"], "rpc_error", "for {kind}");
                assert_eq!(resp["message"]["payload"]["requestId"], req_id);
            }

            shared.borrow().publish(
                "push.forgotten",
                json!({ "device": "live-dev", "pairing": "live-tok" }),
            );
            let local_ev: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(local_ev["message"]["type"], "push.forgotten");
            assert_eq!(local_ev["message"]["payload"]["pairing"], "live-tok");

            bridged_ws
                .send(Message::text(json!({ "type": "ping" }).to_string()))
                .await
                .unwrap();
            let pong: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), bridged_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(pong["type"], "pong");

            local_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "push.sync_auth.request",
                            "requestId": "l1",
                            "tokens": ["legit"],
                            "gateway": "relay.example:443",
                            "tls": true,
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let synced: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(synced["message"]["type"], "push.sync_auth.response");
            assert_eq!(synced["message"]["payload"]["gateway"], "relay.example:443");
            assert_eq!(
                synced["message"]["payload"]["forgotten"],
                json!([{ "device": "victim-dev", "pairing": "victim-tok" }])
            );

            let _ = bridged_ws.close(None).await;
            let _ = local_ws.close(None).await;
            server_task.await.unwrap();
        })
        .await;
}

#[tokio::test]
async fn bridged_sessions_cannot_invoke_pictures_or_history_stamps_rpcs_while_local_can() {
    use super::serve_connection;
    use crate::{
        host::{Host, Shared},
        state::State,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use std::{cell::RefCell, rc::Rc, time::Duration};
    use tokio::{net::TcpListener, time::timeout};
    use tokio_tungstenite::connect_async;

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path().join("service");
            let claude_dir = dir.path().join("claude");
            let claude_file = claude_dir
                .join("projects")
                .join("-tmp-ws")
                .join("sess-ws-1.jsonl");
            std::fs::create_dir_all(&home).unwrap();
            std::fs::create_dir_all(claude_file.parent().unwrap()).unwrap();
            std::fs::write(&claude_file, b"{\"type\":\"user\"}\n").unwrap();
            crate::config::update(
                &home,
                &json!({
                    "providers": {
                        "claude": {"env": {"CLAUDE_CONFIG_DIR": claude_dir}},
                    }
                }),
            )
            .unwrap();

            let host = Host::new(home, State::default()).unwrap();
            let shared: Shared = Rc::new(RefCell::new(host));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let token = Rc::new("secret-cred".to_owned());

            let accept_shared = shared.clone();
            let accept_token = token.clone();
            let server_task = tokio::task::spawn_local(async move {
                for _ in 0..2 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let s = accept_shared.clone();
                    let t = accept_token.clone();
                    tokio::task::spawn_local(async move {
                        let _ = serve_connection(stream, s, t).await;
                    });
                }
            });

            let url = format!("ws://{addr}");
            let (mut bridged_ws, _) = connect_async(&url).await.unwrap();
            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "bridged": true,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = bridged_ws.next().await.unwrap().unwrap();

            let (mut local_ws, _) = connect_async(&url).await.unwrap();
            local_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = local_ws.next().await.unwrap().unwrap();

            for (req_id, kind, extra) in [
                ("bp1", "pictures.storage.request", json!({})),
                ("bp2", "pictures.clear.request", json!({})),
                (
                    "bp3",
                    "agent.pictures.find_legacy.request",
                    json!({"messageId": "m1"}),
                ),
                (
                    "bp4",
                    "agent.history.stamps.request",
                    json!({"items": [{"provider": "claude", "cwd": "/tmp/ws", "session": "sess-ws-1"}]}),
                ),
            ] {
                let mut msg = extra;
                msg["type"] = json!(kind);
                msg["requestId"] = json!(req_id);
                bridged_ws
                    .send(Message::text(
                        json!({"type": "session", "message": msg}).to_string(),
                    ))
                    .await
                    .unwrap();
                let resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), bridged_ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(resp["message"]["type"], "rpc_error", "for {kind}");
                assert_eq!(resp["message"]["payload"]["requestId"], req_id);
            }

            local_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "agent.history.stamps.request",
                            "requestId": "ls1",
                            "items": [
                                {"provider": "claude", "cwd": "/tmp/ws", "session": "sess-ws-1"},
                                {"provider": "claude", "cwd": "/tmp/ws", "session": "missing-sess"}
                            ]
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let stamps_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(stamps_resp["message"]["type"], "agent.history.stamps.response");
            assert_eq!(stamps_resp["message"]["payload"]["requestId"], "ls1");
            let stamps = stamps_resp["message"]["payload"]["stamps"].as_array().unwrap();
            assert_eq!(stamps.len(), 2);
            assert_eq!(stamps[0]["size"], 16);
            assert!(stamps[0]["modified"].as_u64().unwrap() > 0);
            assert!(stamps[1].is_null());

            let _ = bridged_ws.close(None).await;
            let _ = local_ws.close(None).await;
            server_task.await.unwrap();
        })
        .await;
}

#[tokio::test]
async fn bridged_usage_access_and_monthly_space_cap_enforcement() {
    use super::serve_connection;
    use crate::{
        host::{Host, Shared},
        state::State,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use std::{cell::RefCell, rc::Rc, time::Duration};
    use tokio::{net::TcpListener, time::timeout};
    use tokio_tungstenite::connect_async;

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path().join("service");
            let claude_dir = dir.path().join("claude");
            let codex_dir = dir.path().join("codex");
            let session_id = "33333333-3333-4333-8333-333333333333";
            let claude_file = claude_dir
                .join("projects")
                .join("-tmp-ws")
                .join(format!("{session_id}.jsonl"));
            std::fs::create_dir_all(&home).unwrap();
            std::fs::create_dir_all(claude_file.parent().unwrap()).unwrap();
            let ts = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
            let usage_line = json!({
                "type": "assistant",
                "timestamp": ts,
                "requestId": "req-cap-1",
                "message": {
                    "id": "msg-cap-1",
                    "model": "claude-opus-5-5",
                    "usage": {
                        "input_tokens": 500_000,
                        "output_tokens": 50_000,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0
                    }
                }
            });
            std::fs::write(&claude_file, format!("{usage_line}\n")).unwrap();
            crate::config::update(
                &home,
                &json!({
                    "providers": {
                        "claude": { "env": { "CLAUDE_CONFIG_DIR": claude_dir } },
                        "codex": { "env": { "CODEX_HOME": codex_dir } }
                    }
                }),
            )
            .unwrap();

            let mut state = State::default();
            state.agents.insert(
                "agent-capped".into(),
                json!({
                    "id": "agent-capped",
                    "provider": "claude",
                    "cwd": "/tmp/ws",
                    "status": "idle",
                    "persistence": { "sessionId": session_id }
                }),
            );
            state.save(&home).unwrap();

            let home_str = home.to_string_lossy().into_owned();
            let host = Host::new(home, state).unwrap();
            let shared: Shared = Rc::new(RefCell::new(host));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let token = Rc::new("secret-cred".to_owned());

            let accept_shared = shared.clone();
            let accept_token = token.clone();
            let server_task = tokio::task::spawn_local(async move {
                for _ in 0..3 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let s = accept_shared.clone();
                    let t = accept_token.clone();
                    tokio::task::spawn_local(async move {
                        let _ = serve_connection(stream, s, t).await;
                    });
                }
            });

            let url = format!("ws://{addr}");
            let (mut bridged_ws, _) = connect_async(&url).await.unwrap();
            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "bridged": true,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = bridged_ws.next().await.unwrap().unwrap();

            let (mut local_ws, _) = connect_async(&url).await.unwrap();
            local_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = local_ws.next().await.unwrap().unwrap();

            let (mut lent_ws, _) = connect_async(&url).await.unwrap();
            lent_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "lent": "laptop",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = lent_ws.next().await.unwrap().unwrap();

            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": { "type": "usage.local.request", "requestId": "bu1" }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let local_report: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), bridged_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(local_report["message"]["type"], "usage.local.response");
            assert_eq!(local_report["message"]["payload"]["requestId"], "bu1");
            assert_eq!(
                local_report["message"]["payload"]["report"]["month"]["totals"]["r"],
                1
            );
            assert!(
                (local_report["message"]["payload"]["report"]["month"]["totals"]["c"]
                    .as_f64()
                    .unwrap()
                    - 3.0)
                    .abs()
                    < 1e-6
            );

            for (req_id, kind, extra) in [
                ("disk", "usage.disk.request", json!({})),
                ("bu2", "usage.space_limits.request", json!({})),
                (
                    "bu3",
                    "usage.space_cap.set.request",
                    json!({ "home": &home_str, "cap": 10 }),
                ),
            ] {
                let mut msg = extra;
                msg["type"] = json!(kind);
                msg["requestId"] = json!(req_id);
                bridged_ws
                    .send(Message::text(
                        json!({ "type": "session", "message": msg }).to_string(),
                    ))
                    .await
                    .unwrap();
                let resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), bridged_ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(resp["message"]["type"], "rpc_error", "for {kind}");
                assert_eq!(resp["message"]["payload"]["requestId"], req_id);
            }

            local_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "usage.space_cap.set.request",
                            "requestId": "lu-bad",
                            "home": "/tmp/../etc",
                            "cap": 1.0
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let bad_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(bad_resp["message"]["type"], "rpc_error");

            local_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "usage.space_cap.set.request",
                            "requestId": "lu1",
                            "home": &home_str,
                            "cap": 1.0
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let set_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(set_resp["message"]["type"], "usage.space_cap.set.response");
            assert_eq!(
                set_resp["message"]["payload"]["caps"][&home_str],
                json!(1.0)
            );
            assert!(
                (set_resp["message"]["payload"]["spends"][&home_str]["spent"]
                    .as_f64()
                    .unwrap()
                    - 3.0)
                    .abs()
                    < 1e-6
            );

            local_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "usage.space_limits.request",
                            "requestId": "lu-get"
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let get_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(get_resp["message"]["type"], "usage.space_limits.response");
            assert_eq!(
                get_resp["message"]["payload"]["caps"][&home_str],
                json!(1.0)
            );

            for (req_id, kind, extra) in [
                (
                    "bc1",
                    "send_agent_message_request",
                    json!({ "agentId": "missing", "text": "hi" }),
                ),
                (
                    "bc2",
                    "create_agent_request",
                    json!({ "workspaceId": "missing" }),
                ),
                (
                    "bc2w",
                    "workspace.create.request",
                    json!({ "source": { "kind": "folder", "cwd": "/tmp/ws" } }),
                ),
            ] {
                let mut msg = extra;
                msg["type"] = json!(kind);
                msg["requestId"] = json!(req_id);
                bridged_ws
                    .send(Message::text(
                        json!({ "type": "session", "message": msg }).to_string(),
                    ))
                    .await
                    .unwrap();
                let resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), bridged_ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(resp["message"]["type"], "rpc_error", "for {kind}");
                assert_eq!(
                    resp["message"]["payload"]["error"],
                    "This space has used its monthly limit ($3.00 of $1.00). Ask its owner to raise it, or wait for next month."
                );
            }

            let place_id = "0123456789abcdef0123456789abcdef";
            let borrowed_dir = shared.borrow().home.join("borrowed");
            let borrowed_place = borrowed_dir.join(place_id).join("repo");
            std::fs::create_dir_all(&borrowed_place).unwrap();
            std::fs::write(borrowed_dir.join(format!("{place_id}.owner")), b"laptop").unwrap();
            lent_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "workspace.create.request",
                            "requestId": "lent-cap-1",
                            "source": { "kind": "directory", "path": borrowed_place.to_string_lossy() },
                            "agent": { "config": { "provider": "claude" }, "initialPrompt": "hi" }
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let lent_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), lent_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(lent_resp["message"]["type"], "rpc_error");
            assert_eq!(
                lent_resp["message"]["payload"]["error"],
                "This space has used its monthly limit ($3.00 of $1.00). Ask its owner to raise it, or wait for next month."
            );

            for (req_id, kind, extra) in [
                (
                    "lc1",
                    "send_agent_message_request",
                    json!({ "agentId": "missing", "text": "hi" }),
                ),
                (
                    "lc2",
                    "create_agent_request",
                    json!({ "workspaceId": "missing" }),
                ),
            ] {
                let mut msg = extra;
                msg["type"] = json!(kind);
                msg["requestId"] = json!(req_id);
                local_ws
                    .send(Message::text(
                        json!({ "type": "session", "message": msg }).to_string(),
                    ))
                    .await
                    .unwrap();
                let resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), local_ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                let err = resp["message"]["payload"]["error"]
                    .as_str()
                    .unwrap_or_default();
                assert!(
                    !err.contains("monthly limit"),
                    "local connection should not be refused by space cap: {resp}"
                );
            }

            local_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "usage.space_cap.set.request",
                            "requestId": "lu2",
                            "home": &home_str,
                            "cap": null
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let clear_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(
                clear_resp["message"]["type"],
                "usage.space_cap.set.response"
            );
            assert_eq!(clear_resp["message"]["payload"]["caps"], json!({}));

            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "send_agent_message_request",
                            "requestId": "bc3",
                            "agentId": "missing",
                            "text": "hi"
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let unblocked: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), bridged_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert!(
                !unblocked["message"]["payload"]["error"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("monthly limit")
            );

            let _ = bridged_ws.close(None).await;
            let _ = local_ws.close(None).await;
            let _ = lent_ws.close(None).await;
            server_task.await.unwrap();
        })
        .await;
}

#[tokio::test]
async fn github_run_request_dispatches_for_local_and_bridged_and_denies_lent() {
    use super::serve_connection;
    use crate::{
        host::{Host, Shared},
        state::State,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use std::{cell::RefCell, rc::Rc, time::Duration};
    use tokio::{net::TcpListener, time::timeout};
    use tokio_tungstenite::connect_async;

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
            let shared: Shared = Rc::new(RefCell::new(host));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let token = Rc::new("secret-cred".to_owned());

            let accept_shared = shared.clone();
            let accept_token = token.clone();
            let server_task = tokio::task::spawn_local(async move {
                for _ in 0..3 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let s = accept_shared.clone();
                    let t = accept_token.clone();
                    tokio::task::spawn_local(async move {
                        let _ = serve_connection(stream, s, t).await;
                    });
                }
            });

            let url = format!("ws://{addr}");
            let (mut local_ws, _) = connect_async(&url).await.unwrap();
            local_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = local_ws.next().await.unwrap().unwrap();

            let (mut bridged_ws, _) = connect_async(&url).await.unwrap();
            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "bridged": true,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = bridged_ws.next().await.unwrap().unwrap();

            let (mut lent_ws, _) = connect_async(&url).await.unwrap();
            lent_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "lent": "laptop",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = lent_ws.next().await.unwrap().unwrap();

            for (ws, req_id) in [(&mut local_ws, "gh-local"), (&mut bridged_ws, "gh-bridged")] {
                ws.send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "github.run.request",
                            "requestId": req_id,
                            "op": "view",
                            "repo": "not-a-repo",
                            "number": 1,
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
                let resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(resp["message"]["type"], "rpc_error");
                assert_eq!(resp["message"]["payload"]["requestId"], req_id);
                assert_eq!(resp["message"]["payload"]["error"], "Not a repository");
            }

            lent_ws
                .send(Message::text(
                    json!({
                        "type": "session",
                        "message": {
                            "type": "github.run.request",
                            "requestId": "gh-lent",
                            "op": "view",
                            "repo": "not-a-repo",
                            "number": 1,
                        }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let lent_resp: Value = serde_json::from_str(
                timeout(Duration::from_secs(2), lent_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(lent_resp["message"]["type"], "rpc_error");
            assert_eq!(lent_resp["message"]["payload"]["requestId"], "gh-lent");
            assert_eq!(
                lent_resp["message"]["payload"]["error"],
                "This computer is paired only for using the agents here"
            );

            let _ = local_ws.close(None).await;
            let _ = bridged_ws.close(None).await;
            let _ = lent_ws.close(None).await;
            server_task.await.unwrap();
        })
        .await;
}

#[tokio::test]
async fn provider_ops_rpcs_dispatch_for_local_and_deny_bridged_and_lent() {
    use super::serve_connection;
    use crate::{
        host::{Host, Shared},
        state::State,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use std::{cell::RefCell, rc::Rc, time::Duration};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::timeout,
    };
    use tokio_tungstenite::connect_async;

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
            let shared: Shared = Rc::new(RefCell::new(host));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let token = Rc::new("secret-cred".to_owned());

            let accept_shared = shared.clone();
            let accept_token = token.clone();
            let server_task = tokio::task::spawn_local(async move {
                for _ in 0..3 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let s = accept_shared.clone();
                    let t = accept_token.clone();
                    tokio::task::spawn_local(async move {
                        let _ = serve_connection(stream, s, t).await;
                    });
                }
            });

            let mock_http = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mock_addr = mock_http.local_addr().unwrap();
            let http_task = tokio::spawn(async move {
                if let Ok((mut socket, _)) = mock_http.accept().await {
                    let mut buf = vec![0u8; 4096];
                    let _ = socket.read(&mut buf).await;
                    let body = json!({ "data": [{ "id": "m-local-1" }] }).to_string();
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(reply.as_bytes()).await;
                    let _ = socket.shutdown().await;
                }
            });

            let url = format!("ws://{addr}");
            let (mut local_ws, _) = connect_async(&url).await.unwrap();
            local_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = local_ws.next().await.unwrap().unwrap();

            let (mut bridged_ws, _) = connect_async(&url).await.unwrap();
            bridged_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "bridged": true,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = bridged_ws.next().await.unwrap().unwrap();

            let (mut lent_ws, _) = connect_async(&url).await.unwrap();
            lent_ws
                .send(Message::text(
                    json!({
                        "type": "hello",
                        "protocolVersion": 1,
                        "auth": { "kind": "localCredential", "token": "secret-cred" },
                        "lent": "laptop",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            let _ = lent_ws.next().await.unwrap().unwrap();

            let endpoint_url = format!("http://{mock_addr}");
            let rpcs = [
                (
                    "p1",
                    "provider.cli.inspect.request",
                    json!({ "path": "relative/path" }),
                ),
                (
                    "p2",
                    "provider.cli.update.request",
                    json!({ "path": "relative/path" }),
                ),
                (
                    "p3",
                    "provider.endpoint_models.request",
                    json!({ "base": "codex", "endpoint": endpoint_url, "key": "" }),
                ),
                ("p4", "provider.claude.background.list.request", json!({})),
                (
                    "p5",
                    "provider.claude.background.stop.request",
                    json!({ "session": "bad" }),
                ),
            ];

            for (req_id, kind, extra) in &rpcs {
                let mut msg = extra.clone();
                msg["type"] = json!(kind);
                msg["requestId"] = json!(format!("b-{req_id}"));
                bridged_ws
                    .send(Message::text(
                        json!({ "type": "session", "message": msg }).to_string(),
                    ))
                    .await
                    .unwrap();
                let resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), bridged_ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(resp["message"]["type"], "rpc_error", "bridged {kind}");
                assert_eq!(
                    resp["message"]["payload"]["error"],
                    "This RPC is not available over bridged connections"
                );

                let mut lent_msg = extra.clone();
                lent_msg["type"] = json!(kind);
                lent_msg["requestId"] = json!(format!("l-{req_id}"));
                lent_ws
                    .send(Message::text(
                        json!({ "type": "session", "message": lent_msg }).to_string(),
                    ))
                    .await
                    .unwrap();
                let lent_resp: Value = serde_json::from_str(
                    timeout(Duration::from_secs(2), lent_ws.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(lent_resp["message"]["type"], "rpc_error", "lent {kind}");
                assert_eq!(
                    lent_resp["message"]["payload"]["error"],
                    "This computer is paired only for using the agents here"
                );
            }

            let send_local = |req_id: &str, kind: &str, mut extra: Value| {
                extra["type"] = json!(kind);
                extra["requestId"] = json!(req_id);
                json!({ "type": "session", "message": extra }).to_string()
            };

            local_ws
                .send(Message::text(send_local(
                    "loc-1",
                    "provider.cli.inspect.request",
                    json!({ "path": "relative/path" }),
                )))
                .await
                .unwrap();
            let r1: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(r1["message"]["type"], "provider.cli.inspect.response");
            assert_eq!(
                r1["message"]["payload"],
                json!({ "requestId": "loc-1", "install": null, "command": null, "latest": null })
            );

            local_ws
                .send(Message::text(send_local(
                    "loc-2",
                    "provider.cli.update.request",
                    json!({ "path": "relative/path" }),
                )))
                .await
                .unwrap();
            let r2: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(r2["message"]["type"], "provider.cli.update.response");
            assert_eq!(
                r2["message"]["payload"],
                json!({ "requestId": "loc-2", "ok": false, "error": "no such program" })
            );

            local_ws
                .send(Message::text(send_local(
                    "loc-3",
                    "provider.endpoint_models.request",
                    json!({ "base": "codex", "endpoint": format!("http://{mock_addr}"), "key": "" }),
                )))
                .await
                .unwrap();
            let r3: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(r3["message"]["type"], "provider.endpoint_models.response");
            assert_eq!(
                r3["message"]["payload"],
                json!({ "requestId": "loc-3", "ok": true, "ids": ["m-local-1"] })
            );

            local_ws
                .send(Message::text(send_local(
                    "loc-4",
                    "provider.claude.background.list.request",
                    json!({}),
                )))
                .await
                .unwrap();
            let r4: Value = serde_json::from_str(
                timeout(Duration::from_secs(20), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(
                r4["message"]["type"],
                "provider.claude.background.list.response"
            );
            assert_eq!(r4["message"]["payload"]["requestId"], "loc-4");
            assert!(r4["message"]["payload"]["sessions"].is_array());

            local_ws
                .send(Message::text(send_local(
                    "loc-5",
                    "provider.claude.background.stop.request",
                    json!({ "session": "bad" }),
                )))
                .await
                .unwrap();
            let r5: Value = serde_json::from_str(
                timeout(Duration::from_secs(5), local_ws.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(
                r5["message"]["type"],
                "provider.claude.background.stop.response"
            );
            assert_eq!(
                r5["message"]["payload"],
                json!({ "requestId": "loc-5", "ok": false, "error": "Not a session" })
            );

            let _ = http_task.await;
            let _ = local_ws.close(None).await;
            let _ = bridged_ws.close(None).await;
            let _ = lent_ws.close(None).await;
            server_task.await.unwrap();
        })
        .await;
}
