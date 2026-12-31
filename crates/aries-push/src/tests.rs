use super::*;

fn note(kind: Kind, detail: &str) -> Note {
    Note {
        kind,
        agent: "a1".into(),
        title: "修登录页".into(),
        project: "aries".into(),
        detail: detail.into(),
        permission: None,
        schedule: None,
        worker: false,
        until: None,
    }
}

fn wants(lang: &str) -> Wants {
    Wants {
        token: "ab12".into(),
        env: "production".into(),
        lang: lang.into(),
        ..Default::default()
    }
}

#[test]
fn a_push_names_the_app_only_when_the_device_did() {
    let s = Summary::default();
    let named = Wants {
        app: "dev.aries.app".into(),
        ..wants("en")
    };
    let pushes = |w: &Wants| {
        vec![
            note_push("m", &note(Kind::Finished, "x"), w),
            notes_push(
                "m",
                &[note(Kind::Finished, "x"), note(Kind::Failed, "y")],
                w,
            )
            .unwrap(),
            usage_push("m", "Claude · Weekly", 90, None, w),
            activity_push("m", "cd34", ActivityEvent::Update, &s, w, None, 1000),
        ]
    };
    for p in pushes(&named) {
        assert_eq!(p["app"], "dev.aries.app");
    }
    for p in pushes(&wants("en")) {
        assert!(p.get("app").is_none());
    }
}

#[test]
fn what_is_sealed_opens_only_with_the_receiver_s_secret() {
    let (secret, public) = keypair();
    let sealed = seal(&public, "你好 hello".as_bytes());
    assert_eq!(
        open(&secret, &sealed).as_deref(),
        Some("你好 hello".as_bytes())
    );
    assert_eq!(open(&keypair().0, &sealed), None);
    assert_eq!(open(&secret, "short"), None);
    // Each seal is its own.
    assert_ne!(sealed, seal(&public, "你好 hello".as_bytes()));
}

#[test]
fn a_finished_turn_says_its_project_and_its_reply_s_first_words() {
    // As Lody's: the conversation, then the project, then what it said; a
    // turn that finished says no state of its own.
    let p = note_push(
        "mac1",
        &note(Kind::Finished, "The tests pass now.\nI fixed the redirect."),
        &wants("zh"),
    );
    assert_eq!(p["title"], "修登录页");
    assert_eq!(
        p["body"],
        "aries\nThe tests pass now. I fixed the redirect."
    );
    assert_eq!(
        (p["category"].as_str(), p["thread"].as_str()),
        (Some("FINISHED"), Some("a1"))
    );
    assert_eq!(p["data"], json!({ "host": "mac1", "agent": "a1" }));
    let failed = note_push("mac1", &note(Kind::Failed, "exit code 101"), &wants("en"));
    assert_eq!(
        (failed["body"].as_str(), failed["category"].as_str()),
        (
            Some("Execution failed · aries\nexit code 101"),
            Some("ATTENTION")
        )
    );
    assert_eq!(
        note_push("m", &note(Kind::Failed, ""), &wants("zh"))["body"],
        "执行失败 · aries"
    );
    // Nothing at all to say: where to see it.
    let bare = Note {
        project: String::new(),
        title: " ".into(),
        ..note(Kind::Finished, "")
    };
    let p = note_push("m", &bare, &wants("zh"));
    assert_eq!(
        (p["title"].as_str(), p["body"].as_str()),
        (Some("未命名对话"), Some("打开对话查看详情。"))
    );
}

