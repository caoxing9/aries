use super::reserved_names;
use crate::provider;
use serde_json::{Value, json};
use std::{io, path::Path};

pub(crate) fn initialize(home: &Path) -> io::Result<Value> {
    let config = crate::config::read(home)?;
    if config["orchestration"]["roles"].is_null() {
        return crate::config::update(home, &json!({"restoreDefaultRoles":true}));
    }
    Ok(config)
}

fn default_account(config: &Value) -> &str {
    provider::names(config)
        .into_iter()
        .filter_map(|id| {
            let settings = &config["providers"][id];
            let family = provider::family(id, settings)?;
            let enabled = settings["enabled"] != false;
            let ready = enabled && provider::executable(family, settings).is_some();
            Some((
                (
                    ready,
                    enabled,
                    settings.is_object(),
                    id == "codex",
                    id == "claude",
                ),
                id,
            ))
        })
        .max_by_key(|(score, _)| *score)
        .map_or("codex", |(_, id)| id)
}

pub(crate) fn restore(config: &mut Value) -> Result<(), String> {
    let orchestration = &config["orchestration"];
    if !orchestration.is_null() && !orchestration.is_object() {
        return Err("Invalid orchestration settings".into());
    }
    let initial = orchestration["roles"].is_null();
    let mut roles = match &orchestration["roles"] {
        Value::Array(list) => list.clone(),
        Value::Null => Vec::new(),
        _ => return Err("Invalid agent role settings".into()),
    };
    let mut names = reserved_names(config);
    names.extend(
        roles
            .iter()
            .filter_map(|r| r["name"].as_str())
            .map(str::to_lowercase),
    );
    let account = default_account(config);
    let presets: Vec<Value> =
        serde_json::from_str(include_str!("presets.json")).map_err(|e| e.to_string())?;
    for mut role in presets {
        if roles.iter().any(|r| r["id"] == role["id"])
            || !names.insert(role["name"].as_str().unwrap_or_default().to_lowercase())
        {
            continue;
        }
        let old = match role["shortcut"].as_str() {
            Some("btw") if initial => &orchestration["sideChatDefault"],
            Some("review") if initial => &orchestration["reviewDefault"],
            _ => &Value::Null,
        };
        let provider = old["provider"]
            .as_str()
            .filter(|id| provider::family(id, &config["providers"][id]).is_some())
            .unwrap_or(account);
        role["provider"] = json!(provider);
        if old["provider"] == provider
            && let Some(model) = old["model"].as_str().filter(|s| !s.trim().is_empty())
        {
            role["model"] = json!(model);
        }
        if role["modeId"] == "read-only" {
            let family = provider::family(provider, &config["providers"][provider])
                .ok_or("Unknown role provider")?;
            role["modeId"] = json!(provider::read_only_mode(family));
        }
        if role["shortcut"].is_string() && roles.iter().any(|r| r["shortcut"] == role["shortcut"]) {
            role.as_object_mut().unwrap().remove("shortcut");
        }
        roles.push(role);
    }
    config["orchestration"]["roles"] = Value::Array(roles);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{read, update};

    #[test]
    fn defaults_are_seeded_once_and_restore_respects_names_edits_and_bindings() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let restore = json!({"restoreDefaultRoles":true});
        update(home, &json!({
            "providers":{"work":{"extends":"claude","command":[std::env::current_exe().unwrap()]}},
            "orchestration":{"sideChatDefault":{"provider":"work","model":"chosen"},"peerMessageLimit":9}
        })).unwrap();
        let defaults = initialize(home).unwrap();
        let mut list = defaults["orchestration"]["roles"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(list.len(), 4);
        assert!(list.iter().all(|role| role.get("notifyParent").is_none()));
        let side = list.iter().find(|r| r["shortcut"] == "btw").unwrap();
        assert_eq!(side["provider"], "work");
        assert_eq!(side["model"], "chosen");
        assert_eq!(side["modeId"], "plan");
        let profile: super::super::AgentRole = serde_json::from_value(side.clone()).unwrap();
        assert_eq!(
            profile.mode_for(&defaults, "codex").unwrap().as_deref(),
            Some("read-only")
        );
        assert!(profile.mode_for(&Value::Null, "codex").is_err());
        let mut renamed = list.remove(0);
        renamed["name"] = json!("developer");
        renamed["instructions"] = json!("Use my process");
        let custom =
            json!({"name":"audit","id":"my-auditor","provider":"work","shortcut":"review"});
        let save = |items: Value| update(home, &json!({"orchestration":{"roles":items}})).unwrap();
        save(json!([renamed, custom]));
        assert_eq!(
            initialize(home).unwrap()["orchestration"]["roles"],
            json!([renamed, custom])
        );
        let restored = update(home, &restore).unwrap();
        assert_eq!(update(home, &restore).unwrap(), restored);
        assert_eq!(restored["orchestration"]["peerMessageLimit"], 9);
        let roles = restored["orchestration"]["roles"].as_array().unwrap();
        assert_eq!(roles.len(), 5);
        assert_eq!(roles[0], renamed);
        assert_eq!(roles[1], custom);
        assert_eq!(
            roles.iter().filter(|r| r["shortcut"] == "review").count(),
            1
        );
        assert!(restored.get("restoreDefaultRoles").is_none());
        save(json!([]));
        for _ in 0..2 {
            assert_eq!(
                initialize(home).unwrap()["orchestration"]["roles"],
                json!([])
            );
        }
        assert_eq!(read(home).unwrap()["orchestration"]["roles"], json!([]));
        let restored = update(home, &restore).unwrap();
        let list = restored["orchestration"]["roles"].as_array().unwrap();
        assert_eq!(list.len(), 4);
        let side = list.iter().find(|r| r["shortcut"] == "btw").unwrap();
        assert!(side.get("model").is_none());
    }

    #[test]
    fn legacy_delivery_settings_drop_out_without_changing_the_roles_or_task_settings() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let path = home.join("config.json");
        let roles = json!([
            {"id":"one","name":"one","provider":"codex","context":"clean","instructions":"Inspect changes"},
            {"id":"two","name":"two","provider":"claude","workspace":"shared"}
        ]);
        let mut legacy = roles.clone();
        legacy[0]["notifyParent"] = json!(false);
        legacy[1]["notifyParent"] = json!(true);
        let previous = json!({"orchestration":{"roles":legacy,"peerMessageLimit":9}});
        let expected = json!({"orchestration":{"roles":roles,"peerMessageLimit":9}});
        std::fs::write(&path, previous.to_string()).unwrap();
        assert_eq!(initialize(home).unwrap(), expected);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            previous.to_string()
        );
        assert_eq!(update(home, &previous).unwrap(), expected);
        assert_eq!(read(home).unwrap(), expected);
    }

    #[test]
    fn initialization_does_not_overwrite_malformed_orchestration_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let raw = r#"{"orchestration":"invalid"}"#;
        std::fs::write(&path, raw).unwrap();
        assert!(initialize(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), raw);
    }

    #[test]
    fn presets_do_not_claim_existing_mentions_and_bad_patches_are_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        update(home, &json!({"providers":{"codex":{"label":"Worker"}}})).unwrap();
        let config = initialize(home).unwrap();
        let list = &config["orchestration"]["roles"];
        assert_eq!(list.as_array().unwrap().len(), 3);
        assert!(
            list.as_array()
                .unwrap()
                .iter()
                .all(|r| r["name"] != "worker")
        );
        for (field, value) in [
            ("workspace", json!("bogus")),
            ("context", json!("secret")),
            ("notifyParent", json!("true")),
            ("shortcut", json!("btw")),
        ] {
            let mut invalid = list.clone();
            invalid[0][field] = value;
            assert!(update(home, &json!({"orchestration":{"roles":invalid}})).is_err());
            assert_eq!(read(home).unwrap(), config);
        }
    }
}
