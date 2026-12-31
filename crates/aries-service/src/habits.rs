//! AI-First habit-aware next-step suggestions (`habitSuggestions`).
//!
//! Two asynchronous AI loops driven by a user-selected (or auto-selected)
//! provider model through public CLI single-turn modes (`provider::complete`):
//!
//! 1. **Background habit induction (`analyze`)**: reads recent interactive
//!    conversations and maintains a compact set of recurring personal workflow
//!    habits in `<home>/habits.json` (mode `0600`). Users never fill out manual
//!    rules or trigger forms — they can simply delete any learned habit they
//!    don't want, which records a negative exclusion so the model won't re-add it.
//! 2. **Live contextual generation (`suggest_for_agent`)**: when an interactive
//!    turn finishes and awaits user input, sends the last few turns, lightweight
//!    git state, and the user's learned habits to the configured model to craft
//!    0–2 fresh, context-aware suggestions (`label` + `prompt`) displayed above
//!    the composer. Returns empty when no habit naturally applies (e.g., when
//!    the agent asked a clarifying question or hit an error).

use crate::{
    host::{Shared, envelope},
    provider::complete,
    timeline::Timeline,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::task::JoinHandle;

const STORE_FILE: &str = "habits.json";
const SCHEMA_VERSION: u32 = 1;
const MAX_HABITS: usize = 12;
const MAX_REJECTED: usize = 32;
const MAX_SUMMARY_CHARS: usize = 140;
const MAX_LABEL_CHARS: usize = 36;
const MAX_PROMPT_CHARS: usize = 280;
const MAX_SUGGESTIONS: usize = 2;

/// Minimum new interactive user messages before triggering background refresh.
const AUTO_ANALYZE_MIN_NEW_MESSAGES: usize = 6;
/// Minimum interval between automatic background inductions (15 minutes).
const AUTO_ANALYZE_COOLDOWN_MS: i64 = 15 * 60 * 1000;
/// Maximum recent interactive conversations sampled for habit induction.
const MAX_SESSIONS_SAMPLED: usize = 36;
/// Maximum user turns sent to the induction prompt.
const MAX_DIGEST_TURNS: usize = 96;
/// Character budget for the induction prompt's history digest.
const DIGEST_CHAR_BUDGET: usize = 12_000;
/// Character budget for the live conversation snippet.
const LIVE_CONTEXT_BUDGET: usize = 2_600;

const ANALYZE_TIMEOUT: Duration = Duration::from_secs(60);
const SUGGEST_TIMEOUT: Duration = Duration::from_secs(30);

const ANALYZE_SYSTEM_PROMPT: &str = r#"You analyze a developer's past conversations with coding agents to identify recurring personal workflow habits — behaviors the user repeatedly asks for across multiple sessions (e.g., reviewing code then opening a PR and merging when CI passes; creating a new branch before edits; verifying edge cases with unit tests after a fix).

Rules:
- Only keep genuine recurring workflow habits that appear across multiple sessions or clearly reflect how the user likes to move work forward.
- Never include one-off tasks, specific bug fixes, file paths, PR numbers, secrets, or trivial acknowledgments ("ok", "continue").
- Write each habit as ONE concise, natural sentence in the user's primary language (matching the conversations). Keep each summary under 60 characters when Chinese or under 110 characters when English.
- Preserve existing habits that still hold (you may merge duplicates or refine wording slightly).
- NEVER re-add or paraphrase any habit listed under REJECTED_HABITS.
- Return at most 10 habits. If there isn't enough recurring evidence yet, return fewer (or an empty array).
- Output ONLY strict JSON with no commentary:
{"habits":[{"summary":"...","scope":null}]}
Set "scope" to the repository key string only if the habit is strictly specific to one project; otherwise use null."#;

const SUGGEST_SYSTEM_PROMPT: &str = r#"You assist a user in a coding-agent chat by suggesting 0 to 2 next-step prompts based on the user's recurring workflow habits and the exact current conversation state.

Rules:
- First decide whether this exact moment naturally matches one of the user's habits.
- Return {"suggestions":[]} (empty) whenever:
  * The assistant just asked the user a question or is waiting for a decision/clarification.
  * The last turn failed with an unresolved error.
  * The user already completed that workflow step and nothing new happened since.
  * No habit naturally applies right now. Silence is far better than a forced suggestion.
- When a habit genuinely fits, craft a LIVE, context-aware prompt tailored to the actual files, module, branch, PR, or plan in this conversation — NEVER output a rigid generic template if specific context is available.
- Match the user's language and natural tone.
- Each suggestion has:
  * "label": ultra-short scannable action title shown on a compact pill (Chinese: 4–12 chars; English: 2–5 words; no trailing punctuation).
  * "prompt": the complete, ready-to-send message filled into the composer when clicked (plain text, single line, <= 200 chars, never starting with "/" or "@").
- Output ONLY strict JSON with no extra text:
{"suggestions":[{"label":"...","prompt":"..."}]}"#;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub habits: Vec<Habit>,
    #[serde(default)]
    pub rejected: Vec<String>,
    #[serde(default)]
    pub last_analyzed_at: Option<i64>,
    #[serde(default)]
    pub analyzed_messages: usize,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_version() -> u32 {
    SCHEMA_VERSION
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Habit {
    pub id: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HabitSuggestion {
    pub id: String,
    pub label: String,
    pub prompt: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
    pub enabled: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
}

impl Settings {
    pub fn from_config(config: &Value) -> Self {
        let node = &config["experiments"]["habitSuggestions"];
        let enabled = node["enabled"].as_bool().unwrap_or(false);
        let provider = node["provider"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let model = node["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Self {
            enabled,
            provider,
            model,
        }
    }
}

/// Per-host runtime state machine for single-flight induction and per-agent
/// live suggestion generation cancellation.
#[derive(Default)]
struct Runtime {
    analyzing: bool,
    analyze_gen: u64,
    analyze_task: Option<JoinHandle<()>>,
    suggest_gen: HashMap<String, u64>,
    suggest_tasks: HashMap<String, JoinHandle<()>>,
}

thread_local! {
    static RUNTIMES: RefCell<HashMap<PathBuf, Runtime>> = RefCell::new(HashMap::new());
}

fn with_runtime<T>(home: &Path, f: impl FnOnce(&mut Runtime) -> T) -> T {
    RUNTIMES.with(|map| {
        let mut map = map.borrow_mut();
        let rt = map.entry(home.to_path_buf()).or_default();
        f(rt)
    })
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn new_id(prefix: &str) -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}_{}", &raw[..10])
}

fn store_path(home: &Path) -> PathBuf {
    home.join(STORE_FILE)
}

pub fn load(home: &Path) -> Store {
    let path = store_path(home);
    let Ok(bytes) = fs::read(&path) else {
        return Store::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub fn save(home: &Path, store: &Store) -> io::Result<()> {
    use io::Write;
    fs::create_dir_all(home)?;
    let bytes = serde_json::to_vec_pretty(store).map_err(io::Error::other)?;
    let mut file = tempfile::NamedTempFile::new_in(home)?;
    file.write_all(&bytes)?;
    file.as_file().sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600));
    }
    file.persist(store_path(home)).map_err(|e| e.error)?;
    Ok(())
}

fn is_interactive_agent(agent: &Value) -> bool {
    !agent["parentAgentId"].is_string()
        && !agent["lineage"]["parentAgentId"].is_string()
        // Another computer's user speaks in it, not this one's.
        && !crate::borrow::is_lent(agent)
        && !agent["labels"]["aries.schedule-id"].is_string()
}

/// Rejects obvious credentials / API keys / tokens before text is stored or
/// forwarded to a completion model.
fn looks_sensitive(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    for marker in [
        "sk-ant-",
        "sk-proj-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "glpat-",
        "npm_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "-----begin ",
        "bearer ",
    ] {
        if lower.contains(marker) {
            return true;
        }
    }
    // Check token-shaped prefixes with length bounds to avoid false positives on prose.
    for token in text.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '=' | ':' | ',' | ';' | '(' | ')' | '[' | ']'
            )
    }) {
        if (token.starts_with("AKIA") || token.starts_with("ASIA"))
            && token.len() >= 16
            && token.chars().all(|c| c.is_ascii_alphanumeric())
        {
            return true;
        }
        if let Some(rest) = token.strip_prefix("sk-")
            && rest.len() >= 16
            && rest
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return true;
        }
        if token.starts_with("AIza") && token.len() >= 30 {
            return true;
        }
    }
    false
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_owned()
    } else {
        let mut s: String = text.chars().take(max.saturating_sub(1)).collect();
        s.push('…');
        s
    }
}