#[test]
fn one_the_usage_limit_stopped_says_when_it_goes_on_not_that_it_failed() {
    let limited = Note {
        until: Some("15:00".into()),
        ..note(Kind::Limited, "You've hit your 5-hour limit")
    };
    let zh = note_push("mac1", &limited, &wants("zh"));
    assert_eq!(
        (zh["body"].as_str(), zh["category"].as_str()),
        (Some("用量限制 · aries\n15:00 自动继续"), Some("ATTENTION"))
    );
    assert_eq!(
        note_push("m", &limited, &wants("en"))["body"],
        "Usage limit · aries\nContinues by itself at 15:00"
    );
    // No time to say: what the provider said.
    assert_eq!(
        note_push(
            "m",
            &note(Kind::Limited, "You've hit your 5-hour limit"),
            &wants("en")
        )["body"],
        "Usage limit · aries\nYou've hit your 5-hour limit"
    );
    assert_eq!(
        note_push(
            "m",
            &limited,
            &Wants {
                hide: true,
                ..wants("zh")
            }
        )["body"],
        "用量限制"
    );
    // Heard where a failure is.
    let off = Events::from_json(Some(&json!({ "attention": false })));
    assert!(Events::default().wants(Kind::Limited) && !off.wants(Kind::Limited));
}

#[test]
fn an_automation_s_run_says_it_is_one_and_names_it() {
    let run = Note {
        schedule: Some("GitHub PR 值守".into()),
        ..note(Kind::Failed, "boom")
    };
    assert_eq!(
        note_push("m", &run, &wants("zh"))["body"],
        "自动化执行失败 · aries · GitHub PR 值守\nboom"
    );
    // Named as its conversation is: once.
    let same = Note {
        schedule: Some("修登录页".into()),
        ..note(Kind::Permission, "npm test")
    };
    assert_eq!(
        note_push("m", &same, &wants("en"))["body"],
        "Automation needs approval · aries\nnpm test"
    );
}

#[test]
fn an_approval_names_its_command_and_keeps_its_id_for_the_actions() {
    let asking = Note {
        permission: Some("p1".into()),
        ..note(Kind::Permission, "npm  test\n--watch")
    };
    let p = note_push("mac1", &asking, &wants("zh-Hans"));
    assert_eq!(p["body"], "需要授权 · aries\nnpm test --watch");
    assert_eq!(p["category"], "PERMISSION");
    assert_eq!(
        p["data"],
        json!({ "host": "mac1", "agent": "a1", "permission": "p1" })
    );
    let q = note_push("mac1", &note(Kind::Question, "Which branch?"), &wants("en"));
    assert_eq!(
        (q["body"].as_str(), q["category"].as_str()),
        (
            Some("Answer needed · aries\nWhich branch?"),
            Some("ATTENTION")
        )
    );
}

#[test]
fn a_hidden_push_says_nothing_of_the_work() {
    let asking = Note {
        permission: Some("p1".into()),
        ..note(Kind::Permission, "rm -rf build")
    };
    let p = note_push(
        "mac1",
        &asking,
        &Wants {
            hide: true,
            ..wants("en")
        },
    );
    assert_eq!(
        (p["title"].as_str(), p["body"].as_str()),
        (Some("Aries"), Some("Approval needed"))
    );
    assert_eq!(
        note_push(
            "m",
            &note(Kind::Finished, "secret"),
            &Wants {
                hide: true,
                ..wants("zh")
            }
        )["body"],
        "已完成"
    );
    // The action still finds its permission.
    assert_eq!(p["data"]["permission"], "p1");
    let many = notes_push(
        "m",
        &[note(Kind::Finished, "secret"), note(Kind::Finished, "x")],
        &Wants {
            hide: true,
            ..wants("en")
        },
    )
    .unwrap();
    assert!(!many.to_string().contains("修登录页") && !many.to_string().contains("secret"));
}

#[test]
fn agents_done_at_once_are_one_push() {
    let other = Note {
        agent: "a2".into(),
        title: "写周报".into(),
        ..note(Kind::Failed, "boom")
    };
    let p = notes_push("mac1", &[note(Kind::Finished, "ok"), other], &wants("zh")).unwrap();
    assert_eq!(p["title"], "2 个 agent 有了结果");
    assert_eq!(p["body"], "修登录页\n写周报（执行失败）");
    assert_eq!(
        (p["category"].as_str(), p["collapse"].as_str()),
        (Some("AGENTS"), Some("finished"))
    );
    // One alone is its own push; none, none.
    let waits = Note {
        agent: "a3".into(),
        title: "整理文档".into(),
        until: Some("15:00".into()),
        ..note(Kind::Limited, "")
    };
    let p = notes_push(
        "mac1",
        &[note(Kind::Finished, "ok"), waits.clone()],
        &wants("zh"),
    )
    .unwrap();
    assert_eq!(
        (p["title"].as_str(), p["body"].as_str()),
        (
            Some("2 个 agent 有了结果"),
            Some("修登录页\n整理文档（用量限制）")
        )
    );
    assert_eq!(
        notes_push("mac1", &[note(Kind::Finished, "ok"), waits], &wants("en")).unwrap()["body"],
        "修登录页\n整理文档 (usage limit)"
    );
    assert_eq!(
        notes_push("mac1", &[note(Kind::Finished, "ok")], &wants("zh")).unwrap()["thread"],
        "a1"
    );
    assert!(notes_push("mac1", &[], &wants("zh")).is_none());
}

