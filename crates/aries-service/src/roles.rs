use crate::provider;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRole {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub model: Option<String>,
    pub mode_id: Option<String>,
    pub thinking_option_id: Option<String>,
    #[serde(default)]
    icon: String,
    #[serde(default)]
    description: String,
    #[serde(default, skip_serializing)]
    instructions: String,
}

impl AgentRole {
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

    fn check_provider(&self, config: &Value) -> Result<(), String> {
        let settings = &config["providers"][&self.provider];
        let family = provider::family(&self.provider, settings)
            .ok_or("The role’s provider is unavailable")?;
        if let Some(mode) = self.mode_id.as_deref()
            && provider::mode(family, Some(mode)) != mode
        {
            return Err("Choose an available permission mode for this role".into());
        }
        Ok(())
    }
}

pub(crate) fn validate(config: &Value, previous: &Value) -> Result<(), String> {
    let roles: Vec<AgentRole> = serde_json::from_value(config["orchestration"]["roles"].clone())
        .map_err(|_| "Invalid agent role settings")?;
    let mut names = HashSet::new();
    let mut ids = HashSet::new();
    for provider in provider::names(config) {
        names.insert(provider.to_lowercase());
        if let Some(label) = provider::snapshot_label(provider, &config["providers"][provider]) {
            names.insert(label.trim().to_lowercase());
        }
    }
    for role in roles {
        if role.id.trim().is_empty() || !ids.insert(role.id.clone()) {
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
        let retained = previous.as_array().into_iter().flatten().any(|prior| {
            prior["id"] == role.id
                && prior["provider"] == role.provider
                && prior["modeId"].as_str() == role.mode_id.as_deref()
        });
        if !retained {
            role.check_provider(config)?;
        }
    }
    Ok(())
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
    let role = configured(config)
        .into_iter()
        .find(|role| {
            role_id.is_none_or(|id| role.id == id)
                && name.as_ref().is_none_or(|n| role.name.to_lowercase() == *n)
        })
        .ok_or("This role no longer exists")?;
    if name.is_none() && target.is_some_and(|id| id != role.provider) {
        return Err("The role’s provider changed. Select the role again".into());
    }
    role.check_provider(config)?;
    if config["providers"][&role.provider]["enabled"] == false {
        return Err("The role’s provider is unavailable".into());
    }
    Ok(Some(role))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn role() -> Value {
        json!({"id":"r1","name":"Test-审查员", "provider":"codex", "modeId":"auto-review"})
    }

    #[test]
    fn role_names_are_unique_and_configuration_cannot_carry_account_secrets() {
        let invalid = [
            ("id", ""),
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
    fn unavailable_accounts_cannot_be_replaced_or_prevent_editing_other_roles() {
        let home = tempfile::tempdir().unwrap();
        let mut assigned = role();
        assigned["provider"] = json!("work");
        let config = json!({
            "providers":{"work":{"extends":"codex"}},
            "orchestration":{"roles":[assigned]}
        });
        let save = |patch: Value| crate::config::update(home.path(), &patch).unwrap();
        let active = save(config);
        let target = resolve(&active, None, Some("@tEsT-审查员"))
            .unwrap()
            .unwrap();
        assert_eq!(target.provider, "work");
        assert!(resolve(&active, Some("r1"), Some("codex")).is_err());
        let disabled = save(json!({"providers":{"work":{"enabled":false}}}));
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
