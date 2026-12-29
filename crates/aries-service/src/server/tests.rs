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
