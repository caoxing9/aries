use super::contract::{
    Capabilities, ExperimentSupport, ModeSpec, ProviderFamily, ProviderSpec, ReadOnlyEnforcement,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    env,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

const CLAUDE_MODES: &[ModeSpec] = &[
    ModeSpec {
        id: "default",
        label: "Always Ask",
        description: "Prompts for permission the first time a tool is used",
        rank: 1,
    },
    ModeSpec {
        id: "acceptEdits",
        label: "Accept File Edits",
        description: "Automatically approves edit-focused tools without prompting",
        rank: 2,
    },
    ModeSpec {
        id: "plan",
        label: "Plan Mode",
        description: "Analyze the codebase without executing tools or edits",
        rank: 0,
    },
    ModeSpec {
        id: "auto",
        label: "Auto mode",
        description: "Uses a model classifier to review permission prompts automatically",
        rank: 3,
    },
    ModeSpec {
        id: "bypassPermissions",
        label: "Bypass",
        description: "Skip all permission prompts (use with caution)",
        rank: 4,
    },
];

const CODEX_MODES: &[ModeSpec] = &[
    ModeSpec {
        id: "auto",
        label: "Default Permissions",
        description: "Edit files and run commands with Codex's own approval settings.",
        rank: 2,
    },
    ModeSpec {
        id: "read-only",
        label: "Read Only",
        description: "Read files and answer; edits and commands ask first.",
        rank: 0,
    },
    ModeSpec {
        id: "plan",
        label: "Plan Mode",
        description: "Plans before it changes anything",
        rank: 0,
    },
    ModeSpec {
        id: "auto-review",
        label: "Auto mode",
        description: "A Codex reviewer approves or denies its requests by their risk",
        rank: 3,
    },
    ModeSpec {
        id: "full-access",
        label: "Full Access",
        description: "Edit files, run commands, and access the network without additional prompts.",
        rank: 4,
    },
];

const GEMINI_MODES: &[ModeSpec] = &[
    ModeSpec {
        id: "default",
        label: "Always Ask",
        description: "Prompts for approval before edits and commands",
        rank: 1,
    },
    ModeSpec {
        id: "autoEdit",
        label: "Accept File Edits",
        description: "Automatically approves edit tools",
        rank: 2,
    },
    ModeSpec {
        id: "plan",
        label: "Plan Mode",
        description: "Read-only: plans without editing or running",
        rank: 0,
    },
    ModeSpec {
        id: "yolo",
        label: "Bypass",
        description: "Approves every tool without prompting (use with caution)",
        rank: 4,
    },
];

const GROK_MODES: &[ModeSpec] = &[
    ModeSpec {
        id: "default",
        label: "Always Ask",
        description: "Prompts for approval before edits and commands",
        rank: 1,
    },
    ModeSpec {
        id: "acceptEdits",
        label: "Accept File Edits",
        description: "Approves edits inside the workspace; asks before the rest",
        rank: 2,
    },
    ModeSpec {
        id: "plan",
        label: "Plan Mode",
        description: "Plans before it changes anything",
        rank: 0,
    },
    ModeSpec {
        id: "auto",
        label: "Auto mode",
        description: "Grok Build reviews its own permission requests",
        rank: 3,
    },
    ModeSpec {
        id: "bypassPermissions",
        label: "Bypass",
        description: "Skip all permission prompts (use with caution)",
        rank: 4,
    },
];

const DSH_MODES: &[ModeSpec] = &[
    ModeSpec {
        id: "auto",
        label: "Workspace",
        description: "Edits and runs inside the workspace; asks before reaching outside it",
        rank: 2,
    },
    ModeSpec {
        id: "read-only",
        label: "Read Only",
        description: "Reads and answers; asks before any change",
        rank: 0,
    },
    ModeSpec {
        id: "full-access",
        label: "Full Access",
        description: "No sandbox and no prompts (use with caution)",
        rank: 4,
    },
];

const ANTIGRAVITY_MODES: &[ModeSpec] = &[
    ModeSpec {
        id: "default",
        label: "Always Ask",
        description: "Prompts for approval before edits and commands",
        rank: 1,
    },
    ModeSpec {
        id: "acceptEdits",
        label: "Accept File Edits",
        description: "Approves edits inside the workspace; asks before the rest",
        rank: 2,
    },
    ModeSpec {
        id: "plan",
        label: "Plan Mode",
        description: "Plans before it changes anything",
        rank: 0,
    },
    ModeSpec {
        id: "auto",
        label: "Auto",
        description: "Antigravity reviews its own requests where the account offers it",
        rank: 3,
    },
    ModeSpec {
        id: "bypassPermissions",
        label: "Full Access",
        description: "Approves every tool without prompting (use with caution)",
        rank: 4,
    },
];

static CLAUDE_SPEC: ProviderSpec = ProviderSpec {
    family: ProviderFamily::Claude,
    display_name: "Claude Code",
    snapshot_label: None,
    default_listed: true,
    binary_name: "claude",
    home_env_var: "CLAUDE_CONFIG_DIR",
    default_home_rel: ".claude",
    base_url_env_vars: &["ANTHROPIC_BASE_URL"],
    default_probe_host: "api.anthropic.com:443",
    modes: CLAUDE_MODES,
    offered_mode: "auto",
    read_only_mode: "plan",
    uses_acp_permissions: false,
    capabilities: Capabilities {
        read_only_mode: "plan",
        enforces_read_only: true,
        read_only_enforcement: ReadOnlyEnforcement::ToolStrip,
        supports_denial_message: true,
        can_steer: true,
        can_rewind_conversation: true,
        can_rewind_files: true,
        supports_subagents: true,
        supports_mcp: true,
        supports_native_fork: true,
        has_read_only_sandbox: false,
        has_native_tool_restriction: true,
    },
    experiments: ExperimentSupport {
        supports_prompt_suggestions: true,
        default_prompt_suggestions: true,
        supports_background_compaction: false,
        supports_habits: true,
        restarts_on_suggestions_change: true,
    },
};

static CODEX_SPEC: ProviderSpec = ProviderSpec {
    family: ProviderFamily::Codex,
    display_name: "Codex",
    snapshot_label: None,
    default_listed: true,
    binary_name: "codex",
    home_env_var: "CODEX_HOME",
    default_home_rel: ".codex",
    base_url_env_vars: &["OPENAI_BASE_URL"],
    default_probe_host: "api.openai.com:443",
    modes: CODEX_MODES,
    offered_mode: "auto",
    read_only_mode: "read-only",
    uses_acp_permissions: false,
    capabilities: Capabilities {
        read_only_mode: "read-only",
        enforces_read_only: true,
        read_only_enforcement: ReadOnlyEnforcement::Sandbox,
        supports_denial_message: false,
        can_steer: true,
        can_rewind_conversation: true,
        can_rewind_files: false,
        supports_subagents: true,
        supports_mcp: true,
        supports_native_fork: true,
        has_read_only_sandbox: true,
        has_native_tool_restriction: false,
    },
    experiments: ExperimentSupport {
        supports_prompt_suggestions: true,
        default_prompt_suggestions: false,
        supports_background_compaction: true,
        supports_habits: true,
        restarts_on_suggestions_change: false,
    },
};

static GEMINI_SPEC: ProviderSpec = ProviderSpec {
    family: ProviderFamily::Gemini,
    display_name: "Gemini CLI",
    snapshot_label: None,
    default_listed: false,
    binary_name: "gemini",
    home_env_var: "GEMINI_CLI_HOME",
    default_home_rel: ".gemini",
    base_url_env_vars: &["GEMINI_API_BASE_URL"],
    default_probe_host: "generativelanguage.googleapis.com:443",
    modes: GEMINI_MODES,
    offered_mode: "default",
    read_only_mode: "plan",
    uses_acp_permissions: true,
    capabilities: Capabilities {
        read_only_mode: "plan",
        enforces_read_only: true,
        read_only_enforcement: ReadOnlyEnforcement::HostIntercept,
        supports_denial_message: false,
        can_steer: false,
        can_rewind_conversation: false,
        can_rewind_files: false,
        supports_subagents: false,
        supports_mcp: true,
        supports_native_fork: false,
        has_read_only_sandbox: false,
        has_native_tool_restriction: false,
    },
    experiments: ExperimentSupport {
        supports_prompt_suggestions: false,
        default_prompt_suggestions: false,
        supports_background_compaction: false,
        supports_habits: true,
        restarts_on_suggestions_change: false,
    },
};

static GROK_SPEC: ProviderSpec = ProviderSpec {
    family: ProviderFamily::Grok,
    display_name: "Grok Build",
    snapshot_label: Some("Grok Build"),
    default_listed: true,
    binary_name: "grok",
    home_env_var: "GROK_HOME",
    default_home_rel: ".grok",
    base_url_env_vars: &["XAI_BASE_URL"],
    default_probe_host: "api.x.ai:443",
    modes: GROK_MODES,
    offered_mode: "auto",
    read_only_mode: "plan",
    uses_acp_permissions: true,
    capabilities: Capabilities {
        read_only_mode: "plan",
        enforces_read_only: true,
        read_only_enforcement: ReadOnlyEnforcement::HostIntercept,
        supports_denial_message: false,
        can_steer: false,
        can_rewind_conversation: false,
        can_rewind_files: false,
        supports_subagents: false,
        supports_mcp: true,
        supports_native_fork: false,
        has_read_only_sandbox: false,
        has_native_tool_restriction: false,
    },
    experiments: ExperimentSupport {
        supports_prompt_suggestions: true,
        default_prompt_suggestions: false,
        supports_background_compaction: true,
        supports_habits: false,
        restarts_on_suggestions_change: false,
    },
};

static DSH_SPEC: ProviderSpec = ProviderSpec {
    family: ProviderFamily::Dsh,
    display_name: super::dsh::NAME,
    snapshot_label: Some(super::dsh::NAME),
    default_listed: true,
    binary_name: "dsh",
    home_env_var: "DSH_HOME",
    default_home_rel: ".dsh",
    base_url_env_vars: &["DEEPSEEK_BASE_URL"],
    default_probe_host: "api.deepseek.com:443",
    modes: DSH_MODES,
    offered_mode: "auto",
    read_only_mode: "read-only",
    uses_acp_permissions: true,
    capabilities: Capabilities {
        read_only_mode: "read-only",
        enforces_read_only: true,
        read_only_enforcement: ReadOnlyEnforcement::Sandbox,
        supports_denial_message: false,
        can_steer: false,
        can_rewind_conversation: false,
        can_rewind_files: false,
        supports_subagents: false,
        supports_mcp: true,
        supports_native_fork: false,
        has_read_only_sandbox: true,
        has_native_tool_restriction: false,
    },
    experiments: ExperimentSupport {
        supports_prompt_suggestions: false,
        default_prompt_suggestions: false,
        supports_background_compaction: false,
        supports_habits: false,
        restarts_on_suggestions_change: false,
    },
};

static ANTIGRAVITY_SPEC: ProviderSpec = ProviderSpec {
    family: ProviderFamily::Antigravity,
    display_name: "Antigravity CLI",
    snapshot_label: None,
    default_listed: true,
    binary_name: super::antigravity::PROGRAM,
    home_env_var: super::antigravity::HOME_VAR,
    default_home_rel: super::antigravity::DEFAULT_HOME,
    base_url_env_vars: &[],
    default_probe_host: "accounts.google.com:443",
    modes: ANTIGRAVITY_MODES,
    offered_mode: "default",
    read_only_mode: "plan",
    uses_acp_permissions: true,
    capabilities: Capabilities {
        read_only_mode: "plan",
        enforces_read_only: true,
        read_only_enforcement: ReadOnlyEnforcement::HostIntercept,
        supports_denial_message: false,
        can_steer: true,
        can_rewind_conversation: false,
        can_rewind_files: false,
        supports_subagents: true,
        supports_mcp: true,
        supports_native_fork: false,
        has_read_only_sandbox: false,
        has_native_tool_restriction: false,
    },
    experiments: ExperimentSupport {
        supports_prompt_suggestions: false,
        default_prompt_suggestions: false,
        supports_background_compaction: false,
        supports_habits: true,
        restarts_on_suggestions_change: false,
    },
};

pub fn spec(family: ProviderFamily) -> &'static ProviderSpec {
    match family {
        ProviderFamily::Claude => &CLAUDE_SPEC,
        ProviderFamily::Codex => &CODEX_SPEC,
        ProviderFamily::Gemini => &GEMINI_SPEC,
        ProviderFamily::Grok => &GROK_SPEC,
        ProviderFamily::Dsh => &DSH_SPEC,
        ProviderFamily::Antigravity => &ANTIGRAVITY_SPEC,
    }
}

