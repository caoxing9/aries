use std::{cell::RefCell, rc::Rc};

use aries_push::{Act, ActivityTokens, Events, Record, ServiceFile};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};

use super::{Pusher, store, take};
use crate::{
    host::{Host, Shared, dispatch},
    state::State,
};

fn test_host(home: &std::path::Path) -> Shared {
    let host = Host::new(home.to_path_buf(), State::default()).unwrap();
    Rc::new(RefCell::new(host))
}

fn register_payload(device: &str, token: &str, pairing: &str) -> Value {
    json!({
        "type": "push.register.request",
        "requestId": "req-reg",
        "device": device,
        "token": token,
        "env": "production",
        "app": "dev.aries.app",
        "lang": "en",
        "icon": "",
        "hide": false,
        "pairing": pairing,
        "space": null,
        "events": {
            "finished": true,
            "permission": true,
            "attention": true,
            "usage": true,
            "workers": false,
        },
        "activity": { "start": "", "live": "" },
    })
}

#[test]
fn events_default_to_all_except_workers_and_respect_overrides() {
    assert_eq!(
        Events::from_json(None),
        Events {
            finished: true,
            permission: true,
            attention: true,
            usage: true,
            workers: false,
        }
    );
    let custom = Events::from_json(Some(&json!({ "finished": false, "workers": true })));
    assert!(!custom.finished);
    assert!(custom.permission);
    assert!(custom.attention);
    assert!(custom.usage);
    assert!(custom.workers);
}

#[test]
fn live_activity_tokens_keep_only_valid_hex_and_default_empty() {
    assert_eq!(
        store::activity_from_json(Some(&json!({ "start": "ab12", "live": "CD34" }))),
        ActivityTokens {
            start: "ab12".into(),
            live: "CD34".into(),
        }
    );
    assert_eq!(
        store::activity_from_json(Some(&json!({ "start": "../x", "live": 7 }))),
        ActivityTokens {
            start: String::new(),
            live: String::new(),
        }
    );
    assert_eq!(
        store::activity_from_json(None),
        ActivityTokens {
            start: String::new(),
            live: String::new(),
        }
    );
}

