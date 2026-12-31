use super::{adopt, backoff, events, fill, plugged, skills_note, with_asides};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::fs;

#[test]
fn a_failing_probe_looks_later_each_time_up_to_a_quarter_hour() {
    let now = DateTime::parse_from_rfc3339("2026-12-08T10:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let soon = json!("2026-12-08T10:00:10+00:00");
    let at = |failures| {
        let later = backoff(&soon, failures, now).unwrap();
        DateTime::parse_from_rfc3339(&later)
            .unwrap()
            .signed_duration_since(now)
            .num_seconds()
    };
    assert_eq!(
        [1, 2, 3, 4, 5, 9, 99].map(at),
        [60, 120, 240, 480, 900, 900, 900]
    );
    // Its cadence already later: it is kept; not to look by itself: none.
    assert_eq!(backoff(&json!("2026-12-08T11:00:00+00:00"), 3, now), None);
    assert_eq!(backoff(&Value::Null, 3, now), None);
}

#[test]
fn a_probe_s_lines_are_events_and_anything_else_is_said() {
    let list = events(
        "{\"id\":\"a\",\"vars\":{\"url\":\"https://x/1\",\"n\":3}}\n\n{\"id\":7}\n{\"id\":\"a\"}\n",
    )
    .unwrap();
    assert_eq!(
        list,
        vec![
            json!({"id":"a","vars":{"url":"https://x/1","n":"3"}}),
            json!({"id":"7","vars":{}})
        ]
    );
    assert!(
        events("checking…\n")
            .unwrap_err()
            .starts_with("Line 1 is not JSON")
    );
    assert!(
        events("{\"vars\":{}}\n")
            .unwrap_err()
            .contains("needs an id")
    );
}

#[test]
fn a_prompt_takes_what_its_event_carries() {
    let event = json!({"id":"om_1","vars":{"url":"https://x/1","who":"Ada"}});
    assert_eq!(
        fill(
            "Review {{url}} for {{ who }} ({{id}}), not {{other}} {{",
            &event,
            &Value::Null
        ),
        "Review https://x/1 for Ada (om_1), not {{other}} {{"
    );
    // And what the automation's choices say, where the event says nothing.
    let said = json!({"rule":"Only comment.","url":"never this"});
    assert_eq!(
        fill("{{url}}: {{rule}}", &event, &said),
        "https://x/1: Only comment."
    );
    assert_eq!(
        fill("{{rule}} {{url}}", &Value::Null, &Value::Null),
        "{{rule}} {{url}}"
    );
}

/// A home with an integration (`hub`, one trigger with a choice of
/// its own) and a plugin (`watch`) whose automation that trigger starts.
fn home() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    // `words` as the file `inside` of a package, the folders on the way made.
    let put = |package: &str, inside: &str, words: &str| {
        let file = home.path().join("plugins").join(package).join(inside);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, words).unwrap();
    };
    put(
        "hub",
        crate::plugin::INTEGRATION,
        r#"{"id":"hub","name":"Hub","params":[{"name":"token","value":"t0"}],
            "triggers":[{"id":"asked","probe":"./probe","reply":"./thank","everyMs":60000,
                "params":[{"name":"repos","value":"all"}]}]}"#,
    );
    put(
        "watch",
        crate::plugin::PLUGIN,
        r#"{"id":"watch","name":"Watch","params":[{"name":"people","optional":true}]}"#,
    );
    put(
        "watch",
        &format!("automations/review/{}", crate::plugin::AUTOMATION),
        r#"{"trigger":"hub/asked","prompt":"Review {{url}}. {{rule}}","reply":"./tell","concurrency":3,
            "params":[{"name":"approve","var":"rule","type":"switch","value":false,"prompt":{"yes":"Approve it.","no":"Only comment."}}]}"#,
    );
    home
}

#[test]
fn what_a_trigger_s_choice_says_reaches_a_prompt_that_does_not_name_it() {
    let home = tempfile::tempdir().unwrap();
    // The GitHub integration as it ships.
    let manifest = home
        .path()
        .join("plugins/github")
        .join(crate::plugin::INTEGRATION);
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    fs::copy(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/github")
            .join(crate::plugin::INTEGRATION),
        manifest,
    )
    .unwrap();
    let told = |options: Value, prompt: &str| {
        let view = plugged(
            home.path(),
            &json!({"id":"a","integration":"github","trigger":"issue-opened","triggerOptions":options}),
        );
        fill(
            &with_asides(prompt, &view["asides"]),
            &json!({"id":"1","vars":{"url":"https://x/1"}}),
            &view["said"],
        )
    };
    // Off, as it is until turned on (and for one kept before the switch
    // was there): the prompt alone.
    assert_eq!(
        told(json!({"repos":""}), "Fix {{url}}."),
        "Fix https://x/1."
    );
    assert_eq!(
        told(json!({"merge":"no"}), "Fix {{url}}."),
        "Fix https://x/1."
    );
    let on = told(json!({"merge":"yes"}), "Fix {{url}}.");
    assert!(on.starts_with("Fix https://x/1.\n\n## "), "{on}");
    assert!(on.contains("gh pr merge"), "{on}");
    // Put somewhere by the prompt itself: there, and only there.
    let placed = told(json!({"merge":"yes"}), "Fix. {{ merging }} Done.");
    assert!(placed.ends_with(" Done."), "{placed}");
    assert_eq!(placed.matches("--match-head-commit").count(), 1);
}