pub fn spec_by_name(family: &str) -> Option<&'static ProviderSpec> {
    ProviderFamily::parse(family).map(spec)
}

pub fn family(provider: &str, settings: &Value) -> Option<&'static str> {
    ProviderFamily::from_settings(provider, settings).map(ProviderFamily::as_str)
}

fn mode_specs(family: &str) -> &'static [ModeSpec] {
    spec_by_name(family).map_or(CLAUDE_SPEC.modes, |spec| spec.modes)
}

pub fn modes(family: &str) -> Value {
    Value::Array(
        mode_specs(family)
            .iter()
            .map(|mode| {
                json!({
                    "id": mode.id,
                    "label": mode.label,
                    "description": mode.description,
                })
            })
            .collect(),
    )
}

pub fn offered_mode(family: &str) -> &'static str {
    spec_by_name(family).map_or("auto", |spec| spec.offered_mode)
}

pub fn read_only_mode(family: &str) -> &'static str {
    spec_by_name(family).map_or("default", |spec| spec.read_only_mode)
}

pub fn uses_acp_permission_protocol(family: &str) -> bool {
    spec_by_name(family).is_some_and(|spec| spec.uses_acp_permissions)
}

pub fn mode_rank(family: &str, mode_id: &str) -> u8 {
    if let Some(spec) = spec_by_name(family)
        && let Some(mode) = spec.modes.iter().find(|mode| mode.id == mode_id)
    {
        return mode.rank;
    }
    match mode_id {
        "plan" => 0,
        "default" => 1,
        "acceptEdits" | "autoEdit" => 2,
        "auto" => 3,
        "bypassPermissions" | "yolo" | "full-access" => 4,
        _ => 1,
    }
}