#[test]
fn registration_persists_activity_icon_app_and_roundtrips_via_service_file() {
    let dir = tempfile::tempdir().unwrap();
    let mut pusher = Pusher::new(dir.path().to_path_buf());
    let reply = pusher
        .register_request(&json!({
            "baseId": "mac1",
            "device": "phone",
            "token": "ff",
            "env": "production",
            "app": "dev.aries.app",
            "lang": "zh",
            "icon": "slime",
            "hide": false,
            "pairing": "tok",
            "space": null,
            "events": {
                "finished": true,
                "permission": true,
                "attention": true,
                "usage": true,
                "workers": false,
            },
            "activity": { "start": "aa11", "live": "bb22" },
        }))
        .unwrap();
    assert_eq!(reply, json!({ "id": "mac1", "gateway": "", "tls": false }));

    let loaded = ServiceFile::load(dir.path());
    assert_eq!(loaded.id, "mac1");
    assert_eq!(loaded.devices.len(), 1);
    assert_eq!(
        loaded.devices[0].activity,
        ActivityTokens {
            start: "aa11".into(),
            live: "bb22".into(),
        }
    );
    assert_eq!(loaded.devices[0].icon, "slime");
    assert_eq!(loaded.devices[0].app, "dev.aries.app");

    let raw = std::fs::read_to_string(ServiceFile::path(dir.path())).unwrap();
    assert!(raw.contains(r#""activity":{"start":"aa11","live":"bb22"}"#));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(ServiceFile::path(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn register_validates_env_app_icon_and_ignores_empty_device() {
    let dir = tempfile::tempdir().unwrap();
    let mut pusher = Pusher::new(dir.path().to_path_buf());
    let empty_reply = pusher
        .register_request(&json!({
            "baseId": "mac-empty",
            "device": "",
            "token": "abc",
            "pairing": "tok",
        }))
        .unwrap();
    assert_eq!(
        empty_reply,
        json!({ "id": "mac-empty", "gateway": "", "tls": false })
    );
    assert!(pusher.file.devices.is_empty());

    pusher
        .register_request(&json!({
            "device": "dev-1",
            "token": "abc",
            "env": "sandbox",
            "app": "bad/app!id",
            "icon": "unknown-icon",
            "pairing": "tok",
        }))
        .unwrap();
    assert_eq!(pusher.file.devices.len(), 1);
    assert_eq!(pusher.file.devices[0].env, "production");
    assert_eq!(pusher.file.devices[0].app, "");
    assert_eq!(pusher.file.devices[0].icon, "");
}

#[test]
fn one_phone_replaces_old_device_id_on_same_token_and_unsubscribes_on_empty_token() {
    let dir = tempfile::tempdir().unwrap();
    let mut pusher = Pusher::new(dir.path().to_path_buf());
    let make = |device: &str, token: &str, live: &str| {
        json!({
            "device": device,
            "token": token,
            "env": "production",
            "app": "dev.aries.app",
            "lang": "zh",
            "icon": "",
            "hide": false,
            "pairing": "tok",
            "space": null,
            "events": {
                "finished": true,
                "permission": true,
                "attention": true,
                "usage": true,
                "workers": false,
            },
            "activity": { "start": "aa", "live": live },
        })
    };

    pusher.register_request(&make("old-id", "ff", "")).unwrap();
    pusher.register_request(&make("other", "ee", "")).unwrap();
    pusher
        .register_request(&make("new-id", "ff", "bb"))
        .unwrap();

    let order = |p: &Pusher| -> Vec<String> {
        p.file
            .devices
            .iter()
            .map(|w| p.device_ids.get(&w.token).cloned().unwrap_or_default())
            .collect()
    };
    assert_eq!(order(&pusher), vec!["other", "new-id"]);
    assert_eq!(pusher.file.devices[1].activity.live, "bb");

    pusher.register_request(&make("new-id", "", "")).unwrap();
    assert_eq!(order(&pusher), vec!["other"]);

    pusher.register_request(&make("other", "ee2", "")).unwrap();
    assert_eq!(order(&pusher), vec!["other"]);
    assert_eq!(pusher.file.devices.len(), 1);
    assert_eq!(pusher.file.devices[0].token, "ee2");

    let reloaded = Pusher::new(dir.path().to_path_buf());
    assert_eq!(order(&reloaded), vec!["other"]);
    assert_eq!(reloaded.file.devices[0].token, "ee2");
}

#[test]
fn sync_auth_preserves_existing_id_and_derives_space_fnv_id_from_base_id() {
    let default_dir = tempfile::tempdir().unwrap();
    let mut default_pusher = Pusher::new(default_dir.path().to_path_buf());
    let first = default_pusher
        .sync_auth_request(&json!({
            "baseId": "legacy-mac-id",
            "space": null,
            "tokens": ["t1"],
            "gateway": "relay.example.com:443",
            "tls": true,
        }))
        .unwrap();
    assert_eq!(
        first,
        json!({
            "id": "legacy-mac-id",
            "gateway": "relay.example.com:443",
            "tls": true,
            "forgotten": [],
        })
    );

    let second = default_pusher
        .sync_auth_request(&json!({
            "baseId": "different-base-id",
            "space": "/Users/me/.aries/spaces/other",
            "tokens": ["t1"],
            "gateway": "",
            "tls": true,
        }))
        .unwrap();
    assert_eq!(
        second,
        json!({
            "id": "legacy-mac-id",
            "gateway": "",
            "tls": false,
            "forgotten": [],
        })
    );

    let space_dir = tempfile::tempdir().unwrap();
    let mut space_pusher = Pusher::new(space_dir.path().to_path_buf());
    let space_path = "/Users/me/.aries/spaces/lin";
    let expected = Record {
        id: "legacy-mac-id".into(),
        ..Default::default()
    }
    .space_id(Some(space_path));
    let space_reply = space_pusher
        .sync_auth_request(&json!({
            "baseId": "legacy-mac-id",
            "space": space_path,
            "tokens": ["t1"],
            "gateway": "relay.paseo.sh:443",
            "tls": true,
        }))
        .unwrap();
    assert_eq!(space_reply["id"], expected);
    assert_eq!(space_reply["gateway"], "");
    assert_eq!(space_reply["tls"], false);

    let fresh_dir = tempfile::tempdir().unwrap();
    let mut fresh_pusher = Pusher::new(fresh_dir.path().to_path_buf());
    let fresh_reply = fresh_pusher
        .sync_auth_request(&json!({
            "baseId": null,
            "space": null,
            "tokens": [],
            "gateway": "",
            "tls": false,
        }))
        .unwrap();
    let generated_id = fresh_reply["id"].as_str().unwrap().to_owned();
    assert_eq!(generated_id.len(), 32);
    assert!(generated_id.bytes().all(|b| b.is_ascii_hexdigit()));

    let restarted = Pusher::new(fresh_dir.path().to_path_buf());
    assert_eq!(restarted.file.id, generated_id);
}

#[test]
fn sync_auth_updates_secret_and_prunes_revoked_pairings_with_keep_only() {
    let dir = tempfile::tempdir().unwrap();
    let mut pusher = Pusher::new(dir.path().to_path_buf());
    pusher
        .register_request(&register_payload("dev-1", "tok-1", "pair-1"))
        .unwrap();
    pusher
        .register_request(&register_payload("dev-2", "tok-2", "pair-2"))
        .unwrap();

    let (secret, _) = aries_push::keypair();
    let secret_b64 = B64.encode(secret);
    pusher
        .sync_auth_request(&json!({
            "secret": secret_b64,
            "tokens": ["pair-2"],
            "gateway": "127.0.0.1:8443",
            "tls": false,
        }))
        .unwrap();

    assert_eq!(pusher.file.secret, Some(secret));
    assert_eq!(pusher.file.tokens, vec!["pair-2"]);
    assert_eq!(pusher.file.devices.len(), 1);
    assert_eq!(pusher.file.devices[0].token, "tok-2");
    assert_eq!(
        pusher.device_ids.get("tok-2").map(String::as_str),
        Some("dev-2")
    );
    assert!(!pusher.device_ids.contains_key("tok-1"));

    assert!(
        pusher
            .sync_auth_request(&json!({ "secret": "not-valid-base64!!!" }))
            .is_err()
    );

    pusher
        .sync_auth_request(&json!({ "secret": null, "gateway": null, "tls": false }))
        .unwrap();
    assert_eq!(pusher.file.secret, None);
    assert_eq!(pusher.file.gateway, "");
    assert!(!pusher.file.tls);
}

#[test]
fn act_forget_removes_device_publishes_event_and_drains_on_sync_auth() {
    let dir = tempfile::tempdir().unwrap();
    let shared = test_host(dir.path());
    let mut rx = shared.borrow().events.subscribe();

    dispatch(&shared, &register_payload("dev-1", "tok-1", "shared-pair")).unwrap();
    dispatch(&shared, &register_payload("dev-2", "tok-2", "shared-pair")).unwrap();

    take(
        &shared,
        "shared-pair",
        Act::Forget {
            device: "dev-1".into(),
        },
    );

    let event = rx.try_recv().unwrap();
    let parsed: Value = serde_json::from_str(event.text.as_str()).unwrap();
    assert_eq!(parsed["message"]["type"], "push.forgotten");
    assert_eq!(
        parsed["message"]["payload"],
        json!({ "device": "dev-1", "pairing": "shared-pair" })
    );

    {
        let host = shared.borrow();
        assert_eq!(host.push.file.devices.len(), 1);
        assert_eq!(host.push.file.devices[0].token, "tok-2");
    }

    let restarted = test_host(dir.path());
    let sync_reply = dispatch(
        &restarted,
        &json!({
            "type": "push.sync_auth.request",
            "requestId": "sync-1",
            "tokens": ["shared-pair"],
            "gateway": "",
            "tls": false,
        }),
    )
    .unwrap();
    assert_eq!(sync_reply["message"]["type"], "push.sync_auth.response");
    assert_eq!(sync_reply["message"]["payload"]["requestId"], "sync-1");
    assert_eq!(
        sync_reply["message"]["payload"]["forgotten"],
        json!([{ "device": "dev-1", "pairing": "shared-pair" }])
    );

    let second_sync = dispatch(
        &restarted,
        &json!({
            "type": "push.sync_auth.request",
            "requestId": "sync-2",
            "tokens": ["shared-pair"],
            "gateway": "",
            "tls": false,
        }),
    )
    .unwrap();
    assert_eq!(second_sync["message"]["payload"]["forgotten"], json!([]));
    assert_eq!(restarted.borrow().push.file.devices.len(), 1);
    assert_eq!(restarted.borrow().push.file.devices[0].token, "tok-2");
}

#[test]
fn act_forget_removes_legacy_untracked_device_entry_matching_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = ServiceFile {
        id: "mac-legacy".into(),
        devices: vec![aries_push::Wants {
            token: "legacy-tok".into(),
            pairing: "legacy-pair".into(),
            ..Default::default()
        }],
        tokens: vec!["legacy-pair".into()],
        ..Default::default()
    };
    legacy.store(dir.path());

    let shared = test_host(dir.path());
    take(
        &shared,
        "legacy-pair",
        Act::Forget {
            device: "dev-legacy".into(),
        },
    );
    assert!(shared.borrow().push.file.devices.is_empty());
    assert!(ServiceFile::load(dir.path()).devices.is_empty());
}

#[test]
fn sync_auth_drains_legacy_push_forgotten_file_and_preserves_other_registrations() {
    let dir = tempfile::tempdir().unwrap();
    let mut pusher = Pusher::new(dir.path().to_path_buf());
    pusher
        .register_request(&register_payload("dev-old", "tok-old", "pair-old"))
        .unwrap();
    pusher
        .register_request(&register_payload("dev-new", "tok-new", "pair-new"))
        .unwrap();

    std::fs::write(
        dir.path().join("push-forgotten.json"),
        json!([{ "device": "dev-old", "pairing": "pair-old" }]).to_string(),
    )
    .unwrap();

    let reply = pusher
        .sync_auth_request(&json!({
            "tokens": ["pair-old", "pair-new"],
            "gateway": "",
            "tls": false,
        }))
        .unwrap();
    assert_eq!(
        reply["forgotten"],
        json!([{ "device": "dev-old", "pairing": "pair-old" }])
    );
    assert!(!dir.path().join("push-forgotten.json").exists());
    assert_eq!(pusher.file.devices.len(), 1);
    assert_eq!(pusher.file.devices[0].token, "tok-new");

    let persisted = ServiceFile::load(dir.path());
    assert_eq!(persisted.devices.len(), 1);
    assert_eq!(persisted.devices[0].token, "tok-new");
}

#[test]
fn write_failure_returns_error_and_subsequent_retry_persists_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = ServiceFile::path(dir.path());
    std::fs::create_dir_all(&blocker).unwrap();

    let mut pusher = Pusher::new(dir.path().to_path_buf());
    assert!(
        pusher
            .register_request(&register_payload("phone-1", "t1", "pair-1"))
            .is_err()
    );
    assert!(pusher.file.devices.is_empty());

    std::fs::remove_dir_all(&blocker).unwrap();
    pusher
        .register_request(&register_payload("phone-1", "t1", "pair-1"))
        .unwrap();
    let persisted = ServiceFile::load(dir.path());
    assert_eq!(persisted.devices.len(), 1);
    assert_eq!(persisted.devices[0].token, "t1");
}

