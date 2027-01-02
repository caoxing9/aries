use super::{
    Peer, desk, is_folder_ask,
    run::{Ended, ended_as, folder_answer, folder_card, may_become, wait_before},
    settle::Want,
    sweep,
};
use serde_json::json;
use std::time::Duration;

fn peer(id: &str, name: &str) -> Peer {
    Peer {
        id: id.into(),
        name: name.into(),
        trusted: false,
    }
}

fn want(mode: &str, read_only: bool) -> Want {
    Want {
        peer: peer("h1", "Mini"),
        worker: "w1".into(),
        folder: "/web".into(),
        read_only,
        provider: "claude".into(),
        model: None,
        thinking: None,
        mode: mode.into(),
    }
}

#[test]
fn a_computer_is_named_by_its_id_or_by_a_name_only_it_has() {
    let peers = [
        peer("h1", "Mini"),
        peer("h2", "Studio"),
        peer("h3", "studio"),
    ];
    assert_eq!(desk::pick(&peers, "mini").unwrap().id, "h1");
    assert_eq!(desk::pick(&peers, "h3").unwrap().id, "h3");
    let twice = desk::pick(&peers, "Studio").unwrap_err();
    assert!(twice.contains("h2, h3"), "{twice}");
    let unknown = desk::pick(&peers, "min").unwrap_err();
    assert!(unknown.contains("Mini, Studio, studio"), "{unknown}");
    let none = desk::pick(&[], "Mini").unwrap_err();
    assert!(none.contains("Settings → Connections"), "{none}");
    let closed = desk::find("Mini").unwrap_err();
    assert!(closed.contains("desktop app is not open"), "{closed}");
}

#[test]
fn a_command_that_asks_is_shown_with_what_it_may_do() {
    let ask =
        json!({"kind":"command","text":"pnpm i","cwd":"api","folder":"/web","warning":"careful"});
    let card = folder_card("folder:1", &peer("h1", "Mini"), &ask);
    assert!(is_folder_ask(&card));
    assert_eq!(card["detail"]["cwd"], "/web/api");
    assert_eq!(card["warning"], "careful");
    let ids = |card: &serde_json::Value| {
        let actions = card["actions"].as_array().unwrap();
        actions.iter().map(|a| a["id"].clone()).collect::<Vec<_>>()
    };
    assert_eq!(ids(&card), ["once", "always", "no"]);
    let mut online = ask.clone();
    online["network"] = json!(true);
    let card = folder_card("folder:1", &peer("h1", "Mini"), &online);
    assert_eq!(ids(&card), ["once", "no"]);
    let read = json!({"kind":"read","text":".env","folder":"/web"});
    let card = folder_card("folder:1", &peer("h1", "Mini"), &read);
    assert_eq!(card["detail"]["filePath"], ".env");
    assert_eq!(ids(&card), ["once", "no"]);
}

#[test]
fn only_an_allow_lets_it_through() {
    let said = |v: serde_json::Value| folder_answer(&v);
    assert_eq!(said(json!({"behavior":"allow"})), "once");
    assert_eq!(
        said(json!({"behavior":"allow","selectedActionId":"always"})),
        "always"
    );
    assert_eq!(
        said(json!({"behavior":"deny","selectedActionId":"always"})),
        "no"
    );
    assert_eq!(said(json!({})), "no");
}

#[test]
fn the_other_computer_cannot_raise_the_mode_to_ask_nothing() {
    assert!(may_become(&want("plan", false), "acceptEdits"));
    assert!(!may_become(&want("plan", false), "bypassPermissions"));
    assert!(may_become(
        &want("bypassPermissions", false),
        "bypassPermissions"
    ));
    assert!(!may_become(&want("plan", true), "acceptEdits"));
    assert!(want("bypassPermissions", false).unasked());
    assert!(!want("bypassPermissions", true).unasked());
    assert!(!want("acceptEdits", false).unasked());
}

#[test]
fn what_was_left_there_is_looked_after_soon_then_seldom() {
    let waits: Vec<u64> = (0..8)
        .map(|tries| sweep::wait_after(tries).as_secs())
        .collect();
    assert_eq!(waits, [2, 4, 8, 16, 32, 60, 60, 60]);
}

#[test]
fn it_waits_longer_each_time_but_never_too_long() {
    let waits: Vec<Duration> = (1..=12).map(wait_before).collect();
    assert!(waits.is_sorted());
    assert!(waits[0] <= Duration::from_secs(2));
    assert!(waits[11] <= Duration::from_secs(64));
}

#[test]
fn a_turn_cut_short_there_did_not_complete() {
    let ended = |agent: serde_json::Value| ended_as(&agent);
    assert_eq!(
        ended(json!({"execution":{"phase":"completed"}})),
        Ended::Completed
    );
    assert_eq!(ended(json!({})), Ended::Completed);
    assert_eq!(
        ended(json!({"execution":{"phase":"canceled"}})),
        Ended::Canceled
    );
    assert_eq!(
        ended(json!({"execution":{"phase":"failed","detail":"It restarted"}})),
        Ended::Failed("It restarted".into())
    );
    assert_eq!(
        ended(json!({"lastError":"No model","execution":{"phase":"failed"}})),
        Ended::Failed("No model".into())
    );
}

#[test]
fn a_folder_just_lent_anew_to_a_worker_at_work_is_not_taken_back() {
    let worker = json!({"archivedAt":null,"agentHost":{"place":"p0"}});
    assert!(!desk::is_left_by(&worker, &json!("p1")));
    let back_local = json!({"archivedAt":null});
    assert!(desk::is_left_by(&back_local, &json!("p0")));
    let mut over = worker;
    over["archivedAt"] = json!("2026-01-01T00:00:00Z");
    assert!(desk::is_left_by(&over, &json!("p1")));
    assert!(!desk::is_left_by(&over, &json!("p0")));
}