fn normalize_key(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !c.is_ascii_punctuation()
                && !"，。！？、；：（）「」『』“”‘’".contains(*c)
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// Extracts the outermost JSON object from a model reply, tolerating markdown
/// code fences or brief surrounding prose.
pub(crate) fn extract_json(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed)
        && v.is_object()
    {
        return Some(v);
    }
    // Strip ```json ... ``` fenced block if present.
    if let Some(start) = trimmed.find("```") {
        let after = &trimmed[start + 3..];
        let body_start = after.find('\n').map_or(0, |i| i + 1);
        let body = &after[body_start..];
        if let Some(end) = body.find("```")
            && let Ok(v) = serde_json::from_str::<Value>(body[..end].trim())
            && v.is_object()
        {
            return Some(v);
        }
    }
    // Scan for outermost `{ ... }`.
    let first = trimmed.find('{')?;
    let last = trimmed.rfind('}')?;
    if last <= first {
        return None;
    }
    serde_json::from_str::<Value>(&trimmed[first..=last])
        .ok()
        .filter(Value::is_object)
}

fn parse_habits_reply(raw: &str, existing: &[Habit], rejected: &[String]) -> Option<Vec<Habit>> {
    let parsed = extract_json(raw)?;
    let arr = parsed["habits"].as_array()?;
    let rejected_keys: HashSet<String> = rejected.iter().map(|s| normalize_key(s)).collect();
    let existing_by_key: HashMap<String, &Habit> = existing
        .iter()
        .map(|h| (normalize_key(&h.summary), h))
        .collect();
    let now = now_ms();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in arr {
        let Some(raw_summary) = entry["summary"].as_str() else {
            continue;
        };
        let summary = one_line(raw_summary);
        let count = summary.chars().count();
        if count < 4 || count > MAX_SUMMARY_CHARS || looks_sensitive(&summary) {
            continue;
        }
        let key = normalize_key(&summary);
        if key.is_empty() || rejected_keys.contains(&key) || !seen.insert(key.clone()) {
            continue;
        }
        let scope = entry["scope"]
            .as_str()
            .map(str::trim)
            .filter(|s| {
                !s.is_empty()
                    && !s.eq_ignore_ascii_case("null")
                    && !s.eq_ignore_ascii_case("global")
            })
            .map(str::to_owned);
        if let Some(prev) = existing_by_key.get(&key) {
            out.push(Habit {
                id: prev.id.clone(),
                summary,
                scope: scope.or_else(|| prev.scope.clone()),
                created_at: prev.created_at,
                updated_at: now,
            });
        } else {
            out.push(Habit {
                id: new_id("h"),
                summary,
                scope,
                created_at: now,
                updated_at: now,
            });
        }
        if out.len() >= MAX_HABITS {
            break;
        }
    }
    Some(out)
}

