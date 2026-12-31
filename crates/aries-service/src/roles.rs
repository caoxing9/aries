mod presets;
pub(crate) use presets::{initialize, restore};

use crate::provider;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRole {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub model: Option<String>,
    pub mode_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    pub thinking_option_id: Option<String>,
    #[serde(default)]
    icon: String,
    #[serde(default)]
    description: String,
    #[serde(default, skip_serializing)]
    instructions: String,
}

impl AgentRole {
    pub fn prompt(&self, task: &str) -> String {
        provider::join_instructions(Some(&self.instructions), Some(task))
            .unwrap_or_else(|| task.to_owned())
    }

    pub fn attach(&self, agent: &mut Value) {
        agent["agentRoleId"] = json!(self.id);
        agent["agentRoleName"] = json!(self.name);
        if let Some(prompt) = provider::join_instructions(
            Some(&self.instructions),
            agent["workerInstructions"].as_str(),
        ) {
            agent["workerInstructions"] = json!(prompt);
        }
    }

    pub fn mode_for(&self, config: &Value, family: &str) -> Result<Option<String>, String> {
        let source = self.check_provider(config)?;
        Ok(self.mode_id.as_ref().map(|mode| {
            if family == source {
                mode.clone()
            } else {
                provider::mode_for_rank(family, provider::mode_rank(source, mode))
            }
        }))
    }

    fn check_provider(&self, config: &Value) -> Result<&'static str, String> {
        let settings = &config["providers"][&self.provider];
        let family = provider::family(&self.provider, settings)
            .ok_or("The role’s provider is unavailable")?;
        if let Some(mode) = self.mode_id.as_deref()
            && provider::mode(family, Some(mode)) != mode
        {
            return Err("Choose an available permission mode for this role".into());
        }
        Ok(family)
    }

    fn available_provider(&self, config: &Value) -> Result<&'static str, String> {
        let family = self.check_provider(config)?;
        let settings = &config["providers"][&self.provider];
        if settings["enabled"] == false || provider::executable(family, settings).is_none() {
            return Err("The role’s provider is unavailable".into());
        }
        Ok(family)
    }
}

fn reserved_names(config: &Value) -> HashSet<String> {
    let mut names: HashSet<_> = provider::ProviderFamily::ALL
        .into_iter()
        .map(|family| family.as_str().to_owned())
        .collect();
    for provider in provider::names(config) {
        names.insert(provider.to_lowercase());
        if let Some(label) = provider::snapshot_label(provider, &config["providers"][provider]) {
            names.insert(label.trim().to_lowercase());
        }
    }
    names
}

pub(crate) fn validate(config: &Value, previous: &Value) -> Result<(), String> {
    let roles: Vec<AgentRole> = serde_json::from_value(config["orchestration"]["roles"].clone())
        .map_err(|_| "Invalid agent role settings")?;
    let mut names = reserved_names(config);
    let mut ids = HashSet::new();
    let mut shortcuts = HashSet::new();
    for role in roles {
        if role.id.trim().is_empty() || role.id.trim() != role.id || !ids.insert(role.id.clone()) {
            return Err("Invalid agent role ID".into());
        }
        if role.name.is_empty()
            || !role
                .name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
        {
            return Err("Use letters, numbers, hyphens or underscores in the role name".into());
        }
        if !names.insert(role.name.to_lowercase()) {
            return Err("This name is already used by a role or provider".into());
        }
        if [role.model.as_deref(), role.thinking_option_id.as_deref()]
            .into_iter()
            .flatten()
            .any(|id| id.is_empty() || id != id.trim())
        {
            return Err("Invalid agent role settings".into());
        }
        if let Some(action) = role.shortcut.as_deref()
            && (!matches!(action, "review" | "btw") || !shortcuts.insert(action.to_owned()))
        {
            return Err("Each shortcut can be assigned to only one role".into());
        }
        if !matches!(
            role.workspace.as_deref(),
            None | Some("shared" | "isolated")
        ) || !matches!(
            role.context.as_deref(),
            None | Some("clean" | "brief" | "diff" | "fork")
        ) {
            return Err("Invalid role workspace or context".into());
        }
        let retained = previous.as_array().into_iter().flatten().any(|prior| {
            prior["id"] == role.id
                && prior["provider"] == role.provider
                && prior["modeId"].as_str() == role.mode_id.as_deref()
        });
        if !retained
            || provider::family(&role.provider, &config["providers"][&role.provider]).is_some()
        {
            role.check_provider(config)?;
        }
    }
    Ok(())
}