pub fn mode_for_rank(family: &str, max_rank: u8) -> String {
    let mut best: Option<(u8, &'static str)> = None;
    for mode in mode_specs(family) {
        if mode.rank <= max_rank && best.is_none_or(|(rank, _)| mode.rank > rank) {
            best = Some((mode.rank, mode.id));
        }
    }
    best.map(|(_, id)| id)
        .unwrap_or_else(|| read_only_mode(family))
        .to_owned()
}

pub fn cap_mode(family: &str, wanted: Option<&str>, max_rank: u8) -> String {
    let resolved = mode(family, wanted);
    if mode_rank(family, &resolved) <= max_rank {
        return resolved;
    }
    mode_for_rank(family, max_rank)
}

pub fn inherit_handoff_mode(
    target_family: &str,
    source_rank: u8,
    new_conversation: bool,
) -> String {
    if source_rank >= 2 {
        mode_for_rank(target_family, source_rank)
    } else if source_rank == 0 && !new_conversation {
        read_only_mode(target_family).to_owned()
    } else {
        mode(target_family, Some(offered_mode(target_family)))
    }
}

pub fn capabilities(family: &str) -> Value {
    if let Some(spec) = spec_by_name(family) {
        return spec.capabilities.to_json(spec.modes, spec.experiments);
    }
    let mode_ranks = CLAUDE_SPEC
        .modes
        .iter()
        .map(|mode| (mode.id.to_owned(), json!(mode.rank)))
        .collect::<serde_json::Map<_, _>>();
    json!({
        "readOnlyMode": read_only_mode(family),
        "enforcesReadOnly": false,
        "readOnlyEnforcement": "unknown",
        "supportsDenialMessage": false,
        "modeRanks": mode_ranks,
        "canSteer": false,
        "canRewindConversation": false,
        "canRewindFiles": false,
        "supportsSubagents": false,
        "supportsMcp": false,
        "supportsNativeFork": false,
        "hasReadOnlySandbox": false,
        "hasNativeToolRestriction": false,
        "experiments": {
            "supportsPromptSuggestions": false,
            "defaultPromptSuggestions": false,
            "supportsBackgroundCompaction": false,
            "supportsHabits": false,
        },
    })
}

pub fn supports_steer(family: &str) -> bool {
    spec_by_name(family).is_some_and(|spec| spec.capabilities.can_steer)
}

pub fn probe_network_spec(family: &str) -> (&'static [&'static str], &'static str) {
    spec_by_name(family).map_or((&[], "accounts.google.com:443"), |spec| {
        (spec.base_url_env_vars, spec.default_probe_host)
    })
}