fn parse_suggestions_reply(
    raw: &str,
    prompt_suggestion: Option<&str>,
) -> Option<Vec<HabitSuggestion>> {
    let parsed = extract_json(raw)?;
    let arr = parsed["suggestions"].as_array()?;
    let pred_key = prompt_suggestion.map(normalize_key).unwrap_or_default();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in arr {
        let Some(raw_label) = entry["label"].as_str() else {
            continue;
        };
        let Some(raw_prompt) = entry["prompt"].as_str() else {
            continue;
        };
        let label = one_line(raw_label)
            .trim_end_matches(['。', '.', '！', '!', '，', ','])
            .to_owned();
        let prompt = one_line(raw_prompt);
        let label_len = label.chars().count();
        let prompt_len = prompt.chars().count();
        if label_len < 2
            || label_len > MAX_LABEL_CHARS
            || prompt_len < 2
            || prompt_len > MAX_PROMPT_CHARS
            || prompt.starts_with(['/', '@'])
            || prompt.contains(char::is_control)
            || label.contains(char::is_control)
            || looks_sensitive(&prompt)
            || looks_sensitive(&label)
        {
            continue;
        }
        let key = normalize_key(&prompt);
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        // Avoid duplicating the provider's own inline input prediction.
        if !pred_key.is_empty()
            && (key == pred_key || key.contains(&pred_key) || pred_key.contains(&key))
        {
            continue;
        }
        out.push(HabitSuggestion {
            id: new_id("hs"),
            label,
            prompt,
        });
        if out.len() >= MAX_SUGGESTIONS {
            break;
        }
    }
    Some(out)
}

fn is_usable_user_turn(text: &str) -> bool {
    let trimmed = text.trim();
    let len = trimmed.chars().count();
    len >= 4 && len <= 600 && !trimmed.starts_with(['/', '@', '<']) && !looks_sensitive(trimmed)
}

/// Counts total usable interactive user messages across persisted timelines and
/// builds a compact digest for background AI habit induction.
fn collect_history_digest(
    home: &Path,
    agents: &[(String, String, Option<String>, i64)],
) -> (String, usize) {
    let mut total_messages = 0usize;
    let mut sections: Vec<String> = Vec::new();
    let mut used_chars = 0usize;
    let mut turns_kept = 0usize;

    for (agent_id, title, project, _) in agents.iter().take(MAX_SESSIONS_SAMPLED) {
        let path = home.join("timelines").join(format!("{agent_id}.jsonl"));
        let Ok(timeline) = Timeline::read_only(&path) else {
            continue;
        };
        let mut session_lines: Vec<String> = Vec::new();
        let mut last_tools: Vec<String> = Vec::new();
        for item in timeline.summaries() {
            match item["type"].as_str() {
                Some("tool_call") => {
                    if let Some(name) = item["name"].as_str().filter(|s| !s.is_empty())
                        && last_tools.len() < 4
                        && !last_tools.iter().any(|t| t == name)
                    {
                        last_tools.push(name.to_owned());
                    }
                }
                Some("user_message") => {
                    let Some(text) = item["text"].as_str() else {
                        continue;
                    };
                    if !is_usable_user_turn(text) {
                        last_tools.clear();
                        continue;
                    }
                    total_messages += 1;
                    if turns_kept < MAX_DIGEST_TURNS {
                        let clean = truncate_chars(&one_line(text), 220);
                        let ctx = if last_tools.is_empty() {
                            String::new()
                        } else {
                            format!(" [after tools: {}]", last_tools.join(", "))
                        };
                        session_lines.push(format!("- User{ctx}: {clean}"));
                        turns_kept += 1;
                    }
                    last_tools.clear();
                }
                _ => {}
            }
        }
        if session_lines.is_empty() {
            continue;
        }
        let proj = project.as_deref().unwrap_or("unknown");
        let header = format!("### Session ({proj}) · {}", truncate_chars(title, 60));
        let block = format!("{header}\n{}", session_lines.join("\n"));
        if used_chars + block.chars().count() > DIGEST_CHAR_BUDGET && !sections.is_empty() {
            continue;
        }
        used_chars += block.chars().count();
        sections.push(block);
    }

    (sections.join("\n\n"), total_messages)
}

