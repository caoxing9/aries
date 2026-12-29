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

#[test]
fn claude_catalog_preserves_order_main_section_and_effort_options() {
    let catalog = json!({"catalog":{"config":{"models":[
        {"id":"claude-opus-5-5","name":"Opus 5.5","section":"main","thinking":{"effort_options":[
            {"id":"low","name":"Low"},
            {"id":"medium","name":"Medium","badge":{"message":"Recommended"}},
            {"id":"xhigh","name":"Extra"}
        ]}},
        {"id":"claude-fable-5-2","name":"Fable 5.2","section":"main"},
        {"id":"claude-opus-5","name":"Opus 5","section":"overflow"},
        {"name":"no id"}
    ]}}});
    let list = claude(&catalog, &Value::Null);
    let summary: Vec<(&str, bool)> = list
        .iter()
        .map(|m| (m["id"].as_str().unwrap(), m["isMain"].as_bool().unwrap()))
        .collect();
    assert_eq!(
        summary,
        [
            ("claude-opus-5-5", true),
            ("claude-fable-5-2", true),
            ("claude-opus-5", false),
        ]
    );
    assert_eq!(
        list[0]["thinkingOptions"],
        json!([
            {"id":"low","label":"Low"},
            {"id":"medium","label":"Medium"},
            {"id":"xhigh","label":"Extra"}
        ])
    );
    assert_eq!(list[0]["defaultThinkingOptionId"], json!("medium"));
    assert!(claude(&json!({}), &Value::Null).is_empty());
}

#[test]
fn codex_catalog_orders_by_priority_and_reads_client_version_and_path() {
    let catalog = json!({"client_version":"0.171.0","models":[
        {"slug":"gpt-6-sol","display_name":"GPT-6-Sol","visibility":"list","priority":5,"default_reasoning_level":"medium","supported_reasoning_levels":[
            {"effort":"low","description":""},
            {"effort":"high"},
            {"effort":"xhigh","description":"Extra high reasoning depth"},
            {"effort":"max"}
        ]},
        {"slug":"codex-auto-review","display_name":"Codex Auto Review","visibility":"hide","priority":1},
        {"slug":"gpt-6.1-sol","display_name":"GPT-6.1-Sol","visibility":"list","priority":1,"service_tiers":[
            {"id":"priority","name":"Fast","description":"2x speed"},
            {"id":"ultrafast","name":"Ultrafast"}
        ]}
    ]});
    let list = codex(&catalog, "");
    assert_eq!(ids(&list, "id"), ["gpt-6.1-sol", "gpt-6-sol"]);
    assert_eq!(
        list[1]["thinkingOptions"],
        json!([
            {"id":"low","label":"Low"},
            {"id":"high","label":"High"},
            {"id":"xhigh","label":"Extra high","description":"Extra high reasoning depth"},
            {"id":"max","label":"Max"}
        ])
    );
    assert_eq!(list[0]["thinkingOptions"], json!([]));
    assert_eq!(
        list[0]["speedOptions"],
        json!([
            {"id":"priority","label":"Fast","description":"2x speed"},
            {"id":"ultrafast","label":"Ultrafast","description":""}
        ])
    );
    assert_eq!(list[1]["speedOptions"], json!([]));
    assert_eq!(
        codex_catalog_client_in(&json!({"client_version":"0.171.0","models":[]})),
        Some("0.171.0".to_owned())
    );
    assert_eq!(
        codex_catalog_client_in(&json!({"client_version":"  ","models":[]})),
        None
    );
    assert_eq!(
        codex_catalog_with_home("", Path::new("/h/.codex"), Path::new("/h")),
        Path::new("/h/.codex/models_cache.json")
    );
    assert_eq!(
        codex_catalog_with_home(
            "model_catalog_json = \"/a/b.json\"\n",
            Path::new("/h/.codex"),
            Path::new("/h")
        ),
        Path::new("/a/b.json")
    );
    assert_eq!(
        codex_catalog_with_home(
            "model_catalog_json='cat.json'",
            Path::new("/h/.codex"),
            Path::new("/h")
        ),
        Path::new("/h/.codex/cat.json")
    );
    assert_eq!(
        codex_catalog_with_home(
            "model_catalog_json = \"~/custom/cat.json\"",
            Path::new("/h/.codex"),
            Path::new("/h")
        ),
        Path::new("/h/custom/cat.json")
    );
}

