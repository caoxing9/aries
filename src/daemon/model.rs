//! The client's view of daemon data, decoded leniently from the wire JSON.
//!
//! The wire contract is append-only: new fields, message types and enum
//! values appear without notice, so everything here reads from
//! `serde_json::Value` and ignores what it does not know.

use serde_json::Value;

/// A project: a repository or directory the daemon knows.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub root_path: String,
    /// `git` | `non_git` | `directory`.
    pub kind: String,
}

impl Project {
    pub fn from_json(v: &Value) -> Option<Self> {
        let root_path = str_of(v, "projectRootPath").unwrap_or_default();
        Some(Self {
            id: str_of(v, "projectId")?,
            name: str_of(v, "projectDisplayName")
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| folder_name(&root_path)),
            root_path,
            kind: str_of(v, "projectKind").unwrap_or_default(),
        })
    }

    pub fn is_git(&self) -> bool {
        self.kind == "git"
    }
}

/// A workspace: a checkout (the project's own, or a worktree) agents run in.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Workspace {
    pub id: String,
    pub project_id: String,
    pub project_name: String,
    pub project_root: String,
    pub name: String,
    pub directory: String,
    /// `local_checkout` | `worktree` | `directory` | `checkout`.
    pub kind: String,
    /// `needs_input` | `failed` | `running` | `attention` | `done`.
    pub status: String,
    pub branch: Option<String>,
    pub additions: u64,
    pub deletions: u64,
    pub activity_at: String,
    pub pinned: bool,
    pub archiving: bool,
    pub scripts: Vec<Script>,
    pub labels: Vec<String>,
}

/// A script or service a workspace defines (`paseo.json`).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Script {
    pub name: String,
    pub service: bool,
    pub running: bool,
    pub healthy: Option<bool>,
    pub url: Option<String>,
}

