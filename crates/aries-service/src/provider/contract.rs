use crate::policy::{AccessPolicy, OrchestrationPolicy};
use serde_json::{Value, json};
use std::{env, path::PathBuf, time::Duration};

pub(crate) const IDLE: Duration = Duration::from_secs(15 * 60);

pub const QUESTION_GRACE: Duration = Duration::from_secs(120);

pub const UNANSWERED: &str = "The user did not answer within 2 minutes and may be away. \
Do not ask again or wait: go on with the option you recommended (or your best judgment), \
and say in your reply which assumption you made so the user can correct it.";

pub fn auto_resolve_at() -> i64 {
    let grace = env::var("ARIES_QUESTION_GRACE_MS")
        .ok()
        .and_then(|ms| ms.trim().parse::<i64>().ok())
        .unwrap_or(QUESTION_GRACE.as_millis() as i64);
    chrono::Utc::now().timestamp_millis() + grace
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProviderFamily {
    Claude,
    Codex,
    Gemini,
    Grok,
    Dsh,
    Antigravity,
}

impl ProviderFamily {
    pub const ALL: [Self; 6] = [
        Self::Claude,
        Self::Codex,
        Self::Gemini,
        Self::Grok,
        Self::Dsh,
        Self::Antigravity,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
            Self::Grok => "grok",
            Self::Dsh => "dsh",
            Self::Antigravity => "antigravity",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "gemini" => Some(Self::Gemini),
            "grok" => Some(Self::Grok),
            "dsh" => Some(Self::Dsh),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }

    pub fn from_settings(provider: &str, settings: &Value) -> Option<Self> {
        Self::parse(settings["extends"].as_str().unwrap_or(provider))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadOnlyEnforcement {
    Sandbox,
    ToolStrip,
    HostIntercept,
}

impl ReadOnlyEnforcement {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sandbox => "sandbox",
            Self::ToolStrip => "tool_strip",
            Self::HostIntercept => "host_intercept",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModeSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub rank: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub read_only_mode: &'static str,
    pub enforces_read_only: bool,
    pub read_only_enforcement: ReadOnlyEnforcement,
    pub supports_denial_message: bool,
    pub can_steer: bool,
    pub can_rewind_conversation: bool,
    pub can_rewind_files: bool,
    pub supports_subagents: bool,
    pub supports_mcp: bool,
    pub supports_native_fork: bool,
    pub has_read_only_sandbox: bool,
    pub has_native_tool_restriction: bool,
}

impl Capabilities {
    pub fn to_json(self, modes: &[ModeSpec], experiments: ExperimentSupport) -> Value {
        let mode_ranks = modes
            .iter()
            .map(|mode| (mode.id.to_owned(), json!(mode.rank)))
            .collect::<serde_json::Map<_, _>>();
        json!({
            "readOnlyMode": self.read_only_mode,
            "enforcesReadOnly": self.enforces_read_only,
            "readOnlyEnforcement": self.read_only_enforcement.as_str(),
            "supportsDenialMessage": self.supports_denial_message,
            "modeRanks": mode_ranks,
            "canSteer": self.can_steer,
            "canRewindConversation": self.can_rewind_conversation,
            "canRewindFiles": self.can_rewind_files,
            "supportsSubagents": self.supports_subagents,
            "supportsMcp": self.supports_mcp,
            "supportsNativeFork": self.supports_native_fork,
            "hasReadOnlySandbox": self.has_read_only_sandbox,
            "hasNativeToolRestriction": self.has_native_tool_restriction,
            "experiments": {
                "supportsPromptSuggestions": experiments.supports_prompt_suggestions,
                "defaultPromptSuggestions": experiments.default_prompt_suggestions,
                "supportsBackgroundCompaction": experiments.supports_background_compaction,
                "supportsHabits": experiments.supports_habits,
            },
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExperimentSupport {
    pub supports_prompt_suggestions: bool,
    pub default_prompt_suggestions: bool,
    pub supports_background_compaction: bool,
    pub supports_habits: bool,
    pub restarts_on_suggestions_change: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct ProviderSpec {
    pub family: ProviderFamily,
    pub display_name: &'static str,
    pub snapshot_label: Option<&'static str>,
    pub default_listed: bool,
    pub binary_name: &'static str,
    pub home_env_var: &'static str,
    pub default_home_rel: &'static str,
    pub base_url_env_vars: &'static [&'static str],
    pub default_probe_host: &'static str,
    pub modes: &'static [ModeSpec],
    pub offered_mode: &'static str,
    pub read_only_mode: &'static str,
    pub uses_acp_permissions: bool,
    pub capabilities: Capabilities,
    pub experiments: ExperimentSupport,
}

pub enum Command {
    Prompt {
        id: String,
        text: String,
        images: Vec<Value>,
    },
    Rewind {
        message: String,
        turns: u64,
        files: bool,
        conversation: bool,
    },
    StopTask(String),
    Interrupt,
    Answer {
        id: String,
        response: Value,
    },
    Mode(String),
    Model(Option<String>),
    Thinking(Option<String>),
    KeepAlive,
}

pub enum Event {
    Session(String),
    Item(Value),
    Asked(Value),
    Settled(String),
    Usage(Value),
    Mode(String),
    Model(String),
    Thinking(String),
    Title(String),
    Commands(Value),
    SessionCommands(Option<Value>),
    ProviderModels,
    Subagent(Value),
    Sub {
        id: String,
        item: Value,
    },
    Background(Value),
    Rewound(Result<(), String>),
    Suggestion(String),
    ContextMode(String),
    Busy,
    Activity,
    PolicyDenied {
        tool: String,
        reason: String,
        message: String,
    },
    Idle(Outcome),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    TransientNetwork,
    RateLimited,
    UsageLimit { lifts: i64 },
    Auth,
    Fatal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Canceled,
    Failed { kind: FailureKind, message: String },
}

impl Outcome {
    pub fn failed(message: impl Into<String>) -> Self {
        let message = message.into();
        let kind = super::runtime::failure::classify_failure(None, &message);
        Self::Failed { kind, message }
    }

    pub fn failed_with(kind: FailureKind, message: impl Into<String>) -> Self {
        Self::Failed {
            kind,
            message: message.into(),
        }
    }

    pub fn failure_message(&self) -> Option<&str> {
        match self {
            Self::Failed { message, .. } => Some(message.as_str()),
            _ => None,
        }
    }

    pub fn is_transient_network(&self) -> bool {
        matches!(
            self,
            Self::Failed {
                kind: FailureKind::TransientNetwork,
                ..
            }
        )
    }
}

pub struct Start {
    pub family: &'static str,
    pub cwd: String,
    pub settings: Value,
    pub session: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub mode: String,
    pub cost: f64,
    pub env: Vec<(String, String)>,
    pub plugins: Vec<String>,
    pub record: Option<PathBuf>,
    pub append_system_prompt: Option<String>,
    pub additional_directories: Vec<String>,
    pub features: Value,
    pub fork_from: Option<String>,
    pub fork_fallback_context: Option<String>,
    pub access_policy: AccessPolicy,
    pub orchestration: OrchestrationPolicy,
    pub computer: Option<PathBuf>,
    pub skydive: Option<PathBuf>,
}

impl Start {
    pub(crate) fn sync_mode(&mut self, mode: &str) {
        self.mode = mode.to_owned();
        if let AccessPolicy::IsolatedDir {
            ref mut autonomous, ..
        } = self.access_policy
        {
            *autonomous = super::registry::mode_rank(self.family, mode) >= 2;
        }
    }
}

pub type Emit = Box<dyn FnMut(Event)>;

pub(crate) fn policy_context(start: &Start, is_acp: bool) -> crate::policy::PolicyContext<'_> {
    crate::policy::PolicyContext {
        cwd: &start.cwd,
        additional_directories: &start.additional_directories,
        mode_rank: super::registry::mode_rank(start.family, &start.mode),
        access_policy: &start.access_policy,
        orchestration: &start.orchestration,
        is_acp,
    }
}

pub(crate) fn evaluate_asked(
    start: &Start,
    request: &Value,
    is_acp: bool,
) -> crate::policy::Decision {
    let ctx = policy_context(start, is_acp);
    crate::policy::evaluate_asked(&ctx, request)
}