fn collect_live_context(timeline: &Timeline) -> String {
    let items = timeline.rows();
    // Take the tail of the timeline covering roughly the last 4 turns.
    let mut parts: Vec<String> = Vec::new();
    let mut tool_summary: Vec<String> = Vec::new();
    let mut start_idx = items.len();
    let mut user_seen = 0usize;
    for (idx, row) in items.iter().enumerate().rev() {
        let item = &row.item;
        start_idx = idx;
        if item["type"] == "user_message" {
            user_seen += 1;
            if user_seen >= 3 {
                break;
            }
        }
    }
    for item in timeline.summaries().skip(start_idx) {
        match item["type"].as_str() {
            Some("user_message") => {
                if !tool_summary.is_empty() {
                    parts.push(format!("[Tools used: {}]", tool_summary.join(", ")));
                    tool_summary.clear();
                }
                if let Some(text) = item["text"].as_str() {
                    let clean = truncate_chars(&one_line(text), 360);
                    if !clean.is_empty() && !looks_sensitive(&clean) {
                        parts.push(format!("User: {clean}"));
                    }
                }
            }
            Some("tool_call") => {
                if let Some(name) = item["name"].as_str().filter(|s| !s.is_empty()) {
                    let detail = item["detail"]["file"]
                        .as_str()
                        .or_else(|| item["detail"]["path"].as_str())
                        .or_else(|| item["detail"]["command"].as_str())
                        .map(|d| truncate_chars(&one_line(d), 60));
                    let entry = match detail {
                        Some(d) if !looks_sensitive(&d) => format!("{name}({d})"),
                        _ => name.to_owned(),
                    };
                    if tool_summary.len() < 8 {
                        tool_summary.push(entry);
                    }
                }
            }
            Some("assistant_message") => {
                if !tool_summary.is_empty() {
                    parts.push(format!("[Tools used: {}]", tool_summary.join(", ")));
                    tool_summary.clear();
                }
                if let Some(text) = item["text"].as_str() {
                    let clean = truncate_chars(&one_line(text), 700);
                    if !clean.is_empty() && !looks_sensitive(&clean) {
                        parts.push(format!("Assistant: {clean}"));
                    }
                }
            }
            Some("error") => {
                if let Some(msg) = item["message"].as_str() {
                    let clean = truncate_chars(&one_line(msg), 180);
                    if !clean.is_empty() && !looks_sensitive(&clean) {
                        parts.push(format!("[Error: {clean}]"));
                    }
                }
            }
            _ => {}
        }
    }
    if !tool_summary.is_empty() {
        parts.push(format!("[Tools used: {}]", tool_summary.join(", ")));
    }
    // Trim from the oldest entries if over budget while always keeping the tail.
    let mut kept: Vec<String> = Vec::new();
    let mut len = 0usize;
    for part in parts.into_iter().rev() {
        let p_len = part.chars().count();
        if len + p_len > LIVE_CONTEXT_BUDGET && !kept.is_empty() {
            break;
        }
        len += p_len;
        kept.push(part);
    }
    kept.reverse();
    kept.join("\n")
}

/// Drops any live habit suggestion that duplicates the newly arrived inline
/// provider `promptSuggestion`.
pub fn dedupe_against_prediction(record: &mut Value) {
    let Some(pred) = record["promptSuggestion"].as_str() else {
        return;
    };
    let pred_key = normalize_key(pred);
    if pred_key.is_empty() {
        return;
    }
    if let Some(arr) = record["habitSuggestions"].as_array_mut() {
        arr.retain(|item| {
            let Some(prompt) = item["prompt"].as_str() else {
                return false;
            };
            let key = normalize_key(prompt);
            !key.is_empty()
                && key != pred_key
                && !key.contains(&pred_key)
                && !pred_key.contains(&key)
        });
        if arr.is_empty() {
            record["habitSuggestions"] = Value::Null;
        }
    }
}