impl Workspace {
    pub fn from_json(v: &Value) -> Option<Self> {
        let project_root = str_of(v, "projectRootPath").unwrap_or_default();
        let diff = v.get("diffStat");
        let num = |k: &str| diff.and_then(|d| d.get(k)).and_then(Value::as_u64).unwrap_or(0);
        Some(Self {
            id: str_of(v, "id")?,
            project_id: str_of(v, "projectId").unwrap_or_default(),
            project_name: str_of(v, "projectDisplayName").unwrap_or_default(),
            directory: str_of(v, "workspaceDirectory").unwrap_or_else(|| project_root.clone()),
            project_root,
            name: str_of(v, "name").unwrap_or_default(),
            kind: str_of(v, "workspaceKind").unwrap_or_default(),
            status: str_of(v, "status").unwrap_or_default(),
            branch: v.pointer("/gitRuntime/currentBranch").and_then(Value::as_str).map(str::to_owned),
            additions: num("additions"),
            deletions: num("deletions"),
            activity_at: str_of(v, "activityAt").unwrap_or_default(),
            pinned: v.get("pinnedAt").is_some_and(|p| !p.is_null()),
            archiving: v.get("archivingAt").is_some_and(|p| !p.is_null()),
            labels: v
                .get("labels")
                .and_then(Value::as_array)
                .map(|l| l.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect())
                .unwrap_or_default(),
            scripts: v
                .get("scripts")
                .and_then(Value::as_array)
                .map(|l| {
                    l.iter()
                        .filter_map(|sc| {
                            Some(Script {
                                name: str_of(sc, "scriptName")?,
                                service: str_of(sc, "type").as_deref() != Some("script"),
                                running: str_of(sc, "lifecycle").as_deref() == Some("running"),
                                healthy: str_of(sc, "health").map(|h| h == "healthy"),
                                url: str_of(sc, "localProxyUrl").or_else(|| str_of(sc, "proxyUrl")).or_else(|| {
                                    sc.get("port").and_then(Value::as_u64).map(|p| format!("http://localhost:{p}"))
                                }),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })
    }

    pub fn is_worktree(&self) -> bool {
        self.kind == "worktree"
    }
}

/// A selectable option (a mode, a thinking level).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Opt {
    pub id: String,
    pub label: String,
    pub description: String,
}

impl Opt {
    fn from_json(v: &Value) -> Option<Self> {
        let id = str_of(v, "id")?;
        // The service names them in English (its permission modes): read
        // in the app's language where the app has their words.
        Some(Self {
            label: crate::i18n::tr(&str_of(v, "label").filter(|l| !l.is_empty()).unwrap_or_else(|| id.clone())),
            description: crate::i18n::tr(&str_of(v, "description").unwrap_or_default()),
            id,
        })
    }
}

/// A provider feature on an agent or a draft: a toggle or a choice.
#[derive(Clone, Debug, PartialEq)]
pub struct Feature {
    pub id: String,
    pub label: String,
    pub description: String,
    /// `Ok(on)` for a toggle, `Err((value, options))` for a choice.
    pub value: Result<bool, (Option<String>, Vec<Opt>)>,
}

impl Feature {
    pub fn from_json(v: &Value) -> Option<Self> {
        let id = str_of(v, "id")?;
        let value = match str_of(v, "type").as_deref() {
            Some("toggle") => Ok(v.get("value").and_then(Value::as_bool).unwrap_or(false)),
            Some("select") => Err((
                str_of(v, "value"),
                v.get("options").and_then(Value::as_array).map(|o| o.iter().filter_map(Opt::from_json).collect()).unwrap_or_default(),
            )),
            _ => return None,
        };
        Some(Self {
            label: str_of(v, "label").unwrap_or_else(|| id.clone()),
            description: str_of(v, "description").or_else(|| str_of(v, "tooltip")).unwrap_or_default(),
            id,
            value,
        })
    }
}

/// A model a provider offers.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Model {
    pub id: String,
    pub label: String,
    pub description: String,
    pub is_default: bool,
    pub thinking: Vec<Opt>,
    pub default_thinking: Option<String>,
    pub context_window: Option<u64>,
}

/// An agent provider (`claude`, `codex`, ...) from the providers snapshot.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Provider {
    pub id: String,
    pub label: String,
    /// `ready` | `loading` | `error` | `unavailable`.
    pub status: String,
    pub enabled: bool,
    pub error: Option<String>,
    pub models: Vec<Model>,
    pub modes: Vec<Opt>,
    pub default_mode: Option<String>,
}

impl Provider {
    pub fn from_json(v: &Value) -> Option<Self> {
        let id = str_of(v, "provider")?;
        let models = v
            .get("models")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter(|m| m.get("isSelectable").and_then(Value::as_bool) != Some(false))
                    .filter_map(|m| {
                        let id = str_of(m, "id")?;
                        Some(Model {
                            label: str_of(m, "label").unwrap_or_else(|| id.clone()),
                            description: str_of(m, "description").unwrap_or_default(),
                            is_default: m.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
                            thinking: m
                                .get("thinkingOptions")
                                .and_then(Value::as_array)
                                .map(|o| o.iter().filter_map(Opt::from_json).collect())
                                .unwrap_or_default(),
                            default_thinking: str_of(m, "defaultThinkingOptionId"),
                            context_window: m.get("contextWindowMaxTokens").and_then(Value::as_u64),
                            id,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(Self {
            label: str_of(v, "label").filter(|l| !l.is_empty()).unwrap_or_else(|| title_case(&id)),
            status: str_of(v, "status").unwrap_or_default(),
            enabled: v.get("enabled").and_then(Value::as_bool).unwrap_or(true),
            error: str_of(v, "error"),
            models,
            modes: v
                .get("modes")
                .and_then(Value::as_array)
                .map(|o| o.iter().filter_map(Opt::from_json).collect())
                .unwrap_or_default(),
            default_mode: str_of(v, "defaultModeId"),
            id,
        })
    }

    /// Usable now: enabled and installed.
    pub fn available(&self) -> bool {
        self.enabled && self.status != "unavailable" && self.status != "error"
    }

    pub fn default_model(&self) -> Option<&Model> {
        self.models.iter().find(|m| m.is_default).or_else(|| self.models.first())
    }

    pub fn model(&self, id: &str) -> Option<&Model> {
        self.models.iter().find(|m| m.id == id)
    }
}

fn title_case(id: &str) -> String {
    let mut c = id.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

/// One agent, as the sidebar and header show it.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Agent {
    pub workspace_id: Option<String>,
    pub model: Option<String>,
    pub mode_id: Option<String>,
    pub thinking_id: Option<String>,
    pub modes: Vec<Opt>,
    pub parent_id: Option<String>,
    pub created_at: String,
    /// Context window used / max, in tokens, and the cost so far.
    pub features: Vec<Feature>,
    pub context_used: Option<u64>,
    pub context_max: Option<u64>,
    pub cost_usd: Option<f64>,
    pub id: String,
    pub title: String,
    pub provider: String,
    pub cwd: String,
    /// `initializing` | `idle` | `running` | `error` | `closed`, or a newer value.
    pub status: String,
    pub requires_attention: bool,
    /// Why it does, as the service says: `finished` | `permission` |
    /// `needs_input` | `error`.
    pub attention_reason: Option<String>,
    pub archived: bool,
    /// Started by a schedule's run (the service labels it `paseo.schedule-id`).
    pub scheduled: bool,
    pub updated_at: String,
    pub pending: Vec<Permission>,
    /// The session's id in the agent's own records (the service's
    /// `persistence`), when it keeps one.
    pub session_id: Option<String>,
    /// Its title was given by someone (Rename; the label `sophon.named`),
    /// not made from its first message.
    pub named: bool,
    /// Pinned to the top of the sidebar (the label `sophon.pinned`).
    pub pinned: bool,
    /// When the user last sent it a message.
    pub last_user_message_at: String,
    /// What the user will likely say next (Claude Code's guess once a turn
    /// is over): offered in the empty composer, Tab takes it.
    pub prompt_suggestion: Option<String>,
}

impl Agent {
    pub fn from_json(v: &Value) -> Option<Self> {
        let id = str_of(v, "id")?;
        let cwd = str_of(v, "cwd").unwrap_or_default();
        let title = str_of(v, "title")
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| folder_name(&cwd));
        Some(Self {
            workspace_id: str_of(v, "workspaceId"),
            model: str_of(v, "model"),
            mode_id: str_of(v, "currentModeId"),
            thinking_id: str_of(v, "thinkingOptionId"),
            modes: v
                .get("availableModes")
                .and_then(Value::as_array)
                .map(|o| o.iter().filter_map(Opt::from_json).collect())
                .unwrap_or_default(),
            parent_id: str_of(v, "parentAgentId"),
            created_at: str_of(v, "createdAt").unwrap_or_default(),
            features: v
                .get("features")
                .and_then(Value::as_array)
                .map(|l| l.iter().filter_map(Feature::from_json).collect())
                .unwrap_or_default(),
            context_used: v.pointer("/lastUsage/contextWindowUsedTokens").and_then(Value::as_u64),
            context_max: v.pointer("/lastUsage/contextWindowMaxTokens").and_then(Value::as_u64),
            cost_usd: v.pointer("/lastUsage/totalCostUsd").and_then(Value::as_f64),
            id,
            title,
            provider: str_of(v, "provider").unwrap_or_default(),
            cwd,
            status: str_of(v, "status").unwrap_or_else(|| "idle".into()),
            requires_attention: v.get("requiresAttention").and_then(Value::as_bool).unwrap_or(false),
            attention_reason: str_of(v, "attentionReason"),
            archived: v.get("archivedAt").is_some_and(|a| !a.is_null()),
            // Only the old service's: it made a workspace for each run and
            // archived it after, so listed they came and went on their own.
            // What an automation starts on this service is a conversation
            // like any other: listed, to read and to go on with.
            scheduled: v["labels"].get("paseo.schedule-id").is_some_and(|value| !value.is_null()),
            named: v.pointer("/labels/sophon.named").and_then(Value::as_str) == Some("1"),
            pinned: v.pointer("/labels/sophon.pinned").and_then(Value::as_str) == Some("1"),
            last_user_message_at: str_of(v, "lastUserMessageAt").unwrap_or_default(),
            prompt_suggestion: str_of(v, "promptSuggestion").filter(|s| !s.trim().is_empty()),
            updated_at: str_of(v, "updatedAt").unwrap_or_default(),
            session_id: v.pointer("/persistence/sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned),
            pending: v
                .get("pendingPermissions")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Permission::from_json).collect())
                .unwrap_or_default(),
        })
    }

    pub fn is_running(&self) -> bool {
        self.status == "running" || self.status == "initializing"
    }
}

/// A permission the agent waits on.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Permission {
    pub id: String,
    /// `tool` | `plan` | `question` | `mode` | `other`.
    pub kind: String,
    /// The tool's input as sent (questions and plans read it).
    pub input: Option<Value>,
    pub title: String,
    pub description: String,
    pub actions: Vec<PermissionAction>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct PermissionAction {
    pub id: String,
    pub label: String,
    pub allow: bool,
}

impl Permission {
    pub fn from_json(v: &Value) -> Option<Self> {
        let id = str_of(v, "id")?;
        let title = str_of(v, "title")
            .or_else(|| str_of(v, "name"))
            .unwrap_or_else(|| "Permission requested".into());
        let description = str_of(v, "description")
            .or_else(|| v.get("input").map(summarize_input))
            .unwrap_or_default();
        let actions = v
            .get("actions")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|a| {
                        Some(PermissionAction {
                            id: str_of(a, "id")?,
                            label: str_of(a, "label").unwrap_or_default(),
                            allow: a.get("behavior").and_then(Value::as_str) == Some("allow"),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(Self {
            id,
            kind: str_of(v, "kind").unwrap_or_default(),
            input: v.get("input").cloned(),
            title,
            description,
            actions,
        })
    }
}

/// A line of a todo list: done or not, what it says, and while it is the
/// one under way, its wording for that ("Running the tests").
#[derive(Clone, Debug, PartialEq)]
pub struct TodoLine {
    pub done: bool,
    pub text: String,
    pub doing: Option<String>,
}

/// One row of an agent's conversation.
#[derive(Clone, Debug, PartialEq)]
pub enum Item {
    /// `images`: what was attached, as data URIs, for the bubble's
    /// thumbnails (the host's echo of a message carries its text only).
    /// `at`: when it was sent (RFC 3339), as the host recorded it.
    User { text: String, message_id: Option<String>, images: Vec<String>, at: Option<String> },
    /// `at`: when it began to be written (RFC 3339), as the host recorded it.
    Assistant { text: String, at: Option<String> },
    Reasoning { text: String },
    /// `kind` is the detail type: `shell`, `read`, `edit`, `write`, `search`, `fetch`, `sub_agent`, ...
    /// `detail`: the call's detail object as the daemon sent it (its
    /// `type` says which fields it has), `error` what failed.
    Tool { call_id: String, name: String, kind: String, status: String, summary: String, detail: Value, error: Option<String> },
    /// A todo list; `live`: Claude Code's task list, one list that each
    /// change sends whole again (it takes the place of its last state).
    Todo { lines: Vec<TodoLine>, live: bool },
    Error { message: String },
    Notice { message: String },
    /// Claude Code retrying a failed API request: the attempt that failed
    /// (of `max`), the HTTP status when there was one, Claude Code's word
    /// for the error, and the wait before the next attempt.
    Retry { attempt: u32, max: u32, status: Option<u16>, error: String, delay_ms: u64 },
}

/// The start of the notice the bundled service makes of Claude Code's
/// `api_retry` message (`scripts/bundle-service.sh` adds it):
/// `API retry 3/10 · 529 overloaded_error · 12000 ms` (status `-` when none).
const RETRY_PREFIX: &str = "API retry ";

/// A retry notice's parts, `None` for any other notice.
fn retry_of(message: &str) -> Option<Item> {
    let mut parts = message.strip_prefix(RETRY_PREFIX)?.split(" · ");
    let (attempt, max) = parts.next()?.split_once('/')?;
    let (status, error) = parts.next()?.split_once(' ').unwrap_or(("-", ""));
    let delay_ms = parts.next()?.strip_suffix(" ms")?.parse().ok()?;
    Some(Item::Retry {
        attempt: attempt.parse().ok()?,
        max: max.parse().ok()?,
        status: status.parse().ok(),
        error: error.to_owned(),
        delay_ms,
    })
}

/// Keeps the last of each run of retries: one row says how far it got.
pub fn collapse_retries(items: &mut Vec<Item>) {
    let mut out: Vec<Item> = Vec::with_capacity(items.len());
    for item in items.drain(..) {
        if matches!(item, Item::Retry { .. }) && matches!(out.last(), Some(Item::Retry { .. })) {
            out.pop();
        }
        out.push(item);
    }
    *items = out;
}

/// What a conversation says in place of the agent's own failure when its
/// session is open somewhere else.
const ELSEWHERE: &str = "This conversation is open somewhere else: a Claude Code session in a terminal or in the background ({}). It stays open there between replies, even while nothing runs, and a session is open in one place at a time, so messages cannot be sent from here. To go on here, close it there first: claude stop {}";

/// The session Claude Code names when it refuses to resume one that is
/// running in the background, in the failure the service shows as the
/// agent's message ("[System Error] … Error: That session is running in
/// the background (8bd78e07). Run `claude attach` …").
fn running_elsewhere(message: &str) -> Option<String> {
    if !message.trim_start().starts_with("[System Error]") {
        return None;
    }
    let after = message.split("That session is running in the background (").nth(1)?;
    let session = after.split(')').next()?.trim();
    (!session.is_empty() && session.len() <= 64 && session.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')).then(|| session.to_owned())
}

impl Item {
    /// Decodes a timeline item; `None` for kinds this client does not show.
    pub fn from_json(v: &Value) -> Option<Self> {
        let text = || str_of(v, "text").unwrap_or_default();
        Some(match v.get("type")?.as_str()? {
            "user_message" => Item::User { text: text(), message_id: str_of(v, "messageId"), images: vec![], at: str_of(v, "at") },
            "assistant_message" => match running_elsewhere(&text()) {
                Some(session) => Item::Error { message: crate::i18n::tf(ELSEWHERE, &[&session, &session]) },
                None => Item::Assistant { text: text(), at: str_of(v, "at") },
            },
            "reasoning" => Item::Reasoning { text: text() },
            "tool_call" => Item::Tool {
                call_id: str_of(v, "callId").unwrap_or_default(),
                name: str_of(v, "name").unwrap_or_default(),
                kind: v.pointer("/detail/type").and_then(Value::as_str).unwrap_or_default().to_owned(),
                status: str_of(v, "status").unwrap_or_default(),
                summary: v.get("detail").map(summarize_tool).unwrap_or_default(),
                detail: v.get("detail").cloned().unwrap_or(Value::Null),
                error: v.get("error").filter(|e| !e.is_null()).map(|e| match e.as_str() {
                    Some(s) => s.to_owned(),
                    None => e.get("message").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| e.to_string()),
                }),
            },
            "todo" => Item::Todo {
                lines: v
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .map(|t| {
                                let status = t.get("status").and_then(Value::as_str);
                                let done = t.get("completed").and_then(Value::as_bool).unwrap_or(false) || status == Some("completed");
                                let text = str_of(t, "text").unwrap_or_default();
                                let doing = (status == Some("in_progress") && !done)
                                    .then(|| str_of(t, "activeForm").filter(|a| !a.trim().is_empty()).unwrap_or_else(|| text.clone()));
                                TodoLine { done, text, doing }
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                live: v.get("tasks").and_then(Value::as_bool).unwrap_or(false),
            },
            "error" => Item::Error { message: str_of(v, "message").unwrap_or_default() },
            "notification" => {
                let message = str_of(v, "message").unwrap_or_default();
                retry_of(&message).unwrap_or(Item::Notice { message })
            }
            "compaction" => Item::Notice {
                message: if str_of(v, "status").as_deref() == Some("loading") { COMPACTING.into() } else { COMPACTED.into() },
            },
            _ => return None,
        })
    }
}

/// Applies a live stream item the way the daemon's own client does: assistant and
/// reasoning text arrive as deltas appended to the row being written, tool
/// calls replace their earlier state by `callId`, and an echoed user message
/// that is already shown (sent from here) is not added twice.
pub fn apply_live(items: &mut Vec<Item>, incoming: Item) {
    match incoming {
        Item::Assistant { text, at } => match items.last_mut() {
            Some(Item::Assistant { text: last, at: began }) => {
                last.push_str(&text);
                if began.is_none() {
                    *began = at;
                }
            }
            _ if text.trim().is_empty() => {}
            _ => items.push(Item::Assistant { text, at }),
        },
        Item::Reasoning { text } => match items.last_mut() {
            Some(Item::Reasoning { text: last }) => last.push_str(&text),
            _ => items.push(Item::Reasoning { text }),
        },
        Item::Tool { ref call_id, .. } if !call_id.is_empty() => {
            let existing = items
                .iter_mut()
                .rev()
                .find(|i| matches!(i, Item::Tool { call_id: c, .. } if c == call_id));
            match existing {
                Some(row) => *row = incoming,
                None => items.push(incoming),
            }
        }
        Item::User { ref text, ref message_id, .. } => {
            let duplicate = items.iter().rev().take(4).any(|i| match i {
                Item::User { text: t, message_id: m, .. } => {
                    (message_id.is_some() && m == message_id) || (m.is_none() && t == text)
                }
                _ => false,
            });
            if !duplicate {
                items.push(incoming);
            }
        }
        // A turn's task list: its new state in place of this turn's earlier one.
        Item::Todo { .. } => {
            let existing = items
                .iter()
                .enumerate()
                .rev()
                .take_while(|(_, i)| !matches!(i, Item::User { .. }))
                .find_map(|(idx, i)| matches!(i, Item::Todo { .. }).then_some(idx));
            match existing {
                Some(at) => items[at] = incoming,
                None => items.push(incoming),
            }
        }
        Item::Retry { .. } => {
            // The next attempt's word replaces the last one's.
            if matches!(items.last(), Some(Item::Retry { .. })) {
                items.pop();
            }
            items.push(incoming);
        }
        // One compaction is one row: said once however often the agent says
        // it is at it, and that row is the one that says it is done.
        Item::Notice { ref message } if message == COMPACTING || message == COMPACTED => {
            let under_way = items.iter().rposition(|i| matches!(i, Item::Notice { message } if message == COMPACTING));
            match under_way {
                Some(row) if message == COMPACTED => items[row] = incoming,
                Some(_) => {}
                None => items.push(incoming),
            }
        }
        other => items.push(other),
    }
}

/// What a compaction under way and one done are said as.
const COMPACTING: &str = "Compacting context…";
const COMPACTED: &str = "Context compacted";

/// A page of the host's rows with each compaction as its one row, as
/// `apply_live` leaves them: a record written before the host said it once
/// has a row for every time the agent said it was at it.
pub fn settled(rows: Vec<Item>) -> Vec<Item> {
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        match row {
            Item::Notice { ref message } if message == COMPACTING || message == COMPACTED => apply_live(&mut items, row),
            Item::Todo { .. } => apply_live(&mut items, row),
            other => items.push(other),
        }
    }
    items
}

/// The host's rows for a refetched timeline, keeping the images the rows
/// shown before had: the host's copy of a user message carries its text
/// alone, so without this a reset (a finished turn's) drops the thumbnails.
/// Matched by message id, else by text.
pub fn carry_images(old: &[Item], new: &mut [Item]) {
    let had: Vec<(&Option<String>, &String, &Vec<String>)> = old
        .iter()
        .filter_map(|i| match i {
            Item::User { text, message_id, images, .. } if !images.is_empty() => Some((message_id, text, images)),
            _ => None,
        })
        .collect();
    if had.is_empty() {
        return;
    }
    for item in new.iter_mut() {
        let Item::User { text, message_id, images, .. } = item else { continue };
        if !images.is_empty() {
            continue;
        }
        let found = had
            .iter()
            .find(|(m, _, _)| message_id.is_some() && *m == message_id)
            .or_else(|| had.iter().find(|(_, t, _)| t.trim() == text.trim()));
        if let Some((_, _, i)) = found {
            *images = (*i).clone();
        }
    }
}

fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_owned)
}

pub(crate) fn folder_name(path: &str) -> String {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or(path).to_owned()
}

fn summarize_tool(detail: &Value) -> String {
    let field = |k: &str| str_of(detail, k);
    match detail.get("type").and_then(Value::as_str) {
        Some("shell") => field("command"),
        Some("read" | "edit" | "write") => field("filePath"),
        Some("search") => field("query"),
        Some("fetch") => field("url"),
        Some("sub_agent") => field("description").or_else(|| field("title")),
        Some("plain_text") => field("text"),
        _ => None,
    }
    .unwrap_or_default()
}

fn summarize_input(input: &Value) -> String {
    for key in ["command", "file_path", "filePath", "path", "url", "query", "description"] {
        if let Some(s) = input.get(key).and_then(Value::as_str) {
            return s.to_owned();
        }
    }
    let s = input.to_string();
    if s.len() > 400 { format!("{}…", &s[..s.floor_char_boundary(400)]) } else { s }
}

/// One changed file of a workspace, with its hunks as unified patch text
/// (what `DiffView` reads).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct DiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub is_new: bool,
    pub is_deleted: bool,
    pub additions: u64,
    pub deletions: u64,
    /// `ok` | `too_large` | `binary`.
    pub status: String,
    pub patch: String,
}

impl DiffFile {
    pub fn from_json(v: &Value) -> Option<Self> {
        let path = str_of(v, "path")?;
        let old_path = str_of(v, "oldPath");
        let is_new = v.get("isNew").and_then(Value::as_bool).unwrap_or(false);
        let is_deleted = v.get("isDeleted").and_then(Value::as_bool).unwrap_or(false);
        let old = old_path.clone().unwrap_or_else(|| path.clone());
        let mut patch = format!("diff --git a/{old} b/{path}\n");
        if is_new {
            patch.push_str("new file mode 100644\n");
        }
        if is_deleted {
            patch.push_str("deleted file mode 100644\n");
        }
        patch.push_str(&format!("--- {}\n", if is_new { "/dev/null".to_owned() } else { format!("a/{old}") }));
        patch.push_str(&format!("+++ {}\n", if is_deleted { "/dev/null".to_owned() } else { format!("b/{path}") }));
        for h in v.get("hunks").and_then(Value::as_array).into_iter().flatten() {
            let n = |k: &str| h.get(k).and_then(Value::as_u64).unwrap_or(0);
            patch.push_str(&format!(
                "@@ -{},{} +{},{} @@\n",
                n("oldStart"),
                n("oldCount"),
                n("newStart"),
                n("newCount")
            ));
            for line in h.get("lines").and_then(Value::as_array).into_iter().flatten() {
                let content = line.get("content").and_then(Value::as_str).unwrap_or_default();
                let prefix = match line.get("type").and_then(Value::as_str) {
                    Some("add") => '+',
                    Some("remove") => '-',
                    Some("context") => ' ',
                    _ => continue,
                };
                patch.push(prefix);
                patch.push_str(content);
                patch.push('\n');
            }
        }
        Some(Self {
            additions: v.get("additions").and_then(Value::as_u64).unwrap_or(0),
            deletions: v.get("deletions").and_then(Value::as_u64).unwrap_or(0),
            status: str_of(v, "status").unwrap_or_else(|| "ok".into()),
            path,
            old_path,
            is_new,
            is_deleted,
            patch,
        })
    }
}

/// One question of an `AskUserQuestion`-style permission.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Question {
    pub header: String,
    pub question: String,
    pub options: Vec<(String, String)>,
    pub multi: bool,
}

/// The questions a `question` permission asks, when its input carries them.
pub fn questions_of(input: &Value) -> Option<Vec<Question>> {
    let list = input.get("questions")?.as_array()?;
    list.iter()
        .map(|q| {
            let question = str_of(q, "question").unwrap_or_default();
            Some(Question {
                header: str_of(q, "header").filter(|h| !h.is_empty()).unwrap_or_else(|| question.clone()),
                options: q
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|o| {
                        o.iter()
                            .filter_map(|o| Some((str_of(o, "label")?, str_of(o, "description").unwrap_or_default())))
                            .collect()
                    })
                    .unwrap_or_default(),
                multi: q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                question,
            })
        })
        .collect()
}

/// The plan text of a `plan` permission.
pub fn plan_of(input: &Value) -> Option<String> {
    str_of(input, "plan").filter(|p| !p.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_codes_task_list_is_one_row_its_last_state() {
        let list = |items: Value| Item::from_json(&json!({ "type": "todo", "tasks": true, "items": items })).unwrap();
        let first = list(json!([{ "text": "Test", "status": "pending" }]));
        let then = list(json!([{ "text": "Test", "status": "in_progress", "activeForm": "Testing" }, { "text": "Ship", "status": "pending" }]));
        let mut items = vec![Item::Notice { message: "x".into() }];
        apply_live(&mut items, first.clone());
        items.push(Item::Notice { message: "y".into() });
        apply_live(&mut items, then.clone());
        assert_eq!(items.len(), 3);
        assert_eq!(items[1], then);
        let Item::Todo { lines, live } = &items[1] else { panic!() };
        assert!(live);
        assert_eq!(lines[0].doing.as_deref(), Some("Testing"));
        assert_eq!(lines[1].doing, None);
        // The host's rows, read again: the same one row.
        assert_eq!(settled(vec![first, Item::Notice { message: "y".into() }, then.clone()]), vec![then, Item::Notice { message: "y".into() }]);
    }

    #[test]
    fn todo_lists_collapse_within_a_turn_and_stay_separate_across_turns() {
        let legacy = |items: Value| Item::from_json(&json!({ "type": "todo", "items": items })).unwrap();
        let u1 = Item::User { text: "first".into(), message_id: None, images: vec![], at: None };
        let u2 = Item::User { text: "second".into(), message_id: None, images: vec![], at: None };
        let t1a = legacy(json!([{ "text": "Rebase", "completed": false }]));
        let t1b = legacy(json!([{ "text": "Rebase", "completed": true }]));
        let t2 = legacy(json!([{ "text": "Ship", "completed": false }]));
        let page = settled(vec![u1.clone(), t1a.clone(), t1a, t1b.clone(), u2.clone(), t2.clone(), t2.clone()]);
        assert_eq!(page, vec![u1, t1b, u2, t2]);
    }

    #[test]
    fn a_compaction_is_one_row_however_often_it_is_said() {
        let said = |status: &str| Item::from_json(&json!({ "type": "compaction", "status": status })).unwrap();
        let mut items = vec![];
        apply_live(&mut items, said("loading"));
        apply_live(&mut items, Item::User { text: "and this".into(), message_id: None, images: vec![], at: None });
        apply_live(&mut items, said("loading"));
        apply_live(&mut items, said("loading"));
        assert_eq!(items.len(), 2);
        apply_live(&mut items, said("completed"));
        assert_eq!(items[0], Item::Notice { message: "Context compacted".into() });
        assert_eq!(items.len(), 2);
        // The next one is its own row, and a stored page reads the same.
        apply_live(&mut items, said("loading"));
        assert_eq!(items.len(), 3);
        let page = settled(vec![said("loading"), said("loading"), said("completed"), said("completed")]);
        assert_eq!(page, vec![Item::Notice { message: "Context compacted".into() }; 2]);
    }

    #[test]
    fn a_retry_notice_reads_as_a_retry_and_a_run_of_them_as_its_last() {
        let notice = |m: &str| Item::from_json(&json!({ "type": "notification", "level": "warning", "message": m })).unwrap();
        let first = notice("API retry 1/10 · 529 overloaded_error · 600 ms");
        assert_eq!(first, Item::Retry { attempt: 1, max: 10, status: Some(529), error: "overloaded_error".into(), delay_ms: 600 });
        assert_eq!(
            notice("API retry 2/10 · - unknown · 1200 ms"),
            Item::Retry { attempt: 2, max: 10, status: None, error: "unknown".into(), delay_ms: 1200 }
        );
        assert_eq!(notice("API retry soon"), Item::Notice { message: "API retry soon".into() });

        let mut items = vec![Item::User { text: "hi".into(), message_id: None, images: vec![], at: None }];
        apply_live(&mut items, first.clone());
        apply_live(&mut items, notice("API retry 2/10 · - unknown · 1200 ms"));
        assert_eq!(items.len(), 2);
        assert!(matches!(items[1], Item::Retry { attempt: 2, .. }));

        let mut page = vec![first.clone(), first.clone(), Item::Assistant { text: "ok".into(), at: None }, first];
        collapse_retries(&mut page);
        assert_eq!(page.len(), 3);
    }

    #[test]
    fn assistant_deltas_merge_into_one_row() {
        let mut items = vec![Item::User { text: "hi".into(), message_id: None, images: vec![], at: None }];
        apply_live(&mut items, Item::Assistant { text: "Hel".into(), at: None });
        apply_live(&mut items, Item::Assistant { text: "lo".into(), at: None });
        assert_eq!(items.len(), 2);
        assert_eq!(items[1], Item::Assistant { text: "Hello".into(), at: None });
    }

    #[test]
    fn tool_calls_replace_by_call_id() {
        let mut items = vec![];
        let tool = |status: &str| Item::Tool {
            call_id: "c1".into(),
            name: "Bash".into(),
            kind: "shell".into(),
            status: status.into(),
            detail: Value::Null,
            error: None,
            summary: "ls".into(),
        };
        apply_live(&mut items, tool("running"));
        apply_live(&mut items, Item::Assistant { text: "ok".into(), at: None });
        apply_live(&mut items, tool("completed"));
        assert_eq!(items.len(), 2);
        assert!(matches!(&items[0], Item::Tool { status, .. } if status == "completed"));
    }

    #[test]
    fn a_refetch_keeps_the_images_sent_with_a_message() {
        let old = vec![Item::User { text: "look".into(), message_id: Some("m1".into()), images: vec!["data:x".into()], at: None }];
        let mut new = vec![
            Item::User { text: "look".into(), message_id: Some("m1".into()), images: vec![], at: None },
            Item::Assistant { text: "ok".into(), at: None },
        ];
        carry_images(&old, &mut new);
        assert!(matches!(&new[0], Item::User { images, .. } if images == &vec!["data:x".to_owned()]));
    }

    #[test]
    fn echoed_user_message_is_not_duplicated() {
        let mut items = vec![Item::User { text: "fix it".into(), message_id: Some("m1".into()), images: vec![], at: None }];
        apply_live(&mut items, Item::User { text: "fix it".into(), message_id: Some("m1".into()), images: vec![], at: None });
        assert_eq!(items.len(), 1);
    }

    #[test]
    fn decodes_agent_with_permission() {
        let agent = Agent::from_json(&json!({
            "id": "a1", "provider": "claude", "cwd": "/Users/me/code/app", "status": "running",
            "title": null, "futureField": 1,
            "pendingPermissions": [{
                "id": "p1", "provider": "claude", "name": "Bash", "kind": "tool",
                "input": {"command": "rm -rf build"},
                "actions": [{"id": "allow", "label": "Allow", "behavior": "allow"}]
            }]
        }))
        .unwrap();
        assert_eq!(agent.title, "app");
        assert!(agent.is_running());
        assert_eq!(agent.pending[0].description, "rm -rf build");
        assert!(agent.pending[0].actions[0].allow);
    }

    #[test]
    fn an_agent_a_schedule_started_is_known_by_its_label() {
        let run = json!({"id": "a1", "provider": "claude", "cwd": "/x", "status": "idle",
            "labels": {"paseo.schedule-id": "e9156b21", "paseo.schedule-run": "r1"}});
        assert!(Agent::from_json(&run).unwrap().scheduled);
        let own = json!({"id": "a2", "provider": "claude", "cwd": "/x", "status": "idle", "labels": {"team": "a"}});
        assert!(!Agent::from_json(&own).unwrap().scheduled);
        assert!(!Agent::from_json(&json!({"id": "a3", "provider": "claude", "cwd": "/x", "status": "idle"})).unwrap().scheduled);
    }

    #[test]
    fn rebuilds_a_unified_patch() {
        let f = DiffFile::from_json(&json!({
            "path": "src/a.rs", "isNew": false, "isDeleted": false, "additions": 1, "deletions": 1,
            "hunks": [{"oldStart": 1, "oldCount": 2, "newStart": 1, "newCount": 2, "lines": [
                {"type": "header", "content": "@@ -1,2 +1,2 @@"},
                {"type": "context", "content": "fn a() {"},
                {"type": "remove", "content": "    1"},
                {"type": "add", "content": "    2"}
            ]}]
        }))
        .unwrap();
        assert!(f.patch.contains("--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,2 +1,2 @@\n fn a() {\n-    1\n+    2\n"));
    }

    #[test]
    fn parses_questions() {
        let qs = questions_of(&json!({"questions": [
            {"question": "Which db?", "header": "DB", "multiSelect": false,
             "options": [{"label": "Postgres", "description": "relational"}, {"label": "Redis"}]}
        ]}))
        .unwrap();
        assert_eq!(qs[0].header, "DB");
        assert_eq!(qs[0].options.len(), 2);
        assert!(!qs[0].multi);
    }

    #[test]
    fn unknown_item_types_are_skipped() {
        assert!(Item::from_json(&json!({"type": "something_new"})).is_none());
        let tool = Item::from_json(&json!({
            "type": "tool_call", "callId": "c", "name": "Read", "status": "completed",
            "detail": {"type": "read", "filePath": "src/main.rs"}
        }));
        assert!(matches!(tool, Some(Item::Tool { summary, .. }) if summary == "src/main.rs"));
    }
}

#[cfg(test)]
mod elsewhere_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_session_running_elsewhere_is_said_plainly() {
        let refused = "[System Error] Claude Code process exited with code 1\n\ncode: 1\n\nError: That session is running in the background (8bd78e07). Run `claude attach 8bd78e07` to open it, or `claude stop 8bd78e07` first to resume it here. Add --fork-session to branch off a copy instead.";
        assert_eq!(running_elsewhere(refused).as_deref(), Some("8bd78e07"));
        let item = Item::from_json(&json!({ "type": "assistant_message", "text": refused })).unwrap();
        assert!(matches!(item, Item::Error { message } if message.contains("claude stop 8bd78e07")));
        // The agent quoting the sentence is the agent's message still.
        assert_eq!(running_elsewhere("It said: That session is running in the background (8bd78e07)."), None);
        assert_eq!(running_elsewhere("[System Error] Claude Code process exited with code 1"), None);
    }
}