#[test]
fn a_long_body_is_cut() {
    let p = note_push("m", &note(Kind::Permission, &"x".repeat(600)), &wants("en"));
    let body = p["body"].as_str().unwrap();
    assert!(body.chars().count() <= 240);
    assert!(
        body.starts_with("Approval needed · aries\n") && body.ends_with('…'),
        "the project kept, the command cut"
    );
}

fn row(agent: &str, stage: Stage, at: i64) -> Row {
    Row {
        agent: agent.into(),
        stage,
        title: format!("对话 {agent}"),
        provider: "claude".into(),
        detail: "npm test".into(),
        permission: None,
        at,
        until: None,
    }
}

#[test]
fn the_live_activity_shows_what_waits_first_then_what_runs() {
    let s = Summary::new(vec![
        row("done", Stage::Done, 50),
        row("r-old", Stage::Running, 10),
        row("p", Stage::Permission, 1),
        row("r-new", Stage::Running, 20),
        row("q", Stage::Question, 2),
    ]);
    assert_eq!(
        s.rows.iter().map(|r| r.agent.as_str()).collect::<Vec<_>>(),
        ["q", "p", "r-new", "r-old", "done"]
    );
    assert!(s.active());
    assert!(!Summary::new(vec![row("d", Stage::Done, 1), row("f", Stage::Failed, 2)]).active());
    let state = activity_state(&s, &wants("zh"));
    assert_eq!(
        (
            state["waiting"].as_u64(),
            state["running"].as_u64(),
            state["done"].as_u64()
        ),
        (Some(2), Some(2), Some(1))
    );
    assert_eq!(state["failed"], 0);
    assert_eq!(
        state["rows"][0],
        json!({ "id": "q", "stage": "question", "label": "需要回答", "title": "对话 q", "mark": "CC", "detail": "npm test", "permission": "", "at": 2 })
    );
    let asking = Summary::new(vec![Row {
        permission: Some("p1".into()),
        ..row("p", Stage::Permission, 1)
    }]);
    assert_eq!(
        activity_state(&asking, &wants("en"))["rows"][0]["permission"],
        "p1",
        "an approval is answered from it"
    );
    // Only what waits says what it waits on.
    assert_eq!(state["rows"][2]["detail"], "");
    let hidden = activity_state(
        &s,
        &Wants {
            hide: true,
            ..wants("en")
        },
    );
    assert!(!hidden.to_string().contains("对话 q") && !hidden.to_string().contains("npm test"));
    // Drawn in the colours of the phone's icon; an older app's says none.
    assert_eq!(
        activity_state(
            &s,
            &Wants {
                icon: "slime".into(),
                ..wants("en")
            }
        )["icon"],
        "slime"
    );
    assert_eq!(state["icon"], "");
}