#[test]
fn what_starts_a_run_is_the_integration_s_and_what_it_does_the_plugin_s() {
    let home = home();
    let folder = |id: &str| {
        fs::canonicalize(home.path().join("plugins").join(id))
            .unwrap()
            .display()
            .to_string()
    };
    // A trigger alone: the automation is the user's own, and the
    // integration answers for it.
    let alone = plugged(
        home.path(),
        &json!({"id":"a","integration":"hub","trigger":"asked","triggerOptions":{"repos":"acme/*"}}),
    );
    assert_eq!(alone["probe"], "./probe");
    assert_eq!(alone["reply"], "./thank");
    assert_eq!(alone["probeDir"], folder("hub"));
    assert_eq!(alone["replyDir"], folder("hub"));
    assert_eq!(alone["probeEnv"]["ARIES_PARAM_REPOS"], "acme/*");
    assert_eq!(alone["probeEnv"]["ARIES_PARAM_TOKEN"], "t0");
    assert!(alone["concurrency"].is_null());
    // Made from the plugin: it answers its own way, in its own folder,
    // told its own settings and never the integration's.
    let made = plugged(
        home.path(),
        &json!({"id":"b","integration":"hub","trigger":"asked","plugin":"watch","template":"review","options":{"approve":"yes"}}),
    );
    assert_eq!(made["probe"], "./probe");
    assert_eq!(made["probeDir"], folder("hub"));
    assert_eq!(made["probeEnv"]["ARIES_PARAM_REPOS"], "all");
    assert_eq!(made["reply"], "./tell");
    assert_eq!(made["replyDir"], folder("watch"));
    assert_eq!(made["replyEnv"]["ARIES_PARAM_APPROVE"], "yes");
    assert!(made["replyEnv"]["ARIES_PARAM_TOKEN"].is_null());
    assert!(made["probeEnv"]["ARIES_PARAM_APPROVE"].is_null());
    assert_eq!(made["concurrency"], 3);
    assert_eq!(
        made["said"]["rule"], "Approve it.",
        "under the name it gives itself in a prompt"
    );
    assert!(made["said"]["approve"].is_null());
    // Its skills come with it; an agent that has no way of its own to
    // load them is told where each is.
    assert_eq!(made["skills"], json!([]));
    assert_eq!(skills_note(&made["skills"]), "");
    let note = skills_note(
        &json!([{"id":"pair","name":"pair","description":"Pairs two accounts","file":"/p/skills/pair/SKILL.md"}]),
    );
    assert!(
        note.contains("- pair: Pairs two accounts (/p/skills/pair/SKILL.md)"),
        "{note}"
    );
    assert_eq!(made["said"]["repos"], "all");
    // Either turned off, and nothing of the automation runs.
    fs::write(home.path().join("plugins.json"), r#"{"off":["watch"]}"#).unwrap();
    let resting = plugged(
        home.path(),
        &json!({"id":"b","integration":"hub","trigger":"asked","plugin":"watch","template":"review"}),
    );
    assert_eq!(resting["off"], "Watch");
    assert!(resting["probe"].is_null() && resting["reply"].is_null());
    // One that is gone is said where a failing probe is.
    let gone = plugged(home.path(), &json!({"id":"c","integration":"nowhere"}));
    assert!(
        gone["probe"]
            .as_str()
            .unwrap()
            .contains("nowhere is not installed")
    );
    let lost = plugged(
        home.path(),
        &json!({"id":"d","integration":"hub","trigger":"other"}),
    );
    assert!(
        lost["probe"]
            .as_str()
            .unwrap()
            .contains("hub/other is not installed")
    );
}

#[test]
fn an_automation_kept_before_the_two_were_told_apart_is_carried_over() {
    let home = home();
    // What was set for the old one, some of it the plugin's own now.
    let kept = home.path().join("plugin-data/hub");
    fs::create_dir_all(&kept).unwrap();
    fs::write(
        kept.join("params.json"),
        r#"{"token":"t1","people":"ada=ada@x.io"}"#,
    )
    .unwrap();
    let mut schedules = std::collections::BTreeMap::new();
    schedules.insert(
        "old".to_owned(),
        json!({"id":"old","plugin":"hub","pluginTrigger":"asked","options":{"repos":"acme/*","approve":"yes"}}),
    );
    schedules.insert("timed".to_owned(), json!({"id":"timed","prompt":"Hello"}));
    schedules.insert(
        "new".to_owned(),
        json!({"id":"new","integration":"hub","trigger":"asked","plugin":"watch","template":"review"}),
    );
    let before = schedules["new"].clone();
    assert!(adopt(home.path(), &mut schedules));
    let old = &schedules["old"];
    assert_eq!(old["integration"], "hub");
    assert_eq!(old["trigger"], "asked");
    assert_eq!(old["triggerOptions"], json!({"repos":"acme/*"}));
    assert_eq!(old["plugin"], "watch");
    assert_eq!(old["template"], "review");
    assert_eq!(old["options"], json!({"approve":"yes"}));
    assert!(old.get("pluginTrigger").is_none());
    assert_eq!(schedules["new"], before);
    let followed: Value = serde_json::from_slice(
        &fs::read(home.path().join("plugin-data/watch/params.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        followed,
        json!({"people":"ada=ada@x.io"}),
        "only what is the plugin's own"
    );
    // Once: there is nothing left to carry over.
    assert!(!adopt(home.path(), &mut schedules));
}

#[test]
fn plugin_manifest_preserves_and_validates_orchestration_policy() {
    let home = tempfile::tempdir().unwrap();
    let put = |package: &str, inside: &str, words: &str| {
        let file = home.path().join("plugins").join(package).join(inside);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, words).unwrap();
    };
    put(
        "quiet-plug",
        crate::plugin::PLUGIN,
        r#"{"id":"quiet-plug","name":"Quiet Plugin"}"#,
    );
    put(
        "quiet-plug",
        &format!("automations/triage/{}", crate::plugin::AUTOMATION),
        r#"{"prompt":"Triage safely.","orchestration":{"allowOrchestration":false,"maxDepth":1,"maxWorkers":3}}"#,
    );
    let found = crate::plugin::find(home.path(), "quiet-plug").expect("plugin loaded");
    assert!(found["error"].is_null(), "{found}");
    let auto = &found["automations"][0];
    assert_eq!(
        auto["orchestration"],
        json!({"allowOrchestration": false, "maxDepth": 1, "maxWorkers": 3})
    );

    // `plugged()` carries the plugin's orchestration policy when the schedule omitted it,
    // and honors an explicit schedule override when present.
    let view = plugged(
        home.path(),
        &json!({"id":"s1","plugin":"quiet-plug","template":"triage"}),
    );
    assert_eq!(view["orchestration"]["allowOrchestration"], json!(false));
    let overridden = plugged(
        home.path(),
        &json!({"id":"s1","plugin":"quiet-plug","template":"triage","orchestration":{"allowOrchestration":true,"maxWorkers":1}}),
    );
    assert_eq!(
        overridden["orchestration"],
        json!({"allowOrchestration": true, "maxWorkers": 1})
    );

    // `orchestration_policy_in` resolves the plugin opt-out even for saved schedules without an explicit copy.
    let mut state = crate::state::State::default();
    state.schedules.insert(
        "s1".into(),
        json!({"id":"s1","plugin":"quiet-plug","template":"triage"}),
    );
    state.agents.insert(
        "root".into(),
        json!({"id":"root","labels":{"aries.schedule-id":"s1"}}),
    );
    let policy = super::orchestration_policy_in(Some(home.path()), &state, "root")
        .expect("automation policy");
    assert!(!policy.allow_orchestration);
    assert_eq!(policy.max_depth, 1);
    assert_eq!(policy.max_workers, 3);

    // Invalid `orchestration` in a plugin manifest is surfaced as a manifest error.
    put(
        "bad-plug",
        crate::plugin::PLUGIN,
        r#"{"id":"bad-plug","name":"Bad Plugin"}"#,
    );
    put(
        "bad-plug",
        &format!("automations/broken/{}", crate::plugin::AUTOMATION),
        r#"{"prompt":"Broken.","orchestration":{"maxDepth":256}}"#,
    );
    assert_eq!(
        super::validate_orchestration_policy(&json!({"maxDepth": 8})).unwrap(),
        json!({"maxDepth":8})
    );
    let bad = crate::plugin::find(home.path(), "bad-plug").expect("bad plugin entry");
    assert!(
        bad["error"]
            .as_str()
            .unwrap_or_default()
            .contains("Invalid orchestration.maxDepth"),
        "expected invalid orchestration error, got: {bad}"
    );
}

#[test]
fn cron_keeps_shorthand_step_syntax_compatible() {
    let now = chrono::DateTime::parse_from_rfc3339("2026-12-25T10:02:00Z")
        .unwrap()
        .with_timezone(&Utc);
    for (expression, expected) in [
        ("0/15 * * * *", "2026-12-25T10:15:00+00:00"),
        ("5/5 * * * *", "2026-12-25T10:05:00+00:00"),
        ("/10 * * * *", "2026-12-25T10:10:00+00:00"),
    ] {
        let cadence = json!({"type": "cron", "expression": expression, "timezone": "UTC"});
        assert_eq!(super::next(&cadence, now).unwrap(), expected);
    }
}