#[test]
fn claude_configured_models_surface_first_and_demote_catalog_on_custom_endpoint() {
    let settings = json!({"env":{
        "ANTHROPIC_BASE_URL":"https://example.test",
        "ANTHROPIC_MODEL":"glm-4.6",
        "ANTHROPIC_DEFAULT_SONNET_MODEL":"glm-4.6",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL":"glm-4.5-air"
    }});
    let (configured, another) = claude_configured(&settings);
    assert!(another);
    assert_eq!(configured, ["glm-4.6", "glm-4.5-air"]);

    let catalog = json!({"catalog":{"config":{"models":[
        {"id":"claude-opus","name":"Claude Opus","section":"main","thinking":{"effort_options":[{"id":"high","name":"High"}]}}
    ]}}});
    let merged = claude(&catalog, &settings);
    let summary: Vec<(&str, bool, bool)> = merged
        .iter()
        .map(|m| {
            (
                m["id"].as_str().unwrap(),
                m["isMain"].as_bool().unwrap(),
                m["isDefault"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("glm-4.6", true, true),
            ("glm-4.5-air", true, false),
            ("claude-opus", false, false),
        ]
    );

    let same_endpoint = json!({"env":{"ANTHROPIC_DEFAULT_OPUS_MODEL":"claude-opus-old"}});
    let catalog_two = json!({"catalog":{"config":{"models":[
        {"id":"claude-sonnet","name":"Claude Sonnet","section":"main"},
        {"id":"claude-opus-old","name":"Claude Opus Old","section":"overflow","thinking":{"effort_options":[{"id":"high","name":"High"}]}}
    ]}}});
    let promoted = claude(&catalog_two, &same_endpoint);
    assert_eq!(ids(&promoted, "id"), ["claude-opus-old", "claude-sonnet"]);
    assert_eq!(ids(&promoted, "isMain"), [true, true]);
    assert_eq!(promoted[0]["label"], "Claude Opus Old");
    assert_eq!(
        promoted[0]["thinkingOptions"],
        json!([{"id":"high","label":"High"}])
    );

    let base_url_only = json!({"env":{"ANTHROPIC_BASE_URL":"https://example.test"}});
    assert_eq!(ids(&claude(&catalog, &base_url_only), "isMain"), [true]);

    let configured_only = claude(&Value::Null, &settings);
    assert_eq!(ids(&configured_only, "id"), ["glm-4.6", "glm-4.5-air"]);
    assert_eq!(ids(&configured_only, "isMain"), [true, true]);
    assert_eq!(ids(&configured_only, "isDefault"), [true, false]);

    let codex_switched = codex(
        &Value::Null,
        "model = \"deepseek-chat\" # switched\nmodel_reasoning_effort = \"high\"\n\n[x]\nmodel = \"no\"\n",
    );
    assert_eq!(codex_switched.len(), 1);
    assert_eq!(codex_switched[0]["id"], "deepseek-chat");
    assert_eq!(codex_switched[0]["defaultThinkingOptionId"], "high");
    assert_eq!(
        codex_switched[0]["thinkingOptions"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(codex(&Value::Null, "[profiles.a]\nmodel = \"p\"\n").is_empty());
}

#[test]
fn codex_catalog_client_version_uses_cache_and_invalidates_on_update() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"env": {"CODEX_HOME": dir.path().display().to_string()}});
    fs::write(
        dir.path().join("models_cache.json"),
        json!({"client_version": "0.171.0", "models": []}).to_string(),
    )
    .unwrap();
    assert_eq!(
        codex_catalog_client_version(&settings),
        Some("0.171.0".to_owned())
    );
    assert_eq!(
        codex_catalog_client_version(&settings),
        Some("0.171.0".to_owned())
    );

    fs::write(
        dir.path().join("models_cache.json"),
        json!({"client_version": "0.172.0", "models": [{"slug": "m1"}]}).to_string(),
    )
    .unwrap();
    assert_eq!(
        codex_catalog_client_version(&settings),
        Some("0.172.0".to_owned())
    );
}

#[test]
fn keep_claude_marks_saved_models_as_main() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"env": {"CLAUDE_CONFIG_DIR": dir.path().display().to_string()}});
    keep_claude(
        &settings,
        &json!([
            {"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","description":"Opus 5.5 · Complex","supportedEffortLevels":["high"]}
        ]),
    )
    .unwrap();
    let saved = read(dir.path().join("cache").join(CLAUDE_SAID));
    let models = claude(&saved, &Value::Null);
    assert_eq!(models.len(), 1);
    assert_eq!(models[0]["id"], "claude-opus-5-5");
    assert_eq!(models[0]["isMain"], true);
}

