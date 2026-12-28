use super::*;

#[test]
fn a_brought_in_session_goes_on_with_what_it_ran_on() {
    let offered = [
        json!({"id":"claude-opus-5-5","thinkingOptions":[{"id":"high"},{"id":"xhigh"}]}),
        json!({"id":"claude-sonnet-4-5","thinkingOptions":[{"id":"low"},{"id":"high"}]}),
        json!({"id":"claude-haiku-4-5","thinkingOptions":[]}),
    ];
    let s = |text: &str| Some(text.to_owned());
    let asked = || (s("claude-sonnet-4-5"), s("low"));
    // Its own model and effort, over the default asked for.
    assert_eq!(
        kept_choice(s("claude-opus-5-5"), s("xhigh"), &offered, asked()),
        (s("claude-opus-5-5"), s("xhigh"))
    );
    // A dated id, as the undated one listed; an effort that model does not take: the one asked for, with its model.
    assert_eq!(
        kept_choice(s("claude-sonnet-4-5-20250929"), s("max"), &offered, asked()),
        (s("claude-sonnet-4-5"), s("low"))
    );
    // Its model, without an effort said or one the model takes: none (the CLI's own for it).
    assert_eq!(
        kept_choice(s("claude-opus-5-5"), None, &offered, asked()),
        (s("claude-opus-5-5"), None)
    );
    assert_eq!(
        kept_choice(s("claude-haiku-4-5"), s("high"), &offered, asked()),
        (s("claude-haiku-4-5"), None)
    );
    // A model no longer offered, or none said: what was asked for.
    assert_eq!(
        kept_choice(s("claude-opus-3"), s("high"), &offered, asked()),
        asked()
    );
    assert_eq!(kept_choice(None, s("high"), &offered, asked()), asked());
    assert_eq!(
        kept_choice(None, None, &offered, (None, None)),
        (None, None)
    );
    // No list kept here: the CLI's own ids as they are.
    assert_eq!(
        kept_choice(s("claude-opus-5-5"), s("xhigh"), &[], asked()),
        (s("claude-opus-5-5"), s("xhigh"))
    );
}

fn ids(models: &[Value], key: &str) -> Vec<Value> {
    models.iter().map(|model| model[key].clone()).collect()
}

#[test]
fn gemini_starts_on_the_model_its_settings_name() {
    let models = gemini(&json!({"model":{"name":"gemini-2.5-pro"}}));
    let default: Vec<_> = models
        .iter()
        .filter(|m| m["isDefault"] == true)
        .map(|m| m["id"].clone())
        .collect();
    assert_eq!(default, [json!("gemini-2.5-pro")]);
    // One it does not know is listed, second after Auto.
    let named = gemini(&json!({"model":{"name":"gemini-9-ultra"}}));
    assert_eq!(named[1]["id"], "gemini-9-ultra");
    // None named: Auto.
    assert_eq!(gemini(&Value::Null)[0]["isDefault"], true);
}

#[test]
fn claude_code_starts_on_what_its_settings_name() {
    let catalog = json!({"catalog":{"config":{
        "provider_alias_targets":{"fable":{"default":"claude-fable-5-2"}},
        "models":[
            {"id":"claude-opus-5-5","name":"Opus 5.5","thinking":{"effort_options":[
                {"id":"low","name":"Low"},{"id":"medium","name":"Medium","badge":{"message":"Recommended"}}]}},
            {"id":"claude-fable-5-2","name":"Fable 5.2","thinking":{"effort_options":[
                {"id":"medium","name":"Medium","badge":{"message":"Recommended"}},{"id":"high","name":"High"}]}},
            {"id":"claude-haiku-4-5","name":"Haiku 4.5","thinking":{}}]}}});
    let models = claude(&catalog, &json!({"model":"fable","effortLevel":"high"}));
    assert_eq!(ids(&models, "isDefault"), [false, true, false]);
    // Its effort where the model takes it, the recommended one where not.
    assert_eq!(
        ids(&models, "defaultThinkingOptionId"),
        [json!("medium"), json!("high"), Value::Null]
    );
    assert_eq!(models[1]["label"], "Fable 5.2");
    assert_eq!(
        models[0]["thinkingOptions"][1],
        json!({"id":"medium","label":"Medium"})
    );
    // Told nothing, or a model the catalog lacks: the first.
    assert_eq!(
        ids(&claude(&catalog, &Value::Null), "isDefault"),
        [true, false, false]
    );
    assert_eq!(
        ids(
            &claude(&catalog, &json!({"model":"claude-opus-5-5[1m]"})),
            "isDefault"
        ),
        [true, false, false]
    );
    assert!(claude(&Value::Null, &Value::Null).is_empty());
}