pub fn experiment_support(family: &str) -> Option<ExperimentSupport> {
    spec_by_name(family).map(|spec| spec.experiments)
}

pub fn mode(family: &str, wanted: Option<&str>) -> String {
    let specs = mode_specs(family);
    wanted
        .filter(|wanted| specs.iter().any(|mode| mode.id == *wanted))
        .or_else(|| specs.first().map(|mode| mode.id))
        .unwrap_or_default()
        .to_owned()
}

fn non_empty_env(settings: &Value, key: &str) -> bool {
    settings
        .pointer(&format!("/env/{key}"))
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty())
        || env::var(key).is_ok_and(|v| !v.trim().is_empty())
}

fn non_empty_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn claude_json_has_oauth(path: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return false;
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .is_some_and(|v| v["oauthAccount"].is_object())
}

pub(crate) fn local_signed_in(family: &str, settings: &Value) -> bool {
    let Some(spec) = spec_by_name(family) else {
        return false;
    };
    match spec.family {
        ProviderFamily::Claude => {
            let env = crate::models::claude_env(settings);
            let on = |name| {
                env(name).is_some_and(|value| {
                    matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes")
                })
            };
            if [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_OAUTH_TOKEN",
            ]
            .into_iter()
            .any(|name| env(name).is_some())
                || on("CLAUDE_CODE_USE_BEDROCK")
                || on("CLAUDE_CODE_USE_VERTEX")
            {
                return true;
            }
            let dir = crate::models::kept(settings, spec.home_env_var, spec.default_home_rel);
            if non_empty_file(&dir.join(".credentials.json"))
                || claude_json_has_oauth(&dir.join(".claude.json"))
            {
                return true;
            }
            let custom_dir = settings
                .pointer("/env/CLAUDE_CONFIG_DIR")
                .and_then(Value::as_str)
                .is_some_and(|v| !v.trim().is_empty())
                || env::var_os("CLAUDE_CONFIG_DIR").is_some_and(|v| !v.is_empty());
            if !custom_dir
                && let Some(home) = env::var_os("HOME").map(PathBuf::from)
                && claude_json_has_oauth(&home.join(".claude.json"))
            {
                return true;
            }
            false
        }
        ProviderFamily::Codex => {
            if non_empty_env(settings, "OPENAI_API_KEY")
                || non_empty_env(settings, "OPENAI_BASE_URL")
            {
                return true;
            }
            let dir = crate::models::kept(settings, spec.home_env_var, spec.default_home_rel);
            non_empty_file(&dir.join("auth.json"))
                || non_empty_file(&dir.join("models_cache.json"))
                || non_empty_file(&dir.join(".codex-global-state.json"))
        }
        ProviderFamily::Antigravity => {
            super::antigravity::auth_status(settings)["loggedIn"] == true
        }
        ProviderFamily::Gemini => {
            if non_empty_env(settings, "GEMINI_API_KEY")
                || non_empty_env(settings, "GOOGLE_API_KEY")
            {
                return true;
            }
            let dir = crate::models::kept(settings, spec.home_env_var, spec.default_home_rel);
            non_empty_file(&dir.join("oauth_creds.json"))
                || non_empty_file(&dir.join("google_accounts.json"))
        }
        ProviderFamily::Grok => {
            if non_empty_env(settings, "XAI_API_KEY") || super::grok::models(settings).len() > 1 {
                return true;
            }
            let dir = crate::models::kept(settings, spec.home_env_var, spec.default_home_rel);
            let holds = |name: &str| {
                std::fs::metadata(dir.join(name)).is_ok_and(|m| m.is_file() && m.len() > 16)
            };
            holds("auth.json") || holds("credentials.json")
        }
        ProviderFamily::Dsh => super::dsh::signed_in(settings),
    }
}