/// Invalidates any in-flight suggestion generation for `agent_id` and clears
/// displayed habit suggestions on `record`.
pub fn clear_for_agent(home: &Path, agent_id: &str, record: &mut Value) -> bool {
    with_runtime(home, |rt| {
        let entry = rt.suggest_gen.entry(agent_id.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
        if let Some(task) = rt.suggest_tasks.remove(agent_id) {
            task.abort();
        }
    });
    let had = record["habitSuggestions"]
        .as_array()
        .is_some_and(|a| !a.is_empty());
    record["habitSuggestions"] = Value::Null;
    had
}

/// Cancels all in-flight habit work on this host (e.g., when disabled).
pub fn cancel_all(home: &Path) {
    with_runtime(home, |rt| {
        rt.analyzing = false;
        rt.analyze_gen = rt.analyze_gen.wrapping_add(1);
        if let Some(task) = rt.analyze_task.take() {
            task.abort();
        }
        for (_, task) in rt.suggest_tasks.drain() {
            task.abort();
        }
        for generation in rt.suggest_gen.values_mut() {
            *generation = generation.wrapping_add(1);
        }
    });
}

fn interactive_agent_snapshots(shared: &Shared) -> Vec<(String, String, Option<String>, i64)> {
    let host = shared.borrow();
    let mut out: Vec<(String, String, Option<String>, i64)> = host
        .state
        .agents
        .iter()
        .filter(|(_, agent)| is_interactive_agent(agent))
        .map(|(id, agent)| {
            let title = agent["title"].as_str().unwrap_or_default().to_owned();
            let project = agent["cwd"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|cwd| crate::memory::project_of(Path::new(cwd)).key);
            let ts = agent["lastUserMessageAt"]
                .as_str()
                .or_else(|| agent["updatedAt"].as_str())
                .or_else(|| agent["createdAt"].as_str())
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map_or(0, |dt| dt.timestamp_millis());
            (id.clone(), title, project, ts)
        })
        .collect();
    out.sort_by(|a, b| b.3.cmp(&a.3));
    out
}

/// Starts a single-flight background AI habit induction job.
pub fn spawn_analyze(shared: &Shared, force: bool) {
    let home = shared.borrow().home.clone();
    let Ok(config) = crate::config::read(&home) else {
        return;
    };
    let settings = Settings::from_config(&config);
    if !settings.enabled {
        return;
    }

    let existing = load(&home);
    if !force
        && let Some(last) = existing.last_analyzed_at
        && now_ms().saturating_sub(last) < AUTO_ANALYZE_COOLDOWN_MS
    {
        return;
    }

    let already_running = with_runtime(&home, |rt| rt.analyzing);
    if already_running {
        return;
    }

    let agents = interactive_agent_snapshots(shared);
    let target = match complete::resolve(
        &config,
        settings.provider.as_deref(),
        settings.model.as_deref(),
    ) {
        Ok(t) => t,
        Err(err) => {
            let mut store = existing;
            store.last_error = Some(err);
            let _ = save(&home, &store);
            shared.borrow().publish("habits_update", payload(&home));
            return;
        }
    };

    let generation = with_runtime(&home, |rt| {
        rt.analyzing = true;
        rt.analyze_gen = rt.analyze_gen.wrapping_add(1);
        rt.analyze_gen
    });
    shared.borrow().publish("habits_update", payload(&home));

    let shared_clone = shared.clone();
    let home_clone = home.clone();
    let task = tokio::task::spawn_local(async move {
        let home_for_io = home_clone.clone();
        let (digest, total_messages) =
            tokio::task::spawn_blocking(move || collect_history_digest(&home_for_io, &agents))
                .await
                .unwrap_or_default();

        let still_active = with_runtime(&home_clone, |rt| rt.analyze_gen == generation);
        if !still_active {
            return;
        }

        if !force
            && existing.last_analyzed_at.is_some()
            && total_messages.saturating_sub(existing.analyzed_messages)
                < AUTO_ANALYZE_MIN_NEW_MESSAGES
        {
            with_runtime(&home_clone, |rt| {
                if rt.analyze_gen == generation {
                    rt.analyzing = false;
                    rt.analyze_task = None;
                }
            });
            shared_clone
                .borrow()
                .publish("habits_update", payload(&home_clone));
            return;
        }

        if digest.is_empty() {
            with_runtime(&home_clone, |rt| {
                if rt.analyze_gen == generation {
                    rt.analyzing = false;
                    rt.analyze_task = None;
                }
            });
            let mut store = load(&home_clone);
            store.last_analyzed_at = Some(now_ms());
            store.analyzed_messages = total_messages;
            store.last_error = None;
            let _ = save(&home_clone, &store);
            shared_clone
                .borrow()
                .publish("habits_update", payload(&home_clone));
            return;
        }

        let mut prompt = String::new();
        if !existing.habits.is_empty() {
            prompt.push_str("EXISTING_HABITS:\n");
            for h in &existing.habits {
                let scope = h.scope.as_deref().unwrap_or("global");
                prompt.push_str(&format!("- [{scope}] {}\n", h.summary));
            }
            prompt.push('\n');
        }
        if !existing.rejected.is_empty() {
            prompt.push_str("REJECTED_HABITS (user deleted these, never suggest them again):\n");
            for r in &existing.rejected {
                prompt.push_str(&format!("- {r}\n"));
            }
            prompt.push('\n');
        }
        prompt.push_str("RECENT_CONVERSATIONS:\n");
        prompt.push_str(&digest);

        let result = complete::text(&target, ANALYZE_SYSTEM_PROMPT, &prompt, ANALYZE_TIMEOUT).await;

        let still_current = with_runtime(&home_clone, |rt| {
            if rt.analyze_gen == generation {
                rt.analyzing = false;
                rt.analyze_task = None;
                true
            } else {
                false
            }
        });
        if !still_current {
            return;
        }

        // Re-read the store so user deletions that happened mid-flight are honored.
        let mut store = load(&home_clone);
        match result {
            Ok(reply) => match parse_habits_reply(&reply, &store.habits, &store.rejected) {
                Some(habits) => {
                    store.habits = habits;
                    store.last_analyzed_at = Some(now_ms());
                    store.analyzed_messages = total_messages;
                    store.last_error = None;
                }
                None => {
                    store.last_error = Some("Model returned an unreadable habit summary".into());
                }
            },
            Err(err) => {
                store.last_error = Some(err);
            }
        }
        let _ = save(&home_clone, &store);
        shared_clone
            .borrow()
            .publish("habits_update", payload(&home_clone));
    });

    with_runtime(&home, |rt| {
        if rt.analyze_gen == generation {
            rt.analyze_task = Some(task);
        } else {
            task.abort();
        }
    });
}

/// Schedules live contextual next-step suggestion generation after an
/// interactive turn finishes and awaits user input.
pub fn on_turn_idle(shared: &Shared, agent_id: &str) {
    let (home, cwd, prompt_suggestion, interactive, idle_and_unblocked) = {
        let host = shared.borrow();
        let home = host.home.clone();
        let Some(agent) = host.state.agents.get(agent_id) else {
            return;
        };
        let interactive = is_interactive_agent(agent);
        let waiting_workers =
            crate::orchestration::has_active_notifying_subtree(&host.state, agent_id)
                || host
                    .state
                    .inbox
                    .get(agent_id)
                    .is_some_and(|items| !items.is_empty());
        let idle_and_unblocked = agent["status"] == "idle"
            && agent["archivedAt"].is_null()
            && !waiting_workers
            && !agent["pendingPermissions"]
                .as_array()
                .is_some_and(|p| !p.is_empty());
        let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
        let prompt_suggestion = agent["promptSuggestion"].as_str().map(str::to_owned);
        (
            home,
            cwd,
            prompt_suggestion,
            interactive,
            idle_and_unblocked,
        )
    };

    if !interactive || !idle_and_unblocked {
        return;
    }

    let Ok(config) = crate::config::read(&home) else {
        return;
    };
    let settings = Settings::from_config(&config);
    if !settings.enabled {
        return;
    }

    // Opportunistically refresh habits in background when enough new turns accrued.
    spawn_analyze(shared, false);

    let store = load(&home);
    if store.habits.is_empty() {
        return;
    }

    let project_key = (!cwd.is_empty()).then(|| crate::memory::project_of(Path::new(&cwd)).key);
    let relevant: Vec<Habit> = store
        .habits
        .into_iter()
        .filter(|h| match (&h.scope, &project_key) {
            (None, _) => true,
            (Some(scope), Some(proj)) => scope == proj,
            (Some(_), None) => false,
        })
        .collect();
    if relevant.is_empty() {
        return;
    }

    let Ok(target) = complete::resolve(
        &config,
        settings.provider.as_deref(),
        settings.model.as_deref(),
    ) else {
        return;
    };

    let context_text = shared
        .borrow_mut()
        .timeline(agent_id)
        .ok()
        .map(|t| collect_live_context(t))
        .unwrap_or_default();
    if context_text.is_empty() {
        return;
    }

    let generation = with_runtime(&home, |rt| {
        if let Some(prev) = rt.suggest_tasks.remove(agent_id) {
            prev.abort();
        }
        let entry = rt.suggest_gen.entry(agent_id.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    });

    let shared_clone = shared.clone();
    let home_clone = home.clone();
    let agent_owned = agent_id.to_owned();
    let task = tokio::task::spawn_local(async move {
        let git_line = if cwd.is_empty() {
            String::new()
        } else {
            match crate::git::summary(&cwd).await {
                Some((branch, added, removed)) => {
                    let branch_label = if branch.is_empty() {
                        "(detached HEAD)"
                    } else {
                        branch.as_str()
                    };
                    if added == 0 && removed == 0 {
                        format!("Git: branch={branch_label}, working tree clean\n")
                    } else {
                        format!(
                            "Git: branch={branch_label}, uncommitted changes (+{added} -{removed} lines)\n"
                        )
                    }
                }
                None => String::new(),
            }
        };

        let mut prompt = String::new();
        prompt.push_str("USER_HABITS:\n");
        for h in &relevant {
            prompt.push_str(&format!("- {}\n", h.summary));
        }
        prompt.push('\n');
        if !git_line.is_empty() {
            prompt.push_str(&git_line);
        }
        if let Some(proj) = &project_key {
            prompt.push_str(&format!("Project: {proj}\n"));
        }
        prompt.push_str("\nRECENT_CONVERSATION:\n");
        prompt.push_str(&context_text);

        let result = complete::text(&target, SUGGEST_SYSTEM_PROMPT, &prompt, SUGGEST_TIMEOUT).await;

        let still_valid = with_runtime(&home_clone, |rt| {
            let ok = rt.suggest_gen.get(&agent_owned).copied() == Some(generation);
            if ok {
                rt.suggest_tasks.remove(&agent_owned);
            }
            ok
        });
        if !still_valid {
            return;
        }

        let Ok(reply) = result else {
            return;
        };

        let enabled = crate::config::read(&home_clone)
            .ok()
            .is_some_and(|cfg| Settings::from_config(&cfg).enabled);
        if !enabled {
            return;
        }

        let mut host = shared_clone.borrow_mut();
        let waiting_workers =
            crate::orchestration::has_active_notifying_subtree(&host.state, &agent_owned)
                || host
                    .state
                    .inbox
                    .get(&agent_owned)
                    .is_some_and(|items| !items.is_empty());
        if waiting_workers {
            return;
        }
        let Some(record) = host.state.agents.get_mut(&agent_owned) else {
            return;
        };
        if record["status"] != "idle"
            || !record["archivedAt"].is_null()
            || record["pendingPermissions"]
                .as_array()
                .is_some_and(|p| !p.is_empty())
        {
            return;
        }
        let latest_pred = record["promptSuggestion"]
            .as_str()
            .or(prompt_suggestion.as_deref());
        let Some(suggestions) = parse_suggestions_reply(&reply, latest_pred) else {
            return;
        };
        if suggestions.is_empty() {
            return;
        }
        record["habitSuggestions"] = json!(suggestions);
        host.update_agent(&agent_owned);
    });

    with_runtime(&home, |rt| {
        if rt.suggest_gen.get(agent_id).copied() == Some(generation) {
            rt.suggest_tasks.insert(agent_id.to_owned(), task);
        } else {
            task.abort();
        }
    });
}

/// Builds the JSON payload sent for `habits/list` and `habits_update`.
pub fn payload(home: &Path) -> Value {
    let store = load(home);
    let analyzing = with_runtime(home, |rt| rt.analyzing);
    json!({
        "habits": store.habits,
        "analyzing": analyzing,
        "lastAnalyzedAt": store.last_analyzed_at,
        "lastError": store.last_error,
    })
}

fn reply(request: &Value, mut body: Value) -> Value {
    let kind = format!(
        "{}_response",
        request["type"]
            .as_str()
            .unwrap_or_default()
            .replace('/', "_")
    );
    if let Some(id) = request.get("requestId") {
        body["requestId"] = id.clone();
    }
    envelope(&kind, body)
}

/// Handles `habits/*` RPC requests from desktop and mobile clients.
pub fn handle(shared: &Shared, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    let home = shared.borrow().home.clone();
    match kind {
        "habits/list" => Ok(reply(request, payload(&home))),
        "habits/analyze" => {
            let config = crate::config::read(&home).map_err(|e| e.to_string())?;
            if !Settings::from_config(&config).enabled {
                return Err("Habit suggestions are turned off".into());
            }
            spawn_analyze(shared, true);
            Ok(reply(request, payload(&home)))
        }
        "habits/delete" => {
            let id = request["id"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Missing habit id")?;
            let mut store = load(&home);
            let before = store.habits.len();
            let mut removed_summary = None;
            store.habits.retain(|h| {
                if h.id == id {
                    removed_summary = Some(h.summary.clone());
                    false
                } else {
                    true
                }
            });
            if store.habits.len() == before {
                return Err("Habit not found".into());
            }
            if let Some(summary) = removed_summary {
                let key = normalize_key(&summary);
                if !store.rejected.iter().any(|r| normalize_key(r) == key) {
                    store.rejected.push(summary);
                    if store.rejected.len() > MAX_REJECTED {
                        let excess = store.rejected.len() - MAX_REJECTED;
                        store.rejected.drain(..excess);
                    }
                }
            }
            save(&home, &store).map_err(|e| e.to_string())?;
            // Clear live suggestions on idle agents so deleted habits don't linger.
            let cleared: Vec<String> = {
                let mut host = shared.borrow_mut();
                let mut ids = Vec::new();
                for (agent_id, record) in &mut host.state.agents {
                    if clear_for_agent(&home, agent_id, record) {
                        ids.push(agent_id.clone());
                    }
                }
                ids
            };
            if !cleared.is_empty() {
                shared.borrow_mut().update_agents(&cleared);
            }
            let body = payload(&home);
            shared.borrow().publish("habits_update", body.clone());
            Ok(reply(request, body))
        }
        "habits/dismiss" => {
            let agent_id = request["agentId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Missing agentId")?;
            let suggestion_id = request["suggestionId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Missing suggestionId")?;
            let changed = {
                let mut host = shared.borrow_mut();
                let Some(record) = host.state.agents.get_mut(agent_id) else {
                    return Err("Unknown agent".into());
                };
                let (changed, now_empty) =
                    if let Some(arr) = record["habitSuggestions"].as_array_mut() {
                        let before = arr.len();
                        arr.retain(|item| item["id"].as_str() != Some(suggestion_id));
                        (arr.len() != before, arr.is_empty())
                    } else {
                        (false, false)
                    };
                if now_empty {
                    record["habitSuggestions"] = Value::Null;
                }
                changed
            };
            if changed {
                shared.borrow_mut().update_agent(agent_id);
            }
            Ok(reply(request, json!({"ok": true})))
        }
        _ => Err(format!("Unknown habits request: {kind}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_json_handles_plain_fenced_and_wrapped_replies() {
        assert_eq!(
            extract_json(r#"{"habits":[]}"#).unwrap()["habits"],
            json!([])
        );
        let fenced = "Here is the result:\n```json\n{\"suggestions\":[{\"label\":\"Review PR\",\"prompt\":\"Review and open PR\"}]}\n```";
        assert_eq!(
            extract_json(fenced).unwrap()["suggestions"][0]["label"],
            "Review PR"
        );
        let wrapped =
            "Sure! {\"habits\":[{\"summary\":\"Run tests before PR\",\"scope\":null}]} Done.";
        assert_eq!(
            extract_json(wrapped).unwrap()["habits"][0]["summary"],
            "Run tests before PR"
        );
    }

    #[test]
    fn parse_habits_respects_rejected_and_preserves_ids() {
        let existing = vec![Habit {
            id: "h_keep".into(),
            summary: "改完代码后 review 并提 PR，CI 过了合并".into(),
            scope: None,
            created_at: 100,
            updated_at: 100,
        }];
        let rejected = vec!["直接推送到 main 分支".into()];
        let reply = json!({
            "habits": [
                {"summary": "改完代码后 review 并提 PR，CI 过了合并", "scope": null},
                {"summary": "直接推送到 main 分支", "scope": null},
                {"summary": "先切独立分支再改代码", "scope": "github.com/caoxing9/aries"},
                {"summary": "包含 sk-ant-secret123 的危险内容", "scope": null}
            ]
        })
        .to_string();
        let parsed = parse_habits_reply(&reply, &existing, &rejected).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "h_keep");
        assert_eq!(parsed[0].created_at, 100);
        assert_eq!(parsed[1].summary, "先切独立分支再改代码");
        assert_eq!(
            parsed[1].scope.as_deref(),
            Some("github.com/caoxing9/aries")
        );
    }

    #[test]
    fn parse_suggestions_filters_directives_and_dedupes_prompt_prediction() {
        let reply = json!({
            "suggestions": [
                {"label": "Review 并提 PR 合并。", "prompt": "review 一下 worktree_gc 的改动，没问题就提 PR，CI 过了合并"},
                {"label": "重复预测", "prompt": "帮我看一下 git diff"},
                {"label": "非法命令", "prompt": "/clear"},
                {"label": "非法路由", "prompt": "@codex check this"},
                {"label": "补边界单测", "prompt": "补两条空分支清理的边界单测再提交"},
                {"label": "第三条应被截断", "prompt": "这条超出上限不应保留"}
            ]
        })
        .to_string();
        let parsed = parse_suggestions_reply(&reply, Some("帮我看一下 git diff")).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].label, "Review 并提 PR 合并");
        assert_eq!(parsed[1].label, "补边界单测");
    }

    #[test]
    fn store_round_trips_with_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store {
            version: SCHEMA_VERSION,
            habits: vec![Habit {
                id: "h_1".into(),
                summary: "修完 bug 后补回归单测".into(),
                scope: None,
                created_at: 1,
                updated_at: 2,
            }],
            rejected: vec!["不要自动推送".into()],
            last_analyzed_at: Some(99),
            analyzed_messages: 12,
            last_error: None,
        };
        save(dir.path(), &store).unwrap();
        let loaded = load(dir.path());
        assert_eq!(loaded.habits, store.habits);
        assert_eq!(loaded.rejected, store.rejected);
        assert_eq!(loaded.analyzed_messages, 12);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store_path(dir.path()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn redacts_common_credentials_across_live_context_fields() {
        assert!(looks_sensitive("use sk-1234567890abcdef1234"));
        assert!(looks_sensitive("AWS key AKIAIOSFODNN7EXAMPLE"));
        assert!(looks_sensitive("AIzaSyDummyKeyValue123456789012345"));
        assert!(!looks_sensitive("review worktree_gc and open PR"));

        let items = vec![
            json!({"type":"user_message","text":"check deploy"}),
            json!({"type":"assistant_message","text":"Found key sk-1234567890abcdef1234 in env"}),
            json!({"type":"error","message":"Auth failed with AKIAIOSFODNN7EXAMPLE"}),
            json!({"type":"assistant_message","text":"All 12 tests passed."}),
        ];
        let dir = tempfile::tempdir().unwrap();
        let mut timeline = Timeline::load(dir.path().join("test.jsonl")).unwrap();
        for item in items {
            timeline.push(&item);
        }
        let ctx = collect_live_context(&timeline);
        assert!(ctx.contains("check deploy"));
        assert!(ctx.contains("All 12 tests passed."));
        assert!(!ctx.contains("sk-1234567890abcdef1234"));
        assert!(!ctx.contains("AKIAIOSFODNN7EXAMPLE"));
    }
}