#[test]
fn codex_offers_the_speeds_its_catalog_has() {
    let catalog = json!({"models":[
        {"slug":"a","service_tiers":[{"id":"priority","name":"Fast","description":"2x speed"}]},
        {"slug":"b","service_tiers":[{"id":"priority","name":"Fast","description":"1.5x speed"},
            {"id":"ultrafast","name":"Ultrafast","description":"Fastest"}]},
        {"slug":"c"}]});
    let (speeds, configured) = codex_speeds_in(&catalog, "").unwrap();
    assert_eq!(
        speeds,
        [
            json!({"id":"priority","label":"Fast","description":""}),
            json!({"id":"ultrafast","label":"Ultrafast","description":"Fastest"})
        ]
    );
    assert_eq!(configured, "default");
    let starts = |config: &str| codex_speeds_in(&catalog, config).unwrap().1;
    assert_eq!(starts("service_tier = \"fast\"\n"), "priority");
    assert_eq!(starts("service_tier = \"ultrafast\"\n"), "ultrafast");
    assert_eq!(starts("service_tier = \"flex\"\n"), "default");
    assert_eq!(codex_speeds_in(&json!({"models":[{"slug":"c"}]}), ""), None);
    assert_eq!(
        codex_model_speeds_in(&catalog, "b").unwrap(),
        ["priority", "ultrafast"]
    );
    assert_eq!(
        codex_model_speeds_in(&catalog, "c").unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(codex_model_speeds_in(&catalog, "other"), None);
}

#[test]
fn codex_starts_on_what_its_config_names() {
    let catalog = json!({"models":[
        {"slug":"b","display_name":"B","priority":2,"default_reasoning_level":"medium",
            "supported_reasoning_levels":[{"effort":"low","description":""},{"effort":"medium"},
                {"effort":"xhigh","description":"Extra high reasoning depth"}]},
        {"slug":"hidden","visibility":"hide","priority":0},
        {"slug":"a","priority":1,"default_reasoning_level":"low","supported_reasoning_levels":[{"effort":"low"}]}]});
    let config = "model = \"b\" # chosen\nmodel_reasoning_effort = \"xhigh\"\n[profiles.x]\nmodel = \"other\"\n";
    let models = codex(&catalog, config);
    assert_eq!(ids(&models, "id"), ["a", "b"]);
    assert_eq!(ids(&models, "isDefault"), [false, true]);
    assert_eq!(ids(&models, "defaultThinkingOptionId"), ["low", "xhigh"]);
    assert_eq!(
        models[1]["thinkingOptions"][2],
        json!({"id":"xhigh","label":"Extra high","description":"Extra high reasoning depth"})
    );
    assert_eq!(
        models[1]["thinkingOptions"][0],
        json!({"id":"low","label":"Low"})
    );
    // One its catalog lacks is listed first, as what it starts on.
    let elsewhere = codex(&catalog, "model = \"deepseek\"\n");
    assert_eq!(
        (
            elsewhere[0]["id"].clone(),
            elsewhere[0]["isDefault"].clone()
        ),
        (json!("deepseek"), json!(true))
    );
    assert_eq!(ids(&codex(&catalog, ""), "isDefault"), [true, false]);
    assert_eq!(
        codex_catalog("model_catalog_json = \"mine.json\"", Path::new("/h")),
        Path::new("/h/mine.json")
    );
    assert_eq!(
        codex_catalog("", Path::new("/h")),
        Path::new("/h/models_cache.json")
    );
}

#[test]
fn codex_speeds_cache_serves_hits_and_invalidates_on_file_update() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"env": {"CODEX_HOME": dir.path().display().to_string()}});
    let catalog_v1 = json!({"models": [
        {"slug": "m1", "service_tiers": [{"id": "priority", "name": "Fast", "description": "2x"}]}
    ]});
    fs::write(dir.path().join("models_cache.json"), catalog_v1.to_string()).unwrap();
    fs::write(dir.path().join("config.toml"), "service_tier = \"fast\"\n").unwrap();

    let (speeds1, tier1) = codex_speeds(&settings).unwrap();
    assert_eq!(speeds1.len(), 1);
    assert_eq!(tier1, "priority");

    // Second call hits cache and returns identical data.
    let (speeds2, tier2) = codex_speeds(&settings).unwrap();
    assert_eq!(speeds2, speeds1);
    assert_eq!(tier2, "priority");

    // Updating `config.toml` and `models_cache.json` invalidates the mtime/size-keyed cache.
    let catalog_v2 = json!({"models": [
        {"slug": "m1", "service_tiers": [
            {"id": "priority", "name": "Fast", "description": "2x"},
            {"id": "ultrafast", "name": "Ultrafast", "description": "4x"}
        ]}
    ]});
    fs::write(dir.path().join("models_cache.json"), catalog_v2.to_string()).unwrap();
    fs::write(
        dir.path().join("config.toml"),
        "service_tier = \"ultrafast\"\n",
    )
    .unwrap();

    let (speeds3, tier3) = codex_speeds(&settings).unwrap();
    assert_eq!(speeds3.len(), 2);
    assert_eq!(tier3, "ultrafast");
}