pub(crate) fn names(config: &Value) -> BTreeSet<&str> {
    let mut providers: BTreeSet<&str> = ProviderFamily::ALL
        .into_iter()
        .filter(|family| spec(*family).default_listed)
        .map(ProviderFamily::as_str)
        .collect();
    if let Some(settings) = config["providers"].as_object() {
        providers.extend(settings.keys().map(String::as_str));
    }
    providers
}

pub(crate) fn snapshot_label<'a>(provider: &str, settings: &'a Value) -> Option<&'a str> {
    settings["label"]
        .as_str()
        .or_else(|| spec_by_name(provider).and_then(|spec| spec.snapshot_label))
}

fn preference<'a>(settings: &'a Value, key: &str) -> Option<&'a str> {
    settings[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(crate) fn default_model<'a>(models: &'a Value, settings: &'a Value) -> Option<&'a str> {
    models
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|m| m["isDefault"] == true)
                .or_else(|| list.first())
        })
        .and_then(|model| model["id"].as_str())
        .or_else(|| preference(settings, "defaultModel"))
}

pub(crate) fn model_thinking(models: &Value, model_id: &str) -> Option<String> {
    let model = models.as_array()?.iter().find(|m| m["id"] == model_id)?;
    preference(model, "defaultThinkingOptionId").map(str::to_owned)
}

pub(crate) fn configured_thinking(
    family: &str,
    settings: &Value,
    model_id: &str,
) -> Option<String> {
    preference(settings, "defaultThinking")?;
    model_thinking(&model_catalog(Some(family), settings), model_id)
}

pub(crate) fn model_catalog(family: Option<&str>, settings: &Value) -> Value {
    let mut models = match (settings["models"].as_array(), family) {
        (Some(named), _) if !named.is_empty() => settings["models"].clone(),
        (_, Some(family)) => json!(crate::models::list(family, settings)),
        _ => json!([]),
    };
    let default_thinking = preference(settings, "defaultThinking");
    let selected = preference(settings, "defaultModel")
        .or_else(|| default_thinking.and_then(|_| default_model(&models, settings)))
        .map(str::to_owned);
    if let (Some(wanted), Some(list)) = (selected.as_deref(), models.as_array_mut())
        && list.iter().any(|m| m["id"].as_str() == Some(wanted))
    {
        for m in list.iter_mut() {
            let is_wanted = m["id"].as_str() == Some(wanted);
            m["isDefault"] = json!(is_wanted);
            if is_wanted && let Some(think) = default_thinking {
                let ok = m["thinkingOptions"]
                    .as_array()
                    .is_none_or(|opts| opts.iter().any(|o| o["id"].as_str() == Some(think)));
                if ok {
                    m["defaultThinkingOptionId"] = json!(think);
                }
            }
        }
    }
    models
}