#[test]
fn sectionless_claude_catalog_marks_all_models_as_main() {
    let legacy_said = json!({"catalog":{"config":{"models":[
        {"id":"claude-opus-4-6","name":"Opus 4.6"},
        {"id":"claude-sonnet-4-6","name":"Sonnet 4.6"}
    ]}}});
    let models = claude(&legacy_said, &Value::Null);
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["isMain"], true);
    assert_eq!(models[1]["isMain"], true);
}

#[test]
fn anthropic_base_url_and_env_model_override_legacy_model_default_and_merge_provider_env() {
    let catalog = json!({"catalog":{"config":{
        "provider_alias_targets": {"opus": {"default": "claude-opus-4-6"}},
        "models":[
            {"id":"claude-opus-4-6","name":"Opus 4.6","section":"main"},
            {"id":"claude-sonnet-4-6","name":"Sonnet 4.6","section":"main"}
        ]
    }}});
    let own = json!({
        "model": "opus",
        "env": {
            "ANTHROPIC_BASE_URL": "https://proxy.example.com",
            "ANTHROPIC_MODEL": "glm-4.6"
        }
    });
    let models = claude(&catalog, &own);
    assert_eq!(models[0]["id"], "glm-4.6");
    assert_eq!(models[0]["isDefault"], true);
    assert_eq!(models[0]["isMain"], true);
    assert_eq!(models[1]["id"], "claude-opus-4-6");
    assert_eq!(models[1]["isDefault"], false);
    assert_eq!(models[1]["isMain"], false);

    let own_without_env_model = json!({
        "model": "opus",
        "env": {
            "ANTHROPIC_BASE_URL": "https://proxy.example.com",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-v3"
        }
    });
    let fallback = claude(&catalog, &own_without_env_model);
    assert_eq!(fallback[0]["id"], "deepseek-v3");
    assert_eq!(fallback[0]["isDefault"], true);
    assert_eq!(fallback[1]["id"], "claude-opus-4-6");
    assert_eq!(fallback[1]["isDefault"], false);

    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("settings.json"),
        json!({"model": "opus"}).to_string(),
    )
    .unwrap();
    let provider_settings = json!({
        "env": {
            "CLAUDE_CONFIG_DIR": dir.path().display().to_string(),
            "ANTHROPIC_BASE_URL": "https://proxy.example.com",
            "ANTHROPIC_MODEL": "custom-endpoint-model"
        }
    });
    let listed = list("claude", &provider_settings);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], "custom-endpoint-model");
    assert_eq!(listed[0]["isDefault"], true);
    assert_eq!(listed[0]["isMain"], true);
}