pub(crate) fn remove_legacy_delivery(config: &mut Value) {
    if let Some(roles) = config
        .pointer_mut("/orchestration/roles")
        .and_then(Value::as_array_mut)
    {
        for role in roles.iter_mut().filter_map(Value::as_object_mut) {
            if matches!(role.get("notifyParent"), Some(Value::Bool(_) | Value::Null)) {
                role.remove("notifyParent");
            }
        }
    }
}

pub(crate) fn configured(config: &Value) -> Vec<AgentRole> {
    config["orchestration"]["roles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| serde_json::from_value(entry.clone()).ok())
        .collect()
}

pub(crate) fn resolve(
    config: &Value,
    role_id: Option<&str>,
    target: Option<&str>,
) -> Result<Option<AgentRole>, String> {
    let name = target
        .and_then(|value| value.strip_prefix('@'))
        .map(str::to_lowercase);
    if role_id.is_none() && name.is_none() {
        return Ok(None);
    }
    let mut role = configured(config)
        .into_iter()
        .find(|role| {
            role_id.is_none_or(|id| role.id == id)
                && name.as_ref().is_none_or(|n| role.name.to_lowercase() == *n)
        })
        .ok_or("This role no longer exists")?;
    if name.is_none() && target.is_some_and(|id| id != role.provider) {
        return Err("The role’s provider changed. Select the role again".into());
    }
    let family = role.available_provider(config)?;
    let settings = &config["providers"][&role.provider];
    if role.model.is_none() || role.thinking_option_id.is_none() {
        let catalog = provider::model_catalog(Some(family), settings);
        role.model = role
            .model
            .or_else(|| provider::default_model(&catalog, settings).map(str::to_owned));
        role.thinking_option_id = role
            .thinking_option_id
            .or_else(|| provider::model_thinking(&catalog, role.model.as_deref()?));
    }
    Ok(Some(role))
}

pub(crate) fn mention_hint(
    config: &Value,
    mentions: &[Value],
    can_delegate: bool,
) -> Result<String, String> {
    let roles = configured(config);
    let mut delegated = Vec::new();
    let mut manual = Vec::new();
    let mut unavailable = Vec::new();
    for mention in mentions {
        let role = roles
            .iter()
            .find(|role| mention["id"] == role.id && mention["name"] == role.name)
            .ok_or("The role changed. Select the role again")?;
        let targets = if role.available_provider(config).is_err() {
            &mut unavailable
        } else if can_delegate && config["providers"][&role.provider]["allowAutoRoute"] != false {
            &mut delegated
        } else {
            &mut manual
        };
        let target = format!("@{}", role.name);
        if !targets.contains(&target) {
            targets.push(target);
        }
    }
    let mut lines = Vec::new();
    if !delegated.is_empty() {
        lines.push(format!(
            "Saved Aries role references: {}. When asked to involve these roles, use orch_delegate or aries delegate with their exact @names, even on the same provider. Results return here by default for you to verify and summarize. Set notifyParent=false only for an explicitly independent task.",
            delegated.join(", ")
        ));
    }
    if !manual.is_empty() {
        lines.push(format!(
            "Automatic delegation is unavailable here for {}. If asked to involve them, explain the restriction and prepare a task the user can send manually via /delegate in a desktop conversation. Do not attempt automatic dispatch for these roles.",
            manual.join(", ")
        ));
    }
    if !unavailable.is_empty() {
        lines.push(format!(
            "The saved provider for {} is unavailable. Do not dispatch these roles. If asked to involve them, explain that their account or role configuration needs attention.",
            unavailable.join(", ")
        ));
    }
    lines.push("Follow the user's intent. Discussing a role does not request delegation. Write self-contained tasks with relevant context, scope and expected results. Never substitute another account.".to_owned());
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn role() -> Value {
        json!({"id":"r1","name":"Test-审查员", "provider":"codex", "modeId":"auto-review"})
    }

    #[test]
    fn role_references_use_saved_names_and_keep_role_instructions_private() {
        let mut first = role();
        first["instructions"] = json!("Only the worker sees this");
        let second = json!({"id":"r2","name":"helper","provider":"codex"});
        let config = json!({"orchestration":{"roles":[first,second]},
            "providers":{"codex":{"command":[std::env::current_exe().unwrap()]}}});
        let mentions = [role(), second, role()];
        let hint = mention_hint(&config, &mentions, true).unwrap();
        assert!(hint.contains("@Test-审查员, @helper"));
        assert_eq!(hint.matches("@Test-审查员").count(), 1);
        assert!(!hint.contains("Only the worker sees this"));
        assert!(hint.contains("orch_delegate"));
        assert!(mention_hint(&config, &[json!({"id":"r1","name":"helper"})], true).is_err());
        assert!(mention_hint(&config, &[json!({"id":"gone","name":"helper"})], true).is_err());
    }

    #[test]
    fn role_references_respect_manual_accounts_and_conversations_without_delegation() {
        let other = json!({"id":"r2","name":"helper","provider":"claude"});
        let config = json!({
            "orchestration":{"roles":[role(),other]},
            "providers":{
                "codex":{"allowAutoRoute":false,"command":[std::env::current_exe().unwrap()]},
                "claude":{"command":[std::env::current_exe().unwrap()]}
            }
        });
        let mentions = [role(), other];
        let hint = mention_hint(&config, &mentions, true).unwrap();
        assert!(hint.starts_with("Saved Aries role references: @helper."));
        assert!(hint.contains("unavailable here for @Test-审查员."));
        let disabled = mention_hint(&config, &mentions, false).unwrap();
        assert!(disabled.contains("/delegate"));
        assert!(!disabled.contains("orch_delegate"));
    }

    #[test]
    fn unavailable_roles_can_be_discussed_without_instructing_the_lead_to_dispatch_them() {
        let mut missing = role();
        missing["provider"] = json!("removed-account");
        for (profile, settings) in [
            (
                role(),
                json!({"enabled":false,"command":[std::env::current_exe().unwrap()]}),
            ),
            (role(), json!({"command":["missing-relative-binary"]})),
            (missing, json!({})),
        ] {
            let config =
                json!({"orchestration":{"roles":[profile]},"providers":{"codex":settings}});
            let hint = mention_hint(&config, &[profile], true).unwrap();
            assert!(hint.contains("provider for @Test-审查员 is unavailable"));
            assert!(!hint.contains("orch_delegate"));
            assert!(!hint.contains("/delegate"));
            assert!(resolve(&config, Some("r1"), None).is_err());
        }
    }

    #[test]
    fn role_names_are_unique_and_configuration_cannot_carry_account_secrets() {
        let invalid = [
            ("id", ""),
            ("id", " r1"),
            ("model", ""),
            ("thinkingOptionId", "  "),
            ("name", "Gemini"),
            ("name", "CODEX"),
            ("name", "bOt"),
            ("name", "@test"),
            ("name", "two words"),
            ("provider", "missing"),
            ("modeId", "bypassPermissions"),
            ("apiKey", "private"),
            ("mcp", "server"),
        ];
        for (field, value) in invalid {
            let mut spec = role();
            spec[field] = json!(value);
            let config =
                json!({"providers":{"claude":{"label":"Bot"}},"orchestration":{"roles":[spec]}});
            assert!(validate(&config, &Value::Null).is_err(), "{field}: {value}");
        }
        for (field, value) in [("id", "another"), ("name", "another")] {
            let mut duplicate = role();
            duplicate[field] = json!(value);
            let config = json!({"orchestration":{"roles":[role(),duplicate]}});
            assert!(validate(&config, &Value::Null).is_err());
        }
    }

    #[test]
    fn read_only_modes_translate_to_the_selected_provider() {
        let mut profile = role();
        profile["modeId"] = json!("read-only");
        let role: AgentRole = serde_json::from_value(profile).unwrap();
        for family in provider::ProviderFamily::ALL {
            let family = family.as_str();
            assert_eq!(
                role.mode_for(&json!({}), family).unwrap().unwrap(),
                provider::read_only_mode(family)
            );
        }
    }

    #[test]
    fn account_edits_cannot_shadow_role_mentions() {
        let home = tempfile::tempdir().unwrap();
        let update = |patch: Value| crate::config::update(home.path(), &patch);
        let saved = update(json!({"orchestration":{"roles":[role()]}})).unwrap();
        for provider in [
            json!({"test-审查员":{"extends":"codex"}}),
            json!({"claude":{"label":" TEST-审查员 "}}),
        ] {
            let error = update(json!({"providers":provider})).unwrap_err();
            assert!(error.to_string().contains("already used"), "{error}");
            assert_eq!(crate::config::read(home.path()).unwrap(), saved);
        }
        update(json!({"providers":{"work":{"extends":"codex","label":"Reviews"}}})).unwrap();
    }

    #[test]
    fn null_from_an_old_config_does_not_block_account_updates() {
        let home = tempfile::tempdir().unwrap();
        let null = json!({"orchestration":{"roles":null}});
        std::fs::write(home.path().join("config.json"), null.to_string()).unwrap();
        let providers = json!({"codex":{"label":"Reviews"}});
        let saved = crate::config::update(home.path(), &json!({"providers":providers})).unwrap();
        assert_eq!(saved["providers"]["codex"]["label"], "Reviews");
        assert!(crate::config::update(home.path(), &null).is_err());
        assert_eq!(crate::config::read(home.path()).unwrap(), saved);
    }

    #[test]
    fn account_thinking_applies_to_the_catalog_default_without_pinning_a_model() {
        let mut config = json!({
            "providers":{"codex":{
                "command":[std::env::current_exe().unwrap()],
                "models":[
                    {"id":"other","defaultThinkingOptionId":"low"},
                    {"id":"chosen","isDefault":true,"defaultThinkingOptionId":"medium","thinkingOptions":[{"id":"medium"},{"id":"high"}]}
                ],
                "defaultThinking":"high"
            }},
            "orchestration":{"roles":[role()]}
        });
        let chosen = |config: &Value| resolve(config, Some("r1"), Some("codex")).unwrap().unwrap();
        let selected = chosen(&config);
        assert_eq!(selected.model.as_deref(), Some("chosen"));
        assert_eq!(selected.thinking_option_id.as_deref(), Some("high"));
        config["orchestration"]["roles"][0]["model"] = json!("other");
        assert_eq!(chosen(&config).thinking_option_id.as_deref(), Some("low"));
        config["orchestration"]["roles"][0]["model"] = Value::Null;
        config["providers"]["codex"]["defaultThinking"] = json!("unavailable");
        assert_eq!(
            chosen(&config).thinking_option_id.as_deref(),
            Some("medium")
        );
    }

    #[test]
    fn roles_without_overrides_use_the_account_model_and_its_thinking_level() {
        let config = json!({
            "providers":{"codex":{
                "command":[std::env::current_exe().unwrap()],
                "models":[{"id":"first","isDefault":true},{"id":"chosen","thinkingOptions":[{"id":"high"}]}],
                "defaultModel":"chosen","defaultThinking":"high"
            }},
            "orchestration":{"roles":[role()]}
        });
        let selected = resolve(&config, Some("r1"), Some("codex"))
            .unwrap()
            .unwrap();
        assert_eq!(selected.model.as_deref(), Some("chosen"));
        assert_eq!(selected.thinking_option_id.as_deref(), Some("high"));
    }

    #[test]
    fn unavailable_accounts_cannot_be_replaced_or_prevent_editing_other_roles() {
        let home = tempfile::tempdir().unwrap();
        let mut assigned = role();
        assigned["provider"] = json!("work");
        let config = json!({
            "providers":{
               "codex":{"command":[std::env::current_exe().unwrap()]},
               "work":{"extends":"codex","command":[std::env::current_exe().unwrap()]}
            },
            "orchestration":{"roles":[assigned]}
        });
        let save = |patch: Value| crate::config::update(home.path(), &patch).unwrap();
        let active = save(config);
        let target = resolve(&active, None, Some("@tEsT-审查员"))
            .unwrap()
            .unwrap();
        assert_eq!(target.provider, "work");
        assert!(resolve(&active, Some("r1"), Some("codex")).is_err());
        let uninstalled =
            save(json!({"providers":{"work":{"command":[home.path().join("missing")]}}}));
        assert!(resolve(&uninstalled, Some("r1"), None).is_err());
        let disabled = save(
            json!({"providers":{"work":{"enabled":false,"command":[std::env::current_exe().unwrap()]}}}),
        );
        assert!(resolve(&disabled, Some("r1"), None).is_err());
        let missing = save(json!({"removeProviders":["work"]}));
        assert!(resolve(&missing, None, Some("@Test-审查员")).is_err());
        let another = json!({"id":"r2","name":"auditor","provider":"codex"});
        let saved = save(json!({"orchestration":{"roles":[assigned,another]}}));
        assert!(resolve(&saved, Some("r2"), None).unwrap().is_some());
        let invalid =
            json!({"orchestration":{"roles":[{"id":"a","name":"Bad role","provider":"codex"}]}});
        assert!(crate::config::update(home.path(), &invalid).is_err());
        assert_eq!(crate::config::read(home.path()).unwrap(), saved);
    }
}