pub fn snapshot(config: &Value) -> Value {
    let roles = crate::roles::configured(config);
    let entries: Vec<_> = names(config)
        .into_iter()
        .map(|provider| {
            let settings = &config["providers"][provider];
            let family = family(provider, settings);
            let ready = family.is_some_and(|family| {
                super::runtime::discovery::executable(family, settings).is_some()
            });
            let signed_in = ready && family.is_some_and(|family| local_signed_in(family, settings));
            let modes = family.map(modes).unwrap_or_else(|| json!([]));
            let models = model_catalog(family, settings);
            let default_model = preference(settings, "defaultModel");
            let default_thinking = preference(settings, "defaultThinking");
            let allow_auto_route = settings["allowAutoRoute"].as_bool().unwrap_or(true);
            let orchestration_note = settings["orchestrationNote"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let label = snapshot_label(provider, settings);
            let caps = family.map(capabilities);
            let mut entry = json!({
                "provider": provider,
                "family": family,
                "label": label,
                "enabled": settings["enabled"].as_bool().unwrap_or(true),
                "models": models,
                "defaultModeId": family.map(offered_mode),
                "modes": modes,
                "capabilities": caps,
                "signedIn": signed_in,
                "allowAutoRoute": allow_auto_route,
                "status": if ready { "ready" } else { "unavailable" },
            });
            let assigned: Vec<_> = roles.iter().filter(|r| r.provider == provider).collect();
            if !assigned.is_empty() {
                entry["roles"] = json!(assigned);
            }
            if let Some(dm) = default_model {
                entry["defaultModel"] = json!(dm);
            }
            if let Some(dt) = default_thinking {
                entry["defaultThinking"] = json!(dt);
            }
            if let Some(note) = orchestration_note {
                entry["orchestrationNote"] = json!(note);
            }
            if family == Some("antigravity")
                && let Some(plan) = super::antigravity::plan(settings)
            {
                entry["plan"] = plan;
            }
            if family == Some("codex")
                && let Some(version) = crate::models::codex_catalog_client_version(settings)
            {
                entry["catalogClientVersion"] = json!(version);
            }
            entry
        })
        .collect();
    json!({"entries": entries})
}

async fn version_said_by(program: &Path) -> Option<String> {
    tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new(program)
            .arg("--version")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
    .filter(|version| !version.is_empty())
}

pub async fn diagnostic(provider: &str, settings: &Value) -> String {
    let Some(provider_family) = ProviderFamily::from_settings(provider, settings) else {
        return format!("{provider}\n  Not a provider this host runs");
    };
    let spec = spec(provider_family);
    let family = spec.family.as_str();
    let name = spec.display_name;
    let Some(program) = super::runtime::discovery::executable(family, settings) else {
        return format!("{name}\n  Not installed on this host");
    };
    let opens_unattended = !super::system_asks_first(&program);
    let version = if opens_unattended {
        version_said_by(&program).await
    } else {
        super::version_without_opening(&program)
    }
    .unwrap_or_else(|| "did not answer".to_owned());
    let models = crate::models::list(family, settings);
    let starts = models
        .iter()
        .find(|model| model["isDefault"] == true)
        .map(|model| {
            format!(
                "{} ({})",
                model["label"].as_str().unwrap_or_default(),
                model["defaultThinkingOptionId"]
                    .as_str()
                    .unwrap_or("default effort")
            )
        })
        .unwrap_or_else(|| "its own default".to_owned());
    let endpoint = settings["env"]
        .as_object()
        .into_iter()
        .flatten()
        .find(|(key, _)| key.ends_with("_BASE_URL"))
        .and_then(|(_, value)| value.as_str())
        .unwrap_or("its own");
    let auth = match spec.family {
        ProviderFamily::Antigravity => {
            format!("\n  Auth: {}", super::antigravity::auth_status(settings))
        }
        _ if !opens_unattended => String::new(),
        ProviderFamily::Codex if settings["env"]["OPENAI_BASE_URL"].is_null() => {
            super::codex::account(settings)
                .await
                .map(|auth| format!("\n  Auth: {auth}"))
                .unwrap_or_default()
        }
        ProviderFamily::Grok => super::grok::account(provider, settings)
            .await
            .map(|auth| format!("\n  Auth: {auth}"))
            .unwrap_or_default(),
        _ => String::new(),
    };
    let files = if spec.family == ProviderFamily::Antigravity {
        super::antigravity::home(settings).unwrap_or_else(|| {
            crate::models::kept(settings, spec.home_env_var, spec.default_home_rel)
        })
    } else {
        crate::models::kept(settings, spec.home_env_var, spec.default_home_rel)
    };
    format!(
        "{name}\n  Binary: {}\n  Version: {version}\n  Files: {}\n  Models listed: {}\n  Starts on: {starts}\n  Endpoint: {endpoint}{auth}",
        program.display(),
        files.display(),
        models.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_specs_are_internally_consistent() {
        for family in ProviderFamily::ALL {
            let entry = spec(family);
            assert_eq!(entry.family, family);
            assert_eq!(ProviderFamily::parse(family.as_str()), Some(family));
            assert!(
                entry.modes.iter().any(|mode| mode.id == entry.offered_mode),
                "{family:?}"
            );
            assert!(
                entry
                    .modes
                    .iter()
                    .any(|mode| mode.id == entry.read_only_mode),
                "{family:?}"
            );
            assert_eq!(entry.capabilities.read_only_mode, entry.read_only_mode);
        }
        assert_eq!(ProviderFamily::parse("unknown"), None);
        assert_eq!(
            ProviderFamily::from_settings("custom", &json!({"extends": "grok"})),
            Some(ProviderFamily::Grok)
        );
    }

    #[test]
    fn mode_ranks_match_all_families_and_fallbacks() {
        assert_eq!(mode_rank("codex", "read-only"), 0);
        assert_eq!(mode_rank("codex", "auto"), 2);
        assert_eq!(mode_rank("codex", "auto-review"), 3);
        assert_eq!(mode_rank("codex", "full-access"), 4);
        assert_eq!(mode_rank("dsh", "read-only"), 0);
        assert_eq!(mode_rank("dsh", "auto"), 2);
        assert_eq!(mode_rank("dsh", "auto-review"), 1);
        assert_eq!(mode_rank("dsh", "full-access"), 4);
        assert_eq!(mode_rank("claude", "read-only"), 1);
        assert_eq!(mode_rank("claude", "plan"), 0);
        assert_eq!(mode_rank("claude", "default"), 1);
        assert_eq!(mode_rank("claude", "acceptEdits"), 2);
        assert_eq!(mode_rank("claude", "auto"), 3);
        assert_eq!(mode_rank("claude", "bypassPermissions"), 4);
        assert_eq!(mode_rank("gemini", "autoEdit"), 2);
        assert_eq!(mode_rank("gemini", "yolo"), 4);
        assert_eq!(mode_rank("gemini", "auto"), 3);
        assert_eq!(mode_rank("unknown", "plan"), 0);
        assert_eq!(mode_rank("unknown", "auto"), 3);
        assert_eq!(mode_rank("unknown", "full-access"), 4);
        assert_eq!(mode_rank("unknown", "other"), 1);
    }

    #[test]
    fn capabilities_and_network_specs_preserve_exact_values() {
        assert_eq!(
            capabilities("claude"),
            json!({
                "readOnlyMode": "plan",
                "enforcesReadOnly": true,
                "readOnlyEnforcement": "tool_strip",
                "supportsDenialMessage": true,
                "modeRanks": {
                    "default": 1,
                    "acceptEdits": 2,
                    "plan": 0,
                    "auto": 3,
                    "bypassPermissions": 4,
                },
                "canSteer": true,
                "canRewindConversation": true,
                "canRewindFiles": true,
                "supportsSubagents": true,
                "supportsMcp": true,
                "supportsNativeFork": true,
                "hasReadOnlySandbox": false,
                "hasNativeToolRestriction": true,
                "experiments": {
                    "supportsPromptSuggestions": true,
                    "defaultPromptSuggestions": true,
                    "supportsBackgroundCompaction": false,
                    "supportsHabits": true,
                },
            })
        );
        assert_eq!(capabilities("dsh")["readOnlyEnforcement"], json!("sandbox"));
        assert_eq!(
            capabilities("unknown"),
            json!({
                "readOnlyMode": "default",
                "enforcesReadOnly": false,
                "readOnlyEnforcement": "unknown",
                "supportsDenialMessage": false,
                "modeRanks": {
                    "default": 1,
                    "acceptEdits": 2,
                    "plan": 0,
                    "auto": 3,
                    "bypassPermissions": 4,
                },
                "canSteer": false,
                "canRewindConversation": false,
                "canRewindFiles": false,
                "supportsSubagents": false,
                "supportsMcp": false,
                "supportsNativeFork": false,
                "hasReadOnlySandbox": false,
                "hasNativeToolRestriction": false,
                "experiments": {
                    "supportsPromptSuggestions": false,
                    "defaultPromptSuggestions": false,
                    "supportsBackgroundCompaction": false,
                    "supportsHabits": false,
                },
            })
        );
        for family in ProviderFamily::ALL {
            let entry = spec(family);
            assert_eq!(
                capabilities(family.as_str())["experiments"],
                json!({
                    "supportsPromptSuggestions": entry.experiments.supports_prompt_suggestions,
                    "defaultPromptSuggestions": entry.experiments.default_prompt_suggestions,
                    "supportsBackgroundCompaction": entry.experiments.supports_background_compaction,
                    "supportsHabits": entry.experiments.supports_habits,
                }),
                "{family:?}"
            );
        }
        assert!(supports_steer("claude"));
        assert!(supports_steer("codex"));
        assert!(supports_steer("antigravity"));
        assert!(!supports_steer("gemini"));
        assert!(!supports_steer("grok"));
        assert!(!supports_steer("dsh"));
        assert!(!supports_steer("unknown"));
        assert_eq!(
            probe_network_spec("claude"),
            (&["ANTHROPIC_BASE_URL"][..], "api.anthropic.com:443")
        );
        assert_eq!(
            probe_network_spec("antigravity"),
            (&[][..], "accounts.google.com:443")
        );
        assert_eq!(
            probe_network_spec("unknown"),
            (&[][..], "accounts.google.com:443")
        );
    }

    #[test]
    fn experiment_support_and_default_names_match_expected_families() {
        for family in ProviderFamily::ALL {
            let entry = spec(family);
            assert_eq!(
                entry.experiments.supports_habits,
                super::super::complete::FAMILIES.contains(&entry.family.as_str()),
                "{family:?}"
            );
        }

        let claude = experiment_support("claude").unwrap();
        assert!(claude.supports_prompt_suggestions);
        assert!(claude.default_prompt_suggestions);
        assert!(!claude.supports_background_compaction);
        assert!(claude.supports_habits);
        assert!(claude.restarts_on_suggestions_change);

        let codex = experiment_support("codex").unwrap();
        assert!(codex.supports_prompt_suggestions);
        assert!(!codex.default_prompt_suggestions);
        assert!(codex.supports_background_compaction);
        assert!(codex.supports_habits);
        assert!(!codex.restarts_on_suggestions_change);

        let grok = experiment_support("grok").unwrap();
        assert!(grok.supports_prompt_suggestions);
        assert!(!grok.default_prompt_suggestions);
        assert!(grok.supports_background_compaction);
        assert!(!grok.supports_habits);
        assert!(!grok.restarts_on_suggestions_change);

        for (family, habits) in [("gemini", true), ("dsh", false), ("antigravity", true)] {
            let support = experiment_support(family).unwrap();
            assert!(!support.supports_prompt_suggestions);
            assert!(!support.default_prompt_suggestions);
            assert!(!support.supports_background_compaction);
            assert_eq!(support.supports_habits, habits, "{family}");
            assert!(!support.restarts_on_suggestions_change);
        }
        assert!(experiment_support("unknown").is_none());

        let empty = json!({});
        let default_names = names(&empty);
        assert!(!default_names.contains("gemini"));
        assert!(default_names.contains("claude"));
        assert!(default_names.contains("codex"));
        assert!(default_names.contains("grok"));
        assert!(default_names.contains("dsh"));
        assert!(default_names.contains("antigravity"));
    }

    #[test]
    fn snapshot_exposes_codex_catalog_client_version_and_claude_is_main() {
        let dir = tempfile::tempdir().unwrap();
        let claude_dir = dir.path().join("claude");
        let claude_catalog = claude_dir.join("cache").join("model-catalog");
        std::fs::create_dir_all(&claude_catalog).unwrap();
        std::fs::write(
            claude_catalog.join("me-cc.json"),
            json!({
                "fetchedAt": 1000,
                "catalog": {
                    "config": {
                        "models": [
                            {"id": "claude-opus-5-5", "name": "Opus 5.5", "section": "main"},
                            {"id": "claude-opus-4", "name": "Opus 4", "section": "overflow"}
                        ]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            claude_dir.join("settings.json"),
            json!({
                "env": {
                    "ANTHROPIC_BASE_URL": "https://example.test",
                    "ANTHROPIC_MODEL": "glm-4.6"
                }
            })
            .to_string(),
        )
        .unwrap();

        let codex_dir = dir.path().join("codex");
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::write(
            codex_dir.join("models_cache.json"),
            json!({
                "client_version": "0.171.0",
                "models": [{"slug": "gpt-6-sol", "display_name": "GPT-6-Sol", "priority": 1}]
            })
            .to_string(),
        )
        .unwrap();

        let codex_empty = dir.path().join("codex-empty");
        std::fs::create_dir_all(&codex_empty).unwrap();

        let config = json!({
            "providers": {
                "claude": {"env": {"CLAUDE_CONFIG_DIR": claude_dir.display().to_string()}},
                "codex": {"env": {"CODEX_HOME": codex_dir.display().to_string()}},
                "codex-alt": {
                    "extends": "codex",
                    "env": {"CODEX_HOME": codex_empty.display().to_string()}
                }
            }
        });

        let snap = snapshot(&config);
        let entries = snap["entries"].as_array().unwrap();

        let codex_entry = entries.iter().find(|e| e["provider"] == "codex").unwrap();
        assert_eq!(codex_entry["catalogClientVersion"], json!("0.171.0"));

        let codex_alt = entries
            .iter()
            .find(|e| e["provider"] == "codex-alt")
            .unwrap();
        assert!(codex_alt.get("catalogClientVersion").is_none());

        let claude_entry = entries.iter().find(|e| e["provider"] == "claude").unwrap();
        assert!(claude_entry.get("catalogClientVersion").is_none());
        let claude_models: Vec<(&str, bool)> = claude_entry["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| (m["id"].as_str().unwrap(), m["isMain"].as_bool().unwrap()))
            .collect();
        assert_eq!(
            claude_models,
            [
                ("glm-4.6", true),
                ("claude-opus-5-5", false),
                ("claude-opus-4", false),
            ]
        );
    }
}