#[test]
fn the_live_activity_says_how_many_of_those_that_ended_failed() {
    let s = Summary::new(vec![
        row("ok", Stage::Done, 3),
        row("boom", Stage::Failed, 2),
        row("run", Stage::Running, 1),
    ]);
    let state = activity_state(&s, &wants("zh"));
    // Both ended: an app from before `failed` counts them as it did.
    assert_eq!(
        (state["done"].as_u64(), state["failed"].as_u64()),
        (Some(2), Some(1))
    );
    assert_eq!(
        state["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["stage"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["running", "failed", "done"]
    );
}

#[test]
fn the_live_activity_shows_what_waits_for_the_usage_limit_apart_from_what_failed() {
    let limited = Row {
        until: Some(1_796_290_815),
        ..row("wait", Stage::Limited, 4)
    };
    let s = Summary::new(vec![
        row("ok", Stage::Done, 3),
        limited,
        row("boom", Stage::Failed, 2),
    ]);
    let state = activity_state(&s, &wants("en"));
    // Not among those that ended: an app from before it shows it but as a row.
    assert_eq!(
        (
            state["limited"].as_u64(),
            state["failed"].as_u64(),
            state["done"].as_u64()
        ),
        (Some(1), Some(1), Some(2))
    );
    let rows = state["rows"].as_array().unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| r["stage"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["failed", "limited", "done"]
    );
    assert_eq!(
        (&rows[1]["label"], &rows[1]["until"]),
        (&json!("Usage limit"), &json!(1_796_290_815))
    );
    assert!(rows[0].get("until").is_none());
    assert_eq!(
        activity_state(&s, &wants("zh"))["rows"][1]["label"],
        "用量限制"
    );
    // Hours may pass before it goes on: alone, no reason for a Live Activity.
    assert!(!s.active());
}

#[test]
fn a_live_activity_starts_with_its_type_and_a_word_and_ends_to_stay_a_while() {
    let s = Summary::new(vec![row("a", Stage::Running, 1)]);
    let start = activity_push(
        "mac1",
        "abcd",
        ActivityEvent::Start,
        &s,
        &wants("zh"),
        None,
        1000,
    );
    assert_eq!(start["token"], "abcd");
    let a = &start["activity"];
    assert_eq!(
        (a["event"].as_str(), a["type"].as_str()),
        (Some("start"), Some(ACTIVITY_TYPE))
    );
    assert_eq!(a["attributes"], json!({ "host": "mac1" }));
    assert_eq!(
        a["alert"],
        json!({ "title": "Aries", "body": "1 个对话运行中" })
    );
    assert_eq!(a["stale"], 1000 + 900);
    let update = activity_push(
        "mac1",
        "ef",
        ActivityEvent::Update,
        &s,
        &wants("en"),
        None,
        1000,
    );
    assert!(update["activity"].get("alert").is_none() && update["activity"].get("type").is_none());
    let end = activity_push(
        "mac1",
        "ef",
        ActivityEvent::End,
        &s,
        &wants("en"),
        None,
        1000,
    );
    assert_eq!(
        (
            end["activity"]["event"].as_str(),
            end["activity"]["dismissal"].as_i64()
        ),
        (Some("end"), Some(1000 + 900))
    );
    let asked = Row {
        permission: Some("p1".into()),
        ..row("p", Stage::Permission, 1)
    };
    assert_eq!(
        activity_alert(&asked, true),
        ("对话 p".to_owned(), "需要授权：npm test".to_owned())
    );
    assert_eq!(
        Summary::new(vec![asked, row("q", Stage::Question, 2)]).asking(),
        ["q", "p1"]
    );
}

#[test]
fn a_device_reports_its_live_activity_by_a_sealed_action() {
    let (secret, public) = keypair();
    let tokens = vec!["tok-phone".to_owned()];
    let sealed = |act: &Act| {
        seal(
            &public,
            act_json("tok-phone", 1000, act).to_string().as_bytes(),
        )
    };
    let live = Act::Activity {
        live: "abcdef01".into(),
        device: None,
    };
    assert_eq!(
        check_act(&secret, &sealed(&live), &tokens, 1000),
        Ok(("tok-phone".into(), live))
    );
    let scoped = Act::Activity {
        live: "abcdef01".into(),
        device: Some("deadbeef".into()),
    };
    assert_eq!(
        check_act(&secret, &sealed(&scoped), &tokens, 1000),
        Ok(("tok-phone".into(), scoped))
    );
    let ended = Act::Activity {
        live: String::new(),
        device: None,
    };
    assert_eq!(
        check_act(&secret, &sealed(&ended), &tokens, 1000),
        Ok(("tok-phone".into(), ended))
    );
    assert_eq!(
        check_act(
            &secret,
            &sealed(&Act::Activity {
                live: "../x".into(),
                device: None
            }),
            &tokens,
            1000
        ),
        Err("incomplete action")
    );
    assert_eq!(
        check_act(
            &secret,
            &sealed(&Act::Activity {
                live: "abcdef01".into(),
                device: Some("../bad".into())
            }),
            &tokens,
            1000
        ),
        Err("incomplete action")
    );
}

#[test]
fn a_reply_s_excerpt_leaves_markdown_out() {
    let reply = "## Done\n\nI fixed **the redirect** in `login.rs`:\n\n```rust\nfn x() {}\n```\n\n- see [the PR](https://x.y/1)\n---\n";
    assert_eq!(
        excerpt(reply),
        "I fixed the redirect in login.rs: see the PR"
    );
    assert_eq!(excerpt("# Done"), "Done", "a heading alone is kept");
    assert_eq!(excerpt("snake_case_name stays"), "snake_case_name stays");
}

#[test]
fn a_device_hears_only_what_it_turned_on() {
    let off = Events::from_json(Some(&json!({ "finished": false, "usage": false })));
    assert!(!off.wants(Kind::Finished) && !off.wants(Kind::Usage));
    assert!(off.wants(Kind::Permission) && off.wants(Kind::Question) && off.wants(Kind::Failed));
    // An older app names none: all.
    assert_eq!(Events::from_json(None), Events::default());
    assert!(Events::default().wants(Kind::Finished));
}

#[test]
fn a_subtask_s_finished_turn_is_told_only_to_a_device_that_asks() {
    let done = Note {
        worker: true,
        ..note(Kind::Finished, "ok")
    };
    // Not by default, nor to an older app that names no events.
    assert!(!Events::default().hears(&done));
    assert!(!Events::from_json(Some(&json!({ "finished": true }))).hears(&done));
    assert!(Events::default().hears(&note(Kind::Finished, "ok")));
    // What it asks or fails with is told as any other's.
    for kind in [Kind::Permission, Kind::Question, Kind::Failed] {
        assert!(Events::default().hears(&Note {
            worker: true,
            ..note(kind, "x")
        }));
    }
    let on = Events::from_json(Some(&json!({ "workers": true })));
    assert!(on.hears(&done));
    assert_eq!(on.to_json()["workers"], true);
    // With turns' ends off, a subtask's is off too.
    assert!(!Events::from_json(Some(&json!({ "finished": false, "workers": true }))).hears(&done));
}

#[test]
fn the_limit_s_push_says_when_it_runs_out() {
    let p = usage_push(
        "m",
        "Claude · Weekly",
        80,
        Some("11-16 11:09"),
        &wants("zh"),
    );
    assert_eq!(
        p["body"],
        "Claude · Weekly 已用 80%，按当前速度约 11-16 11:09 用完"
    );
    assert_eq!(p["title"], "套餐额度");
    assert_eq!(
        usage_push("m", "Codex · Weekly", 90, None, &Wants::default())["body"],
        "Codex · Weekly is at 90%"
    );
}

#[test]
fn a_lost_sign_in_s_push_names_the_integration_and_offers_no_reply() {
    let p = signed_out_push("m", "飞书", &wants("zh"));
    assert_eq!(p["title"], "飞书登录已失效");
    assert_eq!(p["category"], "USAGE");
    assert_eq!(p["data"], json!({ "host": "m" }));
    assert_eq!(
        signed_out_push("m", "Feishu", &wants("en"))["title"],
        "Feishu is signed out"
    );
}

#[test]
fn a_limit_is_news_once_as_it_passes_each_mark() {
    assert_eq!(
        (
            limit_mark(12.0),
            limit_mark(80.0),
            limit_mark(94.9),
            limit_mark(95.0),
            limit_mark(100.0)
        ),
        (0, 80, 80, 95, 95)
    );
    assert!(!limit_news(None, 80));
    assert!(limit_news(Some(0), 80));
    assert!(!limit_news(Some(80), 80));
    assert!(limit_news(Some(80), 95));
    assert!(!limit_news(Some(95), 0));
    assert!(limit_news(Some(0), 95));
}

#[test]
fn a_device_that_forgot_the_computer_is_taken_off_by_its_own_pairing_only() {
    let wants = |pairing: &str| Wants {
        token: format!("apns-{pairing}"),
        pairing: pairing.into(),
        ..Default::default()
    };
    let mut r = Record::default();
    r.register("phone", wants("tok-phone"));
    r.register("pad", wants("tok-pad"));
    assert!(!r.forget("phone", "tok-pad"), "another device's pairing");
    assert!(r.forget("phone", "tok-phone"));
    assert_eq!(
        r.devices
            .iter()
            .map(|(id, _)| id.as_str())
            .collect::<Vec<_>>(),
        ["pad"]
    );
    let (secret, public) = keypair();
    let forget = Act::Forget {
        device: "phone".into(),
    };
    let sealed = seal(
        &public,
        act_json("tok-phone", 1000, &forget).to_string().as_bytes(),
    );
    assert_eq!(
        check_act(&secret, &sealed, &["tok-phone".to_owned()], 1000),
        Ok(("tok-phone".into(), forget))
    );
}

#[test]
fn an_action_counts_only_from_a_paired_device_and_while_fresh() {
    let (secret, public) = keypair();
    let tokens = vec!["tok-phone".to_owned()];
    let act = Act::Permission {
        agent: "a1".into(),
        permission: "p1".into(),
        allow: true,
    };
    let sealed = |token: &str, at: u64, act: &Act| {
        seal(&public, act_json(token, at, act).to_string().as_bytes())
    };
    assert_eq!(
        check_act(&secret, &sealed("tok-phone", 1000, &act), &tokens, 1100),
        Ok(("tok-phone".into(), act.clone()))
    );
    assert_eq!(
        check_act(&secret, &sealed("tok-other", 1000, &act), &tokens, 1100),
        Err("not a paired device")
    );
    assert_eq!(
        check_act(
            &secret,
            &sealed("tok-phone", 1000, &act),
            &tokens,
            1000 + 601
        ),
        Err("too old")
    );
    assert_eq!(
        check_act(
            &keypair().0,
            &sealed("tok-phone", 1000, &act),
            &tokens,
            1000
        ),
        Err("not for this computer")
    );
    let reply = Act::Reply {
        agent: "a1".into(),
        text: "run the tests".into(),
    };
    assert_eq!(
        check_act(&secret, &sealed("tok-phone", 1000, &reply), &tokens, 1000),
        Ok(("tok-phone".into(), reply))
    );
    let empty = Act::Reply {
        agent: "a1".into(),
        text: "  ".into(),
    };
    assert_eq!(
        check_act(&secret, &sealed("tok-phone", 1000, &empty), &tokens, 1000),
        Err("incomplete action")
    );
}

#[test]
fn the_record_keeps_who_wants_notifications_and_the_gateway_s_first_key() {
    let mut r = Record {
        id: "mac1".into(),
        ..Default::default()
    };
    let activity = ActivityTokens {
        start: "aa11".into(),
        live: "bb22".into(),
    };
    let w = Wants {
        token: "ab".into(),
        env: "development".into(),
        app: "dev.aries.app".into(),
        lang: "zh".into(),
        icon: "synthwave".into(),
        hide: true,
        pairing: "tok".into(),
        space: Some("/s/lin".into()),
        events: Events {
            finished: false,
            ..Events::default()
        },
        activity,
    };
    assert!(r.register("dev1", w.clone()));
    assert!(!r.register("dev1", w.clone()));
    assert_eq!(Record::from_json(&r.to_json()), r);
    assert!(r.register("dev1", Wants::default()));
    assert!(r.devices.is_empty());
    r.register("dev2", w.clone());
    assert_eq!(
        (r.wanting(Some("/s/lin")), r.wanting(None)),
        (vec![w.clone()], vec![])
    );
    assert_eq!(r.spaces(), vec![Some("/s/lin".to_owned())]);
    assert!(!r.keep_only(&["tok".to_owned()]));
    assert!(r.keep_only(&["another".to_owned()]));
    assert!(r.devices.is_empty());

    let (first, other) = ([1u8; 32], [2u8; 32]);
    assert_eq!(r.gateway_key("1.2.3.4:8443", first), Some(first));
    assert_eq!(r.gateway_key("1.2.3.4:8443", first), Some(first));
    assert_eq!(r.gateway_key("1.2.3.4:8443", other), None);
    assert_eq!(
        Record::from_json(&r.to_json()).gateways,
        vec![("1.2.3.4:8443".to_owned(), first)]
    );
}

#[test]
fn each_space_has_its_own_id_at_the_gateway_and_its_own_file() {
    let r = Record {
        id: "mac1".into(),
        ..Default::default()
    };
    assert_eq!(r.space_id(None), "mac1");
    let lin = r.space_id(Some("/Users/a/.aries/spaces/lin"));
    assert!(lin.starts_with("mac1-") && lin != r.space_id(Some("/Users/a/.aries/spaces/kim")));
    assert_eq!(
        lin,
        r.space_id(Some("/Users/a/.aries/spaces/lin")),
        "steady"
    );

    let home = std::env::temp_dir().join(format!("aries-push-{}", std::process::id()));
    let file = ServiceFile {
        id: "mac1".into(),
        gateway: "1.2.3.4:8443".into(),
        tls: false,
        devices: vec![wants("zh")],
        secret: Some([7; 32]),
        tokens: vec!["tok".into()],
    };
    assert!(file.store(&home));
    assert!(!file.store(&home), "the same again: not written");
    assert_eq!(ServiceFile::load(&home), file);
    // A gateway's key is kept as first seen.
    assert_eq!(trust_gateway(&home, "gw", [1; 32]), Some([1; 32]));
    assert_eq!(trust_gateway(&home, "gw", [2; 32]), None);
    // A device that forgot the computer, for the app to take off.
    note_forgotten(&home, "phone", "tok");
    assert_eq!(
        forgotten(&home),
        vec![("phone".to_owned(), "tok".to_owned())]
    );
    clear_forgotten(&home);
    assert!(forgotten(&home).is_empty());
    // Nobody to tell: no file.
    assert!(ServiceFile::default().store(&home));
    assert_eq!(ServiceFile::load(&home), ServiceFile::default());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_gateway_is_the_relay_s_server() {
    assert_eq!(
        gateway_url("1.2.3.4:8443", false, "id=m").as_deref(),
        Some("ws://1.2.3.4:8443/push?id=m")
    );
    assert_eq!(
        gateway_url("relay.me:443", true, "to=m").as_deref(),
        Some("wss://relay.me:443/push?to=m")
    );
    assert_eq!(gateway_url("relay.paseo.sh:443", true, "id=m"), None);
    assert_eq!(gateway_url("", false, "id=m"), None);
}

#[test]
fn one_install_is_one_device_though_it_made_its_id_again() {
    let phone = |live: &str| Wants {
        activity: ActivityTokens {
            start: "aa".into(),
            live: live.into(),
        },
        pairing: "tok".into(),
        ..wants("zh")
    };
    let mut r = Record::default();
    r.register("old-id", phone(""));
    r.register(
        "other",
        Wants {
            token: "cd34".into(),
            ..wants("en")
        },
    );
    assert!(r.register("new-id", phone("bb")));
    let ids: Vec<&str> = r.devices.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(
        ids,
        ["other", "new-id"],
        "the older id of the same token goes"
    );
    // Turning it off under the new id leaves the others be.
    r.register(
        "new-id",
        Wants {
            token: String::new(),
            ..phone("")
        },
    );
    assert_eq!(r.devices.len(), 1);

    // A service's file written before that: the newest of a token is heard alone.
    let file = ServiceFile {
        devices: vec![
            phone(""),
            Wants {
                token: "cd34".into(),
                ..wants("en")
            },
            phone("bb"),
        ],
        ..Default::default()
    };
    let read = ServiceFile::from_json(&file.to_json());
    assert_eq!(
        read.devices
            .iter()
            .map(|w| (w.token.as_str(), w.activity.live.as_str()))
            .collect::<Vec<_>>(),
        [("cd34", ""), ("ab12", "bb")]
    );
}