#[tokio::test]
async fn register_and_sync_auth_refresh_running_gateway_target_immediately() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let shared = test_host(dir.path());
            super::start(&shared);
            assert!(shared.borrow().push.gateway_task.is_some());
            assert_eq!(shared.borrow().push.gateway_target, None);

            dispatch(
                &shared,
                &json!({
                    "type": "push.sync_auth.request",
                    "requestId": "gw-1",
                    "baseId": "mac-gw",
                    "tokens": ["pair-1"],
                    "gateway": "127.0.0.1:19999",
                    "tls": false,
                }),
            )
            .unwrap();
            assert_eq!(shared.borrow().push.gateway_target, None);

            let reg = dispatch(&shared, &register_payload("phone-1", "t1", "pair-1")).unwrap();
            assert_eq!(reg["message"]["type"], "push.register.response");
            assert_eq!(
                reg["message"]["payload"],
                json!({
                    "requestId": "req-reg",
                    "id": "mac-gw",
                    "gateway": "127.0.0.1:19999",
                    "tls": false,
                })
            );
            assert_eq!(
                shared.borrow().push.gateway_target,
                Some(aries_push::gateway::Target {
                    endpoint: "127.0.0.1:19999".into(),
                    tls: false,
                    id: "mac-gw".into(),
                })
            );

            if let Some(task) = shared.borrow_mut().push.gateway_task.take() {
                task.abort();
            }
        })
        .await;
}
