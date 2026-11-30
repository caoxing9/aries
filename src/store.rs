//! The app's state, one signal per concern so a streaming delta re-renders
//! the conversation and nothing else. Screens read through these functions
//! and change state only here: by applying daemon events or sending commands.
//!
//! Navigation: the sidebar lists projects and their
//! workspaces; a workspace shows its agents as tabs, plus a draft tab that
//! starts a new agent there. "New workspace" is its own screen.

use crate::i18n::{t, tf};
use std::{cell::RefCell, collections::HashMap};

use nsh_core::prelude::*;
use tokio::sync::mpsc::UnboundedSender;

use crate::daemon::{
    Agent, Command, Event, Item, Project, Provider, Workspace,
    connection::{CreateAgent, ImageInput, SlashCommand},
    model::{apply_live, carry_images},
};

#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) enum Conn {
    #[default]
    Starting,
    Connecting(String),
    Connected { hostname: String, version: String, url: String },
    Down(String),
}

#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) enum Screen {
    #[default]
    Home,
    NewWorkspace,
    Settings,
    History,
    Schedules,
    /// The integrations the host is connected to.
    Plugins,
    /// The plugins on the host: what was made of integrations, to hand on.
    Extensions,
    Usage,
    Workspace(String),
    /// The open pull requests that involve the user (`crate::github`).
    Inbox,
    /// One pull request; `agent`: the conversation it was opened from,
    /// which "Fix with agent" writes to.
    #[allow(dead_code)]
    PullRequest { repo: String, number: u64, agent: Option<String> },
}

#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) enum Tab {
    #[default]
    Draft,
    Agent(String),
    /// The workspace's uncommitted changes: one file, or all (`None`).
    Diff(Option<String>),
    File(String),
    /// A sub-agent of an agent, read-only: (parent, sub-agent).
    Subagent(String, String),
}

/// The workspace's file tree: listed directories and the expanded ones.
#[derive(Clone, Default)]
struct FileTree {
    cwd: String,
    dirs: HashMap<String, Vec<crate::daemon::connection::DirEntry>>,
    expanded: std::collections::HashSet<String>,
    /// Folders asked for and not listed yet.
    listing: std::collections::HashSet<String>,
}

/// A file open in a tab: what is on disk and what the editor holds.
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct OpenFile {
    pub(crate) loaded: bool,
    pub(crate) kind: String,
    pub(crate) disk: String,
    pub(crate) text: String,
    pub(crate) modified_at: String,
    pub(crate) revision: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) saving: bool,
}

impl OpenFile {
    pub(crate) fn dirty(&self) -> bool {
        self.loaded && self.text != self.disk
    }
}

#[derive(Clone, Default)]
struct Files(HashMap<String, OpenFile>);

/// One line of the file tree.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TreeRow {
    pub(crate) entry: crate::daemon::connection::DirEntry,
    pub(crate) depth: usize,
    pub(crate) expanded: bool,
}

const ROOT: &str = ".";

fn tree_cwd() -> Option<String> {
    current_workspace().map(|w| w.directory)
}

/// The tree, flattened in display order; asks for the root when unlisted.
pub(crate) fn tree_rows() -> Vec<TreeRow> {
    let Some(cwd) = tree_cwd() else { return vec![] };
    let same = global::<FileTree>().with(|t| t.cwd == cwd);
    if !same {
        untracked(|| global::<FileTree>().update(|t| *t = FileTree { cwd: cwd.clone(), ..Default::default() }));
        send(Command::ListDir { cwd: cwd.clone(), path: ROOT.into() });
    }
    global::<FileTree>().with(|t| {
        let mut rows = vec![];
        fn walk(t: &FileTree, dir: &str, depth: usize, rows: &mut Vec<TreeRow>) {
            let Some(entries) = t.dirs.get(dir) else { return };
            let mut sorted = entries.clone();
            sorted.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
            for e in sorted {
                let expanded = e.is_dir && t.expanded.contains(&e.path);
                let path = e.path.clone();
                rows.push(TreeRow { entry: e, depth, expanded });
                if expanded {
                    walk(t, &path, depth + 1, rows);
                }
            }
        }
        walk(t, ROOT, 0, &mut rows);
        rows
    })
}

#[derive(Clone, Default)]
struct UsageState(Option<Vec<crate::daemon::connection::ProviderUsage>>);

pub(crate) fn usage() -> Option<Vec<crate::daemon::connection::ProviderUsage>> {
    global::<UsageState>().with(|u| u.0.clone())
}

/// The open project settings: root, the JSON text being edited, revision,
/// and an error.
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct ProjectConfig {
    pub(crate) root: String,
    pub(crate) text: Option<String>,
    pub(crate) revision: serde_json::Value,
    pub(crate) error: Option<String>,
}

pub(crate) fn project_config() -> ProjectConfig {
    global::<ProjectConfig>().with(Clone::clone)
}

pub(crate) fn open_project_settings(root: &str, name: &str) {
    global::<ProjectConfig>().update(|c| *c = ProjectConfig { root: root.to_owned(), ..Default::default() });
    send(Command::ReadProjectConfig(root.to_owned()));
    open_modal(Modal::ProjectSettings { root: root.to_owned(), name: name.to_owned() });
}

pub(crate) fn edit_project_config(text: &str) {
    global::<ProjectConfig>().update(|c| {
        c.text = Some(text.to_owned());
        c.error = None;
    });
}

pub(crate) fn save_project_config() {
    let c = project_config();
    let Some(text) = c.text else { return };
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(config) => send(Command::WriteProjectConfig { root: c.root, config, revision: c.revision }),
        Err(e) => global::<ProjectConfig>().update(|c| c.error = Some(format!("Not valid JSON: {e}"))),
    }
}

// ------------------------------------------------------------------ GitHub

/// GitHub's answers (`crate::github`) by their op's key, and the keys being
/// asked for now.
#[derive(Clone, Default)]
struct GitHubState {
    data: HashMap<String, Result<serde_json::Value, String>>,
    loading: std::collections::HashSet<String>,
}

/// The last answer kept for `key` (it stays while it is asked again).
pub(crate) fn github(key: &str) -> Option<Result<serde_json::Value, String>> {
    global::<GitHubState>().with(|g| g.data.get(key).cloned())
}

/// The keys being asked for now that start with `prefix`.
pub(crate) fn github_loading_with(prefix: &str) -> Vec<String> {
    global::<GitHubState>().with(|g| g.loading.iter().filter(|k| k.starts_with(prefix)).cloned().collect())
}

pub(crate) fn github_loading(key: &str) -> bool {
    global::<GitHubState>().with(|g| g.loading.contains(key))
}

/// Asks GitHub for `op`: with this Mac's `gh` when its service is this
/// Mac's, else through the computer's Sophon.
pub(crate) fn github_fetch(op: crate::github::Op) {
    let key = op.key();
    global::<GitHubState>().update(|g| {
        g.loading.insert(key.clone());
    });
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    if is_desktop() && on_this_mac() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let _ = tx.send(crate::github::run(&op));
        });
        spawn_detached(async move {
            let result = rx.await.unwrap_or_else(|_| Err("GitHub failed".into()));
            github_answered(key, result);
        });
        return;
    }
    send(Command::GitHub(op));
}

/// `/mcp`: the MCP servers of the open workspace (or the new
/// conversation's folder), asked for now.
pub(crate) fn open_mcp() {
    let cwd = current_workspace().map(|w| w.directory).filter(|d| !d.is_empty()).or_else(|| Some(form().path).filter(|p| !p.is_empty()));
    let Some(cwd) = cwd else {
        notify(t("Open a workspace to see its MCP servers").into());
        return;
    };
    github_fetch(crate::github::Op::McpStatus { cwd: cwd.clone() });
    open_modal(Modal::Mcp { cwd });
}

/// Signs in to MCP server `server` (its page opens in the computer's
/// browser); the servers are asked for again once it is done.
pub(crate) fn mcp_sign_in(cwd: &str, server: &str) {
    github_fetch(crate::github::Op::McpSignIn { cwd: cwd.to_owned(), server: server.to_owned() });
}

fn github_answered(key: String, result: Result<serde_json::Value, String>) {
    // A sign-in done: said, and the servers asked for again.
    if let Some(server) = key.strip_prefix("mcp:signin:") {
        match &result {
            Ok(_) => notify(tf("Signed in to {}. A new conversation has it.", &[server])),
            Err(e) => notify(e.clone()),
        }
        if let Some(Modal::Mcp { cwd }) = modal() {
            github_fetch(crate::github::Op::McpStatus { cwd });
        }
    }
    if key.starts_with("inbox:") && result.is_ok() {
        let (key, value) = (key.clone(), result.clone());
        std::thread::spawn(move || save_inbox(&key, value));
    }
    global::<GitHubState>().update(|g| {
        g.loading.remove(&key);
        // An action that failed keeps the pull request shown: its error is
        // said, the pull request as it was stays.
        match (&result, g.data.get(&key)) {
            (Err(e), Some(Ok(_))) => notify(e.clone()),
            _ => {
                g.data.insert(key, result);
            }
        }
    });
}

/// The project folders here, for the inbox to match to repositories.
fn project_roots() -> Vec<String> {
    projects().into_iter().map(|p| p.root_path).filter(|r| !r.is_empty()).collect()
}

/// The inbox's filter: a state of `github::STATES`, and drafts alone
/// (of the open ones).
#[derive(Clone, PartialEq)]
pub(crate) struct InboxFilter {
    pub(crate) state: &'static str,
    pub(crate) drafts: bool,
}

impl Default for InboxFilter {
    fn default() -> Self {
        Self { state: "open", drafts: false }
    }
}

pub(crate) fn inbox_filter() -> InboxFilter {
    global::<InboxFilter>().with(Clone::clone)
}

/// Shows the inbox's pull requests in `state` (asked for the first time),
/// drafts alone with `drafts`.
pub(crate) fn set_inbox_filter(state: &'static str, drafts: bool) {
    global::<InboxFilter>().set(InboxFilter { state, drafts });
    if github(&format!("inbox:{state}")).is_none() {
        refresh_inbox();
    }
}

/// How many of each state's pull requests are asked for ("Load more").
#[derive(Clone, Default)]
struct InboxLimits(HashMap<&'static str, u32>);

/// How many of `state`'s pull requests are asked for.
pub(crate) fn inbox_limit(state: &'static str) -> u32 {
    global::<InboxLimits>().with(|l| l.0.get(state).copied().unwrap_or(crate::github::INBOX_PAGE))
}

/// Where the inbox's last answers are kept, by state: shown at once the
/// next time (the app's start too), while they are asked for again.
fn inbox_cache_path() -> std::path::PathBuf {
    crate::daemon::data_dir().join("github-inbox.json")
}

fn save_inbox(key: &str, value: Result<serde_json::Value, String>) {
    let Ok(value) = value else { return };
    let path = inbox_cache_path();
    let mut all = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    all.insert(key.to_owned(), value);
    let _ = std::fs::create_dir_all(crate::daemon::data_dir());
    let _ = std::fs::write(path, serde_json::Value::Object(all).to_string());
}

/// The inbox was opened: what was kept shows at once, the filter's state is
/// asked for again, then (once a run) the other states, so a switch to one
/// shows it at once.
pub(crate) fn inbox_opened() {
    #[derive(Clone, Copy, Default)]
    struct Prefetched(bool);
    let empty = global::<GitHubState>().with_untracked(|g| !g.data.keys().any(|k| k.starts_with("inbox:")));
    if empty
        && let Some(kept) = std::fs::read_to_string(inbox_cache_path())
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .and_then(|v| v.as_object().cloned())
    {
        global::<GitHubState>().update(|g| {
            for (k, v) in kept {
                if k.starts_with("inbox:") {
                    g.data.entry(k).or_insert(Ok(v));
                }
            }
        });
    }
    refresh_inbox();
    if !global::<Prefetched>().with_untracked(|p| p.0) {
        global::<Prefetched>().set(Prefetched(true));
        let current = global::<InboxFilter>().with_untracked(|f| f.state);
        for state in ["open", "merged", "closed"].into_iter().filter(|s| *s != current) {
            let limit = untracked(|| inbox_limit(state));
            github_fetch(crate::github::Op::Inbox { roots: project_roots(), state: state.to_owned(), limit });
        }
    }
}

/// Asks for the inbox (in its filter's state) again.
pub(crate) fn refresh_inbox() {
    let state = global::<InboxFilter>().with_untracked(|f| f.state);
    let limit = untracked(|| inbox_limit(state));
    github_fetch(crate::github::Op::Inbox { roots: project_roots(), state: state.to_owned(), limit });
}

/// The next page of the filter's state.
pub(crate) fn inbox_load_more() {
    use crate::github::{INBOX_MAX, INBOX_PAGE};
    let state = global::<InboxFilter>().with_untracked(|f| f.state);
    global::<InboxLimits>().update(|l| {
        let n = l.0.entry(state).or_insert(INBOX_PAGE);
        *n = (*n + INBOX_PAGE).min(INBOX_MAX);
    });
    refresh_inbox();
}

/// Asks for pull request `repo#number` and its checks again (its diff when
/// its Code is opened).
pub(crate) fn refresh_pull_request(repo: &str, number: u64) {
    use crate::github::Op;
    github_fetch(Op::View { repo: repo.to_owned(), number });
    github_fetch(Op::Checks { repo: repo.to_owned(), number });
}

/// The desktop inbox's filters, as monocode's: the states shown (none
/// picked: all of them), the repositories hidden, how recent, only the
/// ones asking for the user's review, and the words searched for.
#[derive(Clone, PartialEq, Default)]
pub(crate) struct DeskInbox {
    /// Open, draft, merged, closed.
    pub(crate) status: [bool; 4],
    pub(crate) hidden: Vec<String>,
    /// `all`, `day`, `week`, `month`.
    pub(crate) time: &'static str,
    pub(crate) review_only: bool,
    pub(crate) query: String,
}

impl DeskInbox {
    pub(crate) fn narrowed(&self) -> bool {
        self.status.iter().any(|s| *s) || !self.hidden.is_empty() || !matches!(self.time, "" | "all") || self.review_only
    }

    /// The inbox's states to ask for.
    pub(crate) fn states(&self) -> Vec<&'static str> {
        let [open, draft, merged, closed] = self.status;
        if !(open || draft || merged || closed) {
            return crate::github::STATES.to_vec();
        }
        let mut out = vec![];
        if open || draft {
            out.push("open");
        }
        if merged {
            out.push("merged");
        }
        if closed {
            out.push("closed");
        }
        out
    }

    /// Whether `item` shows, updated `age` seconds ago (when known).
    pub(crate) fn shows(&self, item: &crate::github::InboxItem, age: Option<i64>) -> bool {
        let [open, draft, merged, closed] = self.status;
        if open || draft || merged || closed {
            let ok = match item.state.as_str() {
                "merged" => merged,
                "closed" => closed,
                _ if item.draft => draft,
                _ => open,
            };
            if !ok {
                return false;
            }
        }
        if self.hidden.iter().any(|r| r.eq_ignore_ascii_case(&item.repo)) || (self.review_only && !item.review_requested) {
            return false;
        }
        let span = match self.time {
            "day" => 86_400,
            "week" => 7 * 86_400,
            "month" => 30 * 86_400,
            _ => 0,
        };
        if span > 0 && age.is_some_and(|a| a > span) {
            return false;
        }
        let q = self.query.trim().to_lowercase();
        q.is_empty() || item.title.to_lowercase().contains(&q) || item.repo.to_lowercase().contains(&q) || format!("#{}", item.number).contains(&q) || item.author.to_lowercase().contains(&q)
    }
}

pub(crate) fn desk_inbox() -> DeskInbox {
    global::<DeskInbox>().with(Clone::clone)
}

/// Changes the desktop inbox's filters; the states not yet known are asked
/// for.
pub(crate) fn set_desk_inbox(f: impl FnOnce(&mut DeskInbox)) {
    global::<DeskInbox>().update(f);
    let states = global::<DeskInbox>().with_untracked(DeskInbox::states);
    for state in states {
        if github(&format!("inbox:{state}")).is_none() && !github_loading(&format!("inbox:{state}")) {
            let limit = untracked(|| inbox_limit(state));
            github_fetch(crate::github::Op::Inbox { roots: project_roots(), state: state.to_owned(), limit });
        }
    }
}

/// The desktop inbox's pull requests: the states its filters ask for,
/// together, the latest first (each once).
pub(crate) fn desk_inbox_items() -> Vec<crate::github::InboxItem> {
    let f = desk_inbox();
    let mut items: Vec<crate::github::InboxItem> = vec![];
    for state in f.states() {
        if let Some(Ok(v)) = github(&format!("inbox:{state}")) {
            for mut item in crate::github::Inbox::from_json(&v).items {
                if item.state.is_empty() {
                    item.state = state.to_owned();
                }
                if !items.iter().any(|i| i.repo == item.repo && i.number == item.number) {
                    items.push(item);
                }
            }
        }
    }
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    items
}

/// Asks for the desktop inbox's states again.
pub(crate) fn refresh_desk_inbox() {
    for state in desk_inbox().states() {
        let limit = untracked(|| inbox_limit(state));
        github_fetch(crate::github::Op::Inbox { roots: project_roots(), state: state.to_owned(), limit });
    }
}

/// The pull requests the user has seen, as they were then (`updatedAt`):
/// one updated since is new again (monocode's unread dot).
#[derive(Clone, Default)]
struct InboxSeen(Option<HashMap<String, String>>);

fn seen_path() -> std::path::PathBuf {
    crate::daemon::data_dir().join("github-seen.json")
}

fn with_seen<R>(f: impl FnOnce(&HashMap<String, String>) -> R) -> R {
    if global::<InboxSeen>().with_untracked(|s| s.0.is_none()) {
        let kept: HashMap<String, String> = std::fs::read_to_string(seen_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        global::<InboxSeen>().set(InboxSeen(Some(kept)));
    }
    global::<InboxSeen>().with(|s| f(s.0.as_ref().expect("loaded")))
}

/// Whether `item` changed since the user last saw it.
pub(crate) fn inbox_unseen(item: &crate::github::InboxItem) -> bool {
    let key = format!("{}#{}", item.repo, item.number);
    with_seen(|m| m.get(&key).is_none_or(|at| *at < item.updated_at))
}

/// The user saw `items`, as they are now.
pub(crate) fn mark_inbox_seen(items: &[crate::github::InboxItem]) {
    with_seen(|_| ());
    global::<InboxSeen>().update(|s| {
        let m = s.0.get_or_insert_with(HashMap::new);
        for item in items {
            m.insert(format!("{}#{}", item.repo, item.number), item.updated_at.clone());
        }
        let text = serde_json::to_string(m).unwrap_or_default();
        std::thread::spawn(move || {
            let _ = std::fs::create_dir_all(crate::daemon::data_dir());
            let _ = std::fs::write(seen_path(), text);
        });
    });
}

/// Comments `body` on pull request `repo#number`; its page shows it after.
pub(crate) fn comment_on_pull_request(repo: &str, number: u64, body: &str) {
    github_fetch(crate::github::Op::Comment { repo: repo.to_owned(), number, body: body.to_owned() });
}

/// The pull request picked in the desktop's inbox, shown beside its list.
#[derive(Clone, Default, PartialEq)]
struct InboxSelected(Option<(String, u64)>);

pub(crate) fn inbox_selected() -> Option<(String, u64)> {
    global::<InboxSelected>().with(|s| s.0.clone())
}

/// Shows pull request `repo#number` beside the inbox's list (asked for
/// the first time).
pub(crate) fn select_inbox(repo: &str, number: u64) {
    let pr = (repo.to_owned(), number);
    if global::<InboxSelected>().with_untracked(|s| s.0.as_ref() == Some(&pr)) {
        return;
    }
    global::<InboxSelected>().set(InboxSelected(Some(pr)));
    if github(&crate::github::Op::View { repo: repo.to_owned(), number }.key()).is_none() {
        refresh_pull_request(repo, number);
    }
}

/// The desktop's inbox.
pub(crate) fn open_inbox() {
    global::<Nav>().update(|n| n.screen = Screen::Inbox);
    send(Command::WatchDiff(None));
    inbox_opened();
}

/// The desktop's page of a pull request.
// The desktop's header no longer shows the branch's pull request, which
// was the way to this screen; the phone has its own (a page it pushes).
#[allow(dead_code)]
pub(crate) fn open_pull_request(repo: &str, number: u64, agent: Option<String>) {
    global::<Nav>().update(|n| n.screen = Screen::PullRequest { repo: repo.to_owned(), number, agent });
    send(Command::WatchDiff(None));
    refresh_pull_request(repo, number);
}

/// Does `action` (`crate::github::ACTIONS`) to the pull request; its
/// page shows it as it is after.
pub(crate) fn pull_request_act(repo: &str, number: u64, action: &str) {
    github_fetch(crate::github::Op::Act { repo: repo.to_owned(), number, action: action.to_owned() });
    // What its checks and the inbox say may change with it.
    let (repo, number) = (repo.to_owned(), number);
    set_timeout(std::time::Duration::from_secs(4), move || {
        github_fetch(crate::github::Op::Checks { repo, number });
        if global::<GitHubState>().with_untracked(|g| g.data.keys().any(|k| k.starts_with("inbox:"))) {
            refresh_inbox();
        }
    });
}

/// "Fix with agent": the prompt goes into the composer of the conversation
/// the pull request was opened from, or of a new conversation in `root`,
/// to read and send. Where it went: `Some(workspace)` for a conversation
/// (the phone opens it), `None` for the new conversation's form.
pub(crate) fn fix_with_agent(prompt: String, agent: Option<&str>, root: Option<&str>) -> Option<String> {
    if let Some(a) = agent.and_then(self::agent) {
        set_draft(&a.id, &prompt);
        let ws = a.workspace_id.clone()?;
        if is_desktop() {
            open_workspace(&ws);
            open_tab(Tab::Agent(a.id.clone()));
        }
        return Some(ws);
    }
    open_new_workspace(root.map(str::to_owned));
    edit_form(|f| f.prompt = prompt);
    None
}

pub(crate) fn open_usage() {
    global::<Nav>().update(|n| n.screen = Screen::Usage);
    send(Command::WatchDiff(None));
    refresh_usage();
}

/// Asks the daemon for the plan limits and re-reads this computer's
/// session logs.
pub(crate) fn refresh_usage() {
    send(Command::Usage);
    send(Command::ResetCredits);
    refresh_local_usage();
}

// ------------------------------------------------------------------ resets

/// The host's rate-limit reset credits, and the one being spent.
#[derive(Clone, Default)]
struct Resets {
    /// `None` until asked; `Err` when the host cannot say (no plugin).
    credits: Option<Result<Vec<crate::daemon::connection::ResetCredits>, String>>,
    /// The provider whose reset is being spent.
    using: Option<String>,
    /// The attempt's name by (provider, credit): kept until it is answered,
    /// so a retry after no answer is the same attempt, not a second credit.
    attempts: HashMap<(String, Option<String>), String>,
}

/// The reset credits of `provider` (`codex`, `claude`), when it has any.
pub(crate) fn reset_credits(provider: &str) -> Option<crate::daemon::connection::ResetCredits> {
    global::<Resets>().with(|r| match &r.credits {
        Some(Ok(list)) => list.iter().find(|c| c.provider == provider).cloned(),
        _ => None,
    })
}

/// Whether a reset of `provider` is being spent.
pub(crate) fn using_reset(provider: &str) -> bool {
    global::<Resets>().with(|r| r.using.as_deref() == Some(provider))
}

/// Asks to spend one of `provider`'s resets of the kind `option`: a
/// confirmation first, since it spends a credit.
pub(crate) fn confirm_reset(provider: &str, option: crate::daemon::connection::ResetOption) {
    open_modal(Modal::UseReset { provider: provider.to_owned(), option });
}

/// Spends the reset (confirmed).
pub(crate) fn use_reset(provider: &str, credit_id: Option<String>) {
    let key = (provider.to_owned(), credit_id.clone());
    let request_id = global::<Resets>().with_untracked(|r| r.attempts.get(&key).cloned()).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    global::<Resets>().update(|r| {
        r.using = Some(provider.to_owned());
        r.attempts.insert(key, request_id.clone());
    });
    send(Command::UseReset { provider: provider.to_owned(), credit_id, request_id });
}

fn reset_used(provider: String, result: Result<String, String>) {
    let name = if provider == "codex" { "Codex" } else { "Claude" };
    // Answered: the next use is another attempt. Unanswered (no reply, not
    // confirmed), kept: a retry asks about the same one.
    let settled = match &result {
        Ok(_) => true,
        Err(e) => !e.contains("could not confirm") && !e.contains("did not answer") && !e.contains("timed out"),
    };
    global::<Resets>().update(|r| {
        r.using = None;
        if settled {
            r.attempts.retain(|(p, _), _| *p != provider);
        }
    });
    match result {
        Ok(outcome) => {
            let said = match outcome.as_str() {
                "reset" => tf("{} limits reset", &[name]),
                "nothing_to_reset" => tf("{} has nothing to reset right now; no credit was used", &[name]),
                "already_redeemed" => tf("That {} reset was already used", &[name]),
                "no_credit" => tf("{} has no reset credits left", &[name]),
                _ => tf("{} answered: {}", &[name, &outcome]),
            };
            notify(said);
            // The limits as they are now: the service may still report the
            // reading from before for a moment, so once more a little later.
            refresh_usage();
            set_timeout(std::time::Duration::from_secs(3), refresh_usage);
        }
        Err(e) => notify(tf("Could not use the reset: {}", &[&e])),
    }
}

/// The limit readings so far (`usage-history.json`), read on first use.
#[derive(Clone, Default)]
struct LimitHistory(Option<crate::usage::limits::History>);

pub(crate) fn limit_history() -> crate::usage::limits::History {
    let loaded = global::<LimitHistory>().with_untracked(|h| h.0.is_some());
    if !loaded {
        let h = crate::usage::limits::History::load();
        untracked(|| global::<LimitHistory>().set(LimitHistory(Some(h))));
    }
    global::<LimitHistory>().with(|h| h.0.clone().unwrap_or_default())
}

/// The key a window's readings are kept under.
pub(crate) fn limit_key(provider: &crate::daemon::connection::ProviderUsage, window: &crate::daemon::connection::UsageWindow) -> String {
    format!("{}/{}", provider.id, window.id)
}

/// Keeps a reading of each window the daemon reported, for the trend and
/// the forecast.
fn record_limits(list: &[crate::daemon::connection::ProviderUsage]) {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    let mut history = untracked(limit_history);
    let mut changed = false;
    for p in list {
        for w in &p.windows {
            if let Some(pct) = w.used {
                let resets = w.resets_at.as_deref().and_then(crate::usage::parse::rfc3339);
                changed |= history.record(&limit_key(p, w), now, pct, resets);
            }
        }
    }
    if changed {
        history.save();
        global::<LimitHistory>().set(LimitHistory(Some(history)));
    }
}

/// This computer's session-log statistics: the last report, and whether a
/// read is under way.
#[derive(Clone, Default, PartialEq)]
pub(crate) struct LocalUsage {
    pub(crate) report: Option<crate::usage::Report>,
    pub(crate) loading: bool,
}

pub(crate) fn local_usage() -> LocalUsage {
    global::<LocalUsage>().with(Clone::clone)
}

/// Re-reads the session logs on a thread of its own (only new and changed
/// files are read), then shows the sums.
#[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
fn refresh_local_usage() {
    if global::<LocalUsage>().with_untracked(|u| u.loading) {
        return;
    }
    global::<LocalUsage>().update(|u| u.loading = true);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let _ = tx.send(crate::usage::scan::scan());
    });
    spawn_detached(async move {
        let report = rx.recv().await;
        global::<LocalUsage>().update(|u| {
            u.loading = false;
            if report.is_some() {
                u.report = report;
            }
        });
    });
}

/// A phone or a browser has no session logs: the host's Sophon reads its
/// own and sends the sums (through its bridge).
#[cfg(any(target_os = "ios", target_os = "android", target_arch = "wasm32"))]
fn refresh_local_usage() {
    if global::<LocalUsage>().with_untracked(|u| u.loading) {
        return;
    }
    global::<LocalUsage>().update(|u| u.loading = true);
    send(Command::HostUsage);
}

/// Sends review notes on a diff to the workspace's newest agent.
pub(crate) fn send_review(path: Option<&str>, note: &str) -> bool {
    let Some(w) = current_workspace() else { return false };
    let Some(agent) = workspace_agents(&w.id).into_iter().last() else {
        notify(t("Start an agent in this workspace to send it a review").into());
        return false;
    };
    let what = path.map(|p| format!("`{p}`")).unwrap_or_else(|| "the uncommitted changes".into());
    let text = format!("Review of {what}:\n\n{}", note.trim());
    let behavior = agent.is_running().then_some("steer");
    send(Command::Send { agent_id: agent.id.clone(), text, behavior, images: vec![], attachments: vec![], message_id: uuid::Uuid::new_v4().to_string() });
    notify(tf("Review sent to “{}”", &[&agent.title]));
    true
}

pub(crate) fn file_op(op: &'static str, path: &str, name: &str) {
    let Some(cwd) = tree_cwd() else { return };
    if op == "delete" {
        close_file(path);
    }
    send(Command::FileOp { cwd, path: path.to_owned(), name: name.to_owned(), op });
}

pub(crate) fn toggle_dir(path: &str) {
    let Some(cwd) = tree_cwd() else { return };
    let (open, listed) = global::<FileTree>().with_untracked(|t| (t.expanded.contains(path), t.dirs.contains_key(path)));
    global::<FileTree>().update(|t| {
        if open {
            t.expanded.remove(path);
        } else {
            t.expanded.insert(path.to_owned());
        }
    });
    if !open && !listed {
        send(Command::ListDir { cwd, path: path.to_owned() });
    }
}

pub(crate) fn open_file(path: &str) {
    load_file(path);
    open_tab(Tab::File(path.to_owned()));
}

/// Reads the workspace's file `path` into [`file`] once, without a tab
/// (the phone shows it on a page of its own).
pub(crate) fn load_file(path: &str) {
    let Some(cwd) = tree_cwd() else { return };
    let known = global::<Files>().with_untracked(|f| f.0.contains_key(path));
    if !known {
        global::<Files>().update(|f| {
            f.0.insert(path.to_owned(), OpenFile::default());
        });
        send(Command::ReadFile { cwd, path: path.to_owned() });
    }
}

/// The open workspace's folder `dir` (`.`, its root): folders first, then
/// files, by name; `None` until listed, which this asks for.
pub(crate) fn dir_entries(dir: &str) -> Option<Vec<crate::daemon::connection::DirEntry>> {
    let cwd = tree_cwd()?;
    if global::<FileTree>().with_untracked(|t| t.cwd != cwd) {
        global::<FileTree>().update(|t| *t = FileTree { cwd: cwd.clone(), ..Default::default() });
    }
    let listed = global::<FileTree>().with(|t| t.dirs.get(dir).cloned());
    let Some(mut entries) = listed else {
        let asked = global::<FileTree>().with_untracked(|t| t.listing.contains(dir));
        if !asked {
            untracked(|| global::<FileTree>().update(|t| {
                t.listing.insert(dir.to_owned());
            }));
            send(Command::ListDir { cwd, path: dir.to_owned() });
        }
        return None;
    };
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Some(entries)
}

pub(crate) fn file(path: &str) -> Option<OpenFile> {
    global::<Files>().with(|f| f.0.get(path).cloned())
}

pub(crate) fn open_files() -> Vec<String> {
    let mut list: Vec<String> = global::<Files>().with(|f| f.0.keys().cloned().collect());
    list.sort();
    list
}

pub(crate) fn edit_file(path: &str, text: &str) {
    global::<Files>().update(|f| {
        if let Some(file) = f.0.get_mut(path) {
            file.text = text.to_owned();
        }
    });
}

pub(crate) fn save_file(path: &str) {
    let (Some(cwd), Some(f)) = (tree_cwd(), file(path)) else { return };
    if !f.dirty() || f.saving {
        return;
    }
    global::<Files>().update(|files| {
        if let Some(file) = files.0.get_mut(path) {
            file.saving = true;
        }
    });
    send(Command::WriteFile { cwd, path: path.to_owned(), content: f.text, modified_at: f.modified_at, revision: f.revision });
}

pub(crate) fn close_file(path: &str) {
    global::<Files>().update(|f| {
        f.0.remove(path);
    });
    if tab() == Tab::File(path.to_owned())
        && let Some(w) = current_workspace()
    {
        open_workspace(&w.id);
    }
}

/// The open workspace's git state.
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Git {
    pub(crate) cwd: String,
    pub(crate) status: Option<crate::daemon::connection::GitStatus>,
    pub(crate) pr: Option<crate::daemon::connection::PullRequest>,
    /// The action running now.
    pub(crate) busy: Option<&'static str>,
}

pub(crate) fn git() -> Git {
    let cwd = current_workspace().map(|w| w.directory).unwrap_or_default();
    global::<Git>().with(|g| if g.cwd == cwd { g.clone() } else { Git { cwd, ..Default::default() } })
}

#[derive(Clone, Default)]
struct CommitsState(Option<(Vec<crate::daemon::connection::Commit>, Option<String>)>);
#[derive(Clone, Default)]
struct BranchesState(Vec<String>);

pub(crate) fn branches() -> Vec<String> {
    global::<BranchesState>().with(|b| b.0.clone())
}

pub(crate) fn search_branches(query: &str) {
    let cwd = current_workspace().map(|w| w.directory).or_else(|| Some(form().path).filter(|p| !p.is_empty()));
    if let Some(cwd) = cwd {
        send(Command::Branches { cwd, query: query.to_owned() });
    }
}

pub(crate) fn git_action(action: crate::daemon::connection::GitAction) {
    let Some(cwd) = current_workspace().map(|w| w.directory) else { return };
    let label = action.label();
    global::<Git>().update(|g| g.busy = Some(label));
    send(Command::Git { cwd, action });
}

#[derive(Clone, Default)]
struct Terminals {
    cwd: String,
    list: Vec<crate::daemon::connection::TerminalInfo>,
}

/// Output waiting for a terminal view to draw it: a replay resets it.
#[derive(Default)]
struct TermBuffer {
    chunks: Vec<String>,
    reset: bool,
}

thread_local! {
    static TERM_OUT: RefCell<HashMap<String, TermBuffer>> = RefCell::new(HashMap::new());
}

/// Bumped when terminal output arrives (the views drain their buffers).
#[derive(Clone, Default)]
struct TermTick(u64);

pub(crate) fn terminals() -> Vec<crate::daemon::connection::TerminalInfo> {
    let cwd = current_workspace().map(|w| w.directory).unwrap_or_default();
    global::<Terminals>().with(|t| if t.cwd == cwd { t.list.clone() } else { vec![] })
}

pub(crate) fn term_tick() -> u64 {
    global::<TermTick>().with(|t| t.0)
}

/// The output `terminal_id` has waiting: (reset first, chunks).
pub(crate) fn drain_terminal(terminal_id: &str) -> (bool, Vec<String>) {
    TERM_OUT.with_borrow_mut(|out| {
        out.get_mut(terminal_id).map(|b| (std::mem::take(&mut b.reset), std::mem::take(&mut b.chunks))).unwrap_or_default()
    })
}

pub(crate) fn attach_terminal(id: &str) {
    TERM_OUT.with_borrow_mut(|out| {
        out.remove(id);
    });
    send(Command::AttachTerminal(id.to_owned()));
}

pub(crate) fn detach_terminal(id: &str) {
    send(Command::DetachTerminal(id.to_owned()));
}

pub(crate) fn terminal_input(id: &str, data: &str) {
    send(Command::TerminalInput { terminal_id: id.to_owned(), data: data.to_owned() });
}

pub(crate) fn terminal_resize(id: &str, rows: u16, cols: u16) {
    send(Command::TerminalResize { terminal_id: id.to_owned(), rows, cols });
}

/// What the next terminal made is to run, typed in once its shell is up
/// (a slash command done in `claude`, `slash::Native::Terminal`).
#[derive(Clone, Default)]
struct TerminalLine(Option<String>);

/// A new terminal of the service in the open workspace, running `line`
/// (the computer's own: on a Mac followed from elsewhere).
pub(crate) fn run_in_workspace_terminal(line: String) {
    if current_workspace().is_none() {
        notify(t("Open a workspace to run it in a terminal").into());
        return;
    }
    global::<TerminalLine>().set(TerminalLine(Some(line)));
    new_terminal();
}

pub(crate) fn new_terminal() {
    if let Some(w) = current_workspace() {
        send(Command::CreateTerminal { cwd: w.directory, workspace_id: w.id });
        set_terminal_panel(true);
    }
}

pub(crate) fn kill_terminal(id: &str) {
    global::<Terminals>().update(|t| t.list.retain(|x| x.id != id));
    send(Command::KillTerminal(id.to_owned()));
    // The last one closed folds the panel away, as VS Code's does.
    if terminals().is_empty() {
        set_terminal_panel(false);
    }
}

/// The desktop's terminal panel under the workspace (VS Code's): whether
/// it is open, its height, and the terminal it shows.
#[derive(Clone, PartialEq)]
struct TerminalPanel {
    open: bool,
    height: f32,
    active: Option<String>,
}

impl Default for TerminalPanel {
    fn default() -> Self {
        TerminalPanel { open: false, height: 280.0, active: None }
    }
}

pub(crate) fn terminal_panel_open() -> bool {
    global::<TerminalPanel>().with(|p| p.open)
}

pub(crate) fn terminal_panel_height() -> f32 {
    global::<TerminalPanel>().with(|p| p.height)
}

pub(crate) fn set_terminal_panel_height(h: f32) {
    global::<TerminalPanel>().update(|p| p.height = h.clamp(120.0, 900.0));
}

/// Keeps the height a drag ended on, for the next launch.
pub(crate) fn save_terminal_panel_height() {
    save_prefs();
}

/// The terminal the panel shows: the one picked last, else the first.
pub(crate) fn active_terminal() -> Option<String> {
    let list = terminals();
    let picked = global::<TerminalPanel>().with(|p| p.active.clone());
    picked.filter(|id| list.iter().any(|t| &t.id == id)).or_else(|| list.first().map(|t| t.id.clone()))
}

pub(crate) fn show_terminal(id: &str) {
    global::<TerminalPanel>().update(|p| {
        p.active = Some(id.to_owned());
        p.open = true;
    });
}

fn set_terminal_panel(open: bool) {
    if terminal_panel_open() != open {
        animate_panels();
        global::<TerminalPanel>().update(|p| p.open = open);
    }
}

/// ⌃` (and ⌘J): shows the panel, starting a terminal when there is none;
/// hides it when shown.
pub(crate) fn toggle_terminal_panel() {
    if current_workspace().is_none() {
        return;
    }
    if terminal_panel_open() {
        set_terminal_panel(false);
    } else {
        if terminals().is_empty() {
            new_terminal();
        }
        set_terminal_panel(true);
    }
}

/// The workspace's uncommitted changes, streamed while it is open.
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Changes {
    pub(crate) cwd: String,
    pub(crate) files: Vec<crate::daemon::model::DiffFile>,
    pub(crate) error: Option<String>,
    pub(crate) too_large: bool,
    pub(crate) loaded: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(crate) enum ExplorerTab {
    /// What the conversation made.
    #[default]
    Artifacts,
    /// The workspace's uncommitted changes, every file's diff in one scroll.
    Changes,
    Files,
    /// A web page: a link a reply gave, the app being built.
    Browser,
}

impl ExplorerTab {
    pub(crate) const ALL: [ExplorerTab; 4] = [ExplorerTab::Artifacts, ExplorerTab::Changes, ExplorerTab::Browser, ExplorerTab::Files];

    fn key(self) -> &'static str {
        match self {
            ExplorerTab::Artifacts => "artifacts",
            ExplorerTab::Changes => "changes",
            ExplorerTab::Files => "files",
            ExplorerTab::Browser => "browser",
        }
    }

    fn from_key(k: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.key() == k)
    }
}

/// The panel at the right, as Claude's: the panels opened in it, as tabs,
/// and the one shown; none open, it lists what it can show.
#[derive(Clone, Debug, PartialEq)]
struct Explorer {
    open: bool,
    tabs: Vec<ExplorerTab>,
    tab: Option<ExplorerTab>,
}

impl Default for Explorer {
    fn default() -> Self {
        Self { open: true, tabs: vec![], tab: None }
    }
}

pub(crate) fn changes() -> Changes {
    global::<Changes>().with(Clone::clone)
}

#[derive(Clone, Default)]
struct SidebarHidden(bool);

pub(crate) fn sidebar_hidden() -> bool {
    global::<SidebarHidden>().with(|s| s.0)
}

#[derive(Clone)]
struct SidebarWidth(f32);

impl Default for SidebarWidth {
    fn default() -> Self {
        Self(crate::ui::kit::SIDEBAR_WIDTH)
    }
}

pub(crate) const SIDEBAR_MIN: f32 = 220.0;
pub(crate) const SIDEBAR_MAX: f32 = 480.0;

/// The sidebar's width on wide windows, which its edge drags.
pub(crate) fn sidebar_width() -> f32 {
    global::<SidebarWidth>().with(|w| w.0)
}

pub(crate) fn set_sidebar_width(width: f32, save: bool) {
    global::<SidebarWidth>().set(SidebarWidth(width.clamp(SIDEBAR_MIN, SIDEBAR_MAX)));
    if save {
        save_prefs();
    }
}

#[derive(Clone)]
struct ExplorerWidth(f32);

impl Default for ExplorerWidth {
    fn default() -> Self {
        Self(300.0)
    }
}

pub(crate) const EXPLORER_MIN: f32 = 240.0;
pub(crate) const EXPLORER_MAX: f32 = 640.0;

/// The explorer's width, which its edge drags.
pub(crate) fn explorer_width() -> f32 {
    global::<ExplorerWidth>().with(|w| w.0)
}

pub(crate) fn set_explorer_width(width: f32, save: bool) {
    global::<ExplorerWidth>().set(ExplorerWidth(width.clamp(EXPLORER_MIN, EXPLORER_MAX)));
    if save {
        save_prefs();
    }
}

/// Panels sliding in and out: the frames that change ease over 280 ms.
pub(crate) fn animate_panels() {
    animate_layout(nsh_core::LayoutAnimation {
        create: None,
        update: Some(nsh_core::LayoutTransition::new(nsh_core::LayoutCurve::EaseInEaseOut, 280.0)),
        delete: None,
    });
}

/// A list growing or shrinking (a project folding, a project moved): the
/// rows that stay glide to their places, natively in the next commit. No
/// fade for rows that come or go: a list re-renders rows by position, so
/// a fade would flash rows that only changed what they show.
pub(crate) fn animate_rows() {
    animate_layout(nsh_core::LayoutAnimation {
        create: None,
        update: Some(nsh_core::LayoutTransition::new(nsh_core::LayoutCurve::EaseInEaseOut, 220.0)),
        delete: None,
    });
}

pub(crate) fn toggle_sidebar() {
    animate_panels();
    global::<SidebarHidden>().update(|s| s.0 = !s.0);
    save_prefs();
}

/// The open workspace's tabs, in strip order.
pub(crate) fn tab_list() -> Vec<Tab> {
    let Some(w) = current_workspace() else { return vec![] };
    let mut tabs: Vec<Tab> = workspace_agents(&w.id).into_iter().map(|a| Tab::Agent(a.id)).collect();
    tabs.extend(open_files().into_iter().map(Tab::File));
    tabs
}

pub(crate) fn save_current_file() {
    if let Tab::File(path) = tab() {
        save_file(&path);
    }
}

pub(crate) fn explorer_open() -> bool {
    global::<Explorer>().with(|e| e.open)
}

pub(crate) fn toggle_explorer() {
    animate_panels();
    global::<Explorer>().update(|e| e.open = !e.open);
    save_prefs();
}

/// The changes, all of them, in the explorer: opened if it was put away.
pub(crate) fn show_changes() {
    if !explorer_open() {
        toggle_explorer();
    }
    set_explorer_tab(ExplorerTab::Changes);
}

/// The panel shown at the right; none, its launcher.
pub(crate) fn explorer_tab() -> Option<ExplorerTab> {
    global::<Explorer>().with(|e| e.tab)
}

/// The panels opened at the right, in their tabs' order.
pub(crate) fn explorer_tabs() -> Vec<ExplorerTab> {
    global::<Explorer>().with(|e| e.tabs.clone())
}

/// Shows `tab` at the right: opened as a tab if it was not, and the panel
/// opened if it was put away.
pub(crate) fn set_explorer_tab(tab: ExplorerTab) {
    if !explorer_open() {
        toggle_explorer();
    }
    global::<Explorer>().update(|e| {
        if !e.tabs.contains(&tab) {
            e.tabs.push(tab);
        }
        e.tab = Some(tab);
    });
    if tab == ExplorerTab::Artifacts {
        load_artifacts();
    }
    save_prefs();
}

/// Shows the tab or, already shown, closes it: ⇧⌘D, ⇧⌘B and ⇧⌘F, as
/// Claude's.
pub(crate) fn toggle_explorer_tab(tab: ExplorerTab) {
    if explorer_open() && untracked(explorer_tab) == Some(tab) {
        close_explorer_tab(tab);
    } else {
        set_explorer_tab(tab);
    }
}

/// Closes a panel's tab; the one shown, its neighbour shows (none left,
/// the launcher).
pub(crate) fn close_explorer_tab(tab: ExplorerTab) {
    global::<Explorer>().update(|e| {
        let Some(at) = e.tabs.iter().position(|t| *t == tab) else { return };
        e.tabs.remove(at);
        if e.tab == Some(tab) {
            e.tab = e.tabs.get(at).or_else(|| e.tabs.last()).copied();
        }
    });
    save_prefs();
}

/// The browser at the right: the page asked for (a change loads it), and
/// what the page says of itself as it goes.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Browser {
    /// The URL to load: a link pressed, the address typed.
    pub(crate) source: String,
    /// The page's own URL, once it navigated.
    pub(crate) url: String,
    pub(crate) title: String,
    pub(crate) loading: bool,
    pub(crate) can_back: bool,
    pub(crate) can_forward: bool,
}

pub(crate) fn browser() -> Browser {
    global::<Browser>().get()
}

pub(crate) fn browser_navigated(nav: &nsh_core::element::WebNavigation) {
    global::<Browser>().update(|b| {
        b.url = nav.url.clone();
        b.title = nav.title.clone();
        b.loading = nav.loading;
        b.can_back = nav.can_go_back;
        b.can_forward = nav.can_go_forward;
    });
}

/// What an address typed means: a URL as it is, a host made one, words a
/// search.
pub(crate) fn address_url(typed: &str) -> Option<String> {
    let typed = typed.trim();
    if typed.is_empty() {
        return None;
    }
    if typed.contains("://") || typed.starts_with("about:") {
        return Some(typed.to_owned());
    }
    let host = typed.split(['/', '?', '#']).next().unwrap_or_default();
    let local = host.starts_with("localhost") || host.starts_with("127.") || host.starts_with("0.0.0.0");
    if !typed.contains(' ') && (local || host.contains('.')) {
        let scheme = if local { "http" } else { "https" };
        return Some(format!("{scheme}://{typed}"));
    }
    let q: String = typed.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        b' ' => "+".to_owned(),
        _ => format!("%{b:02X}"),
    }).collect();
    Some(format!("https://www.google.com/search?q={q}"))
}

/// Opens `url` in the browser at the right.
pub(crate) fn open_in_browser(url: &str) {
    global::<Browser>().update(|b| {
        b.source = url.to_owned();
        b.url = url.to_owned();
        b.title.clear();
    });
    set_explorer_tab(ExplorerTab::Browser);
}

/// Where a reply's links open: asked the first time (Claude's dialog),
/// then as chosen (Settings).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinkOpen {
    /// The browser at the right.
    Sophon,
    /// The default browser.
    System,
}

impl LinkOpen {
    pub(crate) fn key(self) -> &'static str {
        match self {
            LinkOpen::Sophon => "sophon",
            LinkOpen::System => "system",
        }
    }

    fn from_key(k: &str) -> Option<Self> {
        match k {
            "sophon" => Some(LinkOpen::Sophon),
            "system" => Some(LinkOpen::System),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct LinkOpenPref(Option<LinkOpen>);

pub(crate) fn link_open() -> Option<LinkOpen> {
    global::<LinkOpenPref>().with(|l| l.0)
}

pub(crate) fn set_link_open(to: Option<LinkOpen>) {
    global::<LinkOpenPref>().set(LinkOpenPref(to));
    save_prefs();
}

/// A web link pressed in a reply (`system`: ⌘-pressed, to the default
/// browser whatever was chosen). The phone has no browser beside it.
pub(crate) fn open_web_link(url: &str, system: bool) {
    if crate::ui::kit::MOBILE || system {
        drop(open_url(url.to_owned()));
        return;
    }
    match untracked(link_open) {
        Some(LinkOpen::Sophon) => open_in_browser(url),
        Some(LinkOpen::System) => drop(open_url(url.to_owned())),
        None => open_modal(Modal::OpenLink { url: url.to_owned() }),
    }
}

/// What conversations made, by (conversation, whether its whole project),
/// as the host last said; and the scope and kind the panel shows.
#[derive(Clone, Default)]
struct Artifacts {
    known: HashMap<(String, bool), Vec<crate::daemon::connection::Artifact>>,
    project: bool,
    kind: Option<String>,
    /// The one picked for the card; the newest picture otherwise.
    picked: Option<String>,
}

/// The open conversation's artifacts in the panel's scope, once known.
pub(crate) fn artifacts() -> Option<Vec<crate::daemon::connection::Artifact>> {
    let agent = selected_id()?;
    global::<Artifacts>().with(|a| a.known.get(&(agent, a.project)).cloned())
}

pub(crate) fn artifacts_project() -> bool {
    global::<Artifacts>().with(|a| a.project)
}

pub(crate) fn artifacts_kind() -> Option<String> {
    global::<Artifacts>().with(|a| a.kind.clone())
}

pub(crate) fn picked_artifact() -> Option<String> {
    global::<Artifacts>().with(|a| a.picked.clone())
}

pub(crate) fn pick_artifact(path: Option<String>) {
    global::<Artifacts>().update(|a| a.picked = path);
}

/// Shows `list`'s files large, from the one at `path`.
pub(crate) fn view_artifacts(list: Vec<crate::daemon::connection::Artifact>, path: &str) {
    let Some(at) = list.iter().position(|a| a.path == path).or((!list.is_empty()).then_some(0)) else { return };
    pick_artifact(Some(list[at].path.clone()));
    open_modal(Modal::Artifacts { list, at });
}

/// The next file shown large (`by` 1) or the one before (-1), the page's
/// pick following; at either end, nothing.
pub(crate) fn step_artifact(by: isize) {
    let next = global::<ModalState>().with_untracked(|m| match &m.0 {
        Some(Modal::Artifacts { list, at }) => {
            let to = *at as isize + by;
            (to >= 0 && (to as usize) < list.len()).then(|| (list.clone(), to as usize))
        }
        _ => None,
    });
    if let Some((list, at)) = next {
        pick_artifact(Some(list[at].path.clone()));
        open_modal(Modal::Artifacts { list, at });
    }
}

pub(crate) fn set_artifacts_scope(project: bool) {
    global::<Artifacts>().update(|a| a.project = project);
    load_artifacts();
}

pub(crate) fn set_artifacts_kind(kind: Option<String>) {
    global::<Artifacts>().update(|a| a.kind = kind);
}

/// Asks the host again what the open conversation (or its project) made.
pub(crate) fn load_artifacts() {
    let Some(agent) = selected_id() else { return };
    send(Command::Artifacts { agent, project: artifacts_project() });
}

/// Shows `path` in the Finder (this Mac's files only).
pub(crate) fn reveal_path(path: &str) {
    #[cfg(target_os = "macos")]
    if on_this_mac() {
        if missing(path) {
            return notify(t("That file is not there").into());
        }
        let _ = std::process::Command::new("open").arg("-R").arg(path).spawn();
        return;
    }
    let _ = path;
    notify(t("That file is on the other computer").into());
}

/// Opens `path` in its own app (this Mac's files only).
pub(crate) fn open_artifact(path: &str) {
    #[cfg(target_os = "macos")]
    if on_this_mac() {
        if missing(path) {
            return notify(t("That file is not there").into());
        }
        let _ = std::process::Command::new("open").arg(path).spawn();
        return;
    }
    let _ = path;
    notify(t("That file is on the other computer").into());
}

/// A file of this Mac's that is not there (moved, deleted, or never
/// written): `open` would fail without a word. An address is the web's.
#[cfg(target_os = "macos")]
fn missing(path: &str) -> bool {
    path.starts_with('/') && !std::path::Path::new(path).exists()
}

#[derive(Clone, Default)]
struct ConnState(Conn, String);
#[derive(Clone, Default)]
struct Agents(Vec<Agent>);
#[derive(Clone, Default)]
struct Projects(Vec<Project>);
#[derive(Clone, Default)]
struct Workspaces(Vec<Workspace>);
#[derive(Clone, Default)]
struct Providers(Vec<Provider>);
#[derive(Clone, Default)]
struct Nav {
    screen: Screen,
    tab: Tab,
}
#[derive(Clone, Default)]
struct Timeline {
    agent_id: Option<String>,
    items: Vec<Item>,
    loaded: bool,
    /// The cursor of the page before `items`, while there is older history.
    older: Option<serde_json::Value>,
    loading_older: bool,
    /// The epoch and last seq `items` hold: live events at or before it
    /// are repeats.
    cursor: Option<(String, u64)>,
    /// `items` are this device's copy (`daemon::cache`), shown before the
    /// host has said what came since.
    syncing: bool,
    /// Tool-call groups the user opened (true) or closed (false), by the
    /// group's id; kept while the conversation is open.
    folds: HashMap<String, bool>,
}
/// Messages waiting for the running turn to end, per agent.
#[derive(Clone, Default)]
struct Queues(HashMap<String, Vec<Queued>>);

/// A message waiting its turn, with the pictures and files it was written
/// with (taken from the composer as it was queued, so they go with it and
/// not with the message after).
#[derive(Clone, PartialEq)]
pub(crate) struct Queued {
    pub(crate) text: String,
    pub(crate) images: Vec<ImageInput>,
    pub(crate) attachments: Vec<serde_json::Value>,
}
/// The agents whose queue waits: stopped with Escape, its messages stay
/// until they are sent on or taken back to be edited.
#[derive(Clone, Default)]
struct QueueHeld(std::collections::HashSet<String>);
/// When Escape was last pressed in each agent's composer: another soon
/// after is the second of two.
#[derive(Clone, Default)]
struct Escaped(HashMap<String, std::time::Instant>);
/// The agents whose last message comes back into the composer as soon
/// as they have stopped: Escape pressed twice while one was working.
#[derive(Clone, Default)]
struct TakingBack(std::collections::HashSet<String>);
/// How soon after an Escape another is the second of two.
const TWICE: std::time::Duration = std::time::Duration::from_millis(1500);
#[derive(Clone, Default)]
struct Commands(HashMap<String, Vec<SlashCommand>>);
#[derive(Clone, Default)]
struct Suggestions {
    query: String,
    entries: Vec<(String, bool)>,
}

/// What Return does while the agent is running (the "Sending" setting).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(crate) enum SendBehavior {
    /// Adds the message to the running turn.
    Steer,
    /// Stops the turn and starts a new one with the message.
    Interrupt,
    /// Holds it until the turn ends: the default, so a message written
    /// while the agent works waits its turn, shown queued.
    #[default]
    Queue,
}

/// The open dialog, if any.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Modal {
    /// Picks the interface's font, or the code font (`mono`).
    Fonts { mono: bool },
    RenameWorkspace { id: String, name: String },
    RenameAgent { id: String, name: String },
    RenameHost { id: String, name: String },
    /// A picture of a sent message, large.
    Picture { name: String, uri: String },
    /// The files a conversation made, large, one at a time (the
    /// explorer's Artifacts): `list` as the page lists them, `at` the one
    /// shown; the arrows step through them.
    Artifacts { list: Vec<crate::daemon::connection::Artifact>, at: usize },
    /// Renames the first space on this Mac.
    RenameMySpace { name: String },
    /// Removes a space on this Mac (its service stops; its folder stays).
    RemoveSpace { id: String, name: String, folder: String },
    /// Claude Code's MCP servers of the project in `cwd` (`/mcp`).
    Mcp { cwd: String },
    /// The one folder a paired device may use (`folder_scope`).
    DeviceFolder { id: String, name: String, folder: Option<String> },
    /// A shared space's monthly spending cap (`space_limits`), by its home.
    SpaceCap { home: String, name: String },
    ArchiveWorkspace { id: String, name: String },
    /// A reply's web link pressed the first time: where links open, asked
    /// once (Claude's), then remembered (Settings › General).
    OpenLink { url: String },
    /// Confirms spending one of a provider's rate-limit reset credits.
    UseReset { provider: String, option: crate::daemon::connection::ResetOption },
    Commit,
    /// Reporting an issue on GitHub (`feedback`).
    ReportIssue,
    Palette,
    /// The open workspace's changed files, to open one's diff (⌘P).
    ChangedFiles,
    /// Picking some of the choices of a plugin's parameter.
    /// Removing an integration, with what it kept: asked first.
    RemovePlugin { id: String, name: String },
    /// An integration or a plugin as a file to hand on: what goes in it.
    HandOn { id: String },
    /// A file someone handed on, read: what it holds, before it is installed.
    TakeIn(crate::daemon::connection::HandedFile),
    /// `draft`: for the automation in the editor, not for the plugin itself.
    PluginChoices { plugin: String, param: crate::daemon::connection::PluginParam, draft: bool },
    AddProject,
    /// Another computer's folder, for the new conversation.
    ChooseFolder,
    RenameProject { id: String, name: String },
    SwitchBranch,
    ToolDetail { name: String, kind: String, detail: serde_json::Value, error: Option<String> },
    /// The phone's sheet of a file of the workspace (`path` under its
    /// folder): the file itself, fetched from the computer and shown, with
    /// its download and its path to copy.
    FileSheet { path: String },
    /// A newer version: what changed since this one, and a restart to it.
    Update,
    ImportSession,
    RestartDaemon,
    /// Stops a conversation's Claude Code session that runs in the
    /// background (`elsewhere`), by its id.
    CloseElsewhere { session: String },
    AddHost,
    /// Names a new space on this Mac.
    CreateSpace,
    PairDevice,
    /// A phone nearby asks to pair with this Mac, showing `code` too.
    ApprovePairing { id: u64, device: String, code: String },
    /// Pairing with a computer nearby ([`crate::lan::pairing`]).
    PairNearby,
    /// Every paired device must pair again.
    RevokeDevices,
    Labels { workspace: String },
    ProjectSettings { root: String, name: String },
    /// Names a new file or folder in `dir`, or renames `path`.
    FileName { op: &'static str, path: String, name: String },
    /// Adds a provider: another account of an agent CLI, as its own
    /// instance, or one on an API key.
    AddProvider,
    /// Removes an instance Sophon added.
    RemoveAgent { id: String, label: String },
}

#[derive(Clone, Default)]
struct ModalState(Option<Modal>);

pub(crate) fn modal() -> Option<Modal> {
    global::<ModalState>().with(|m| m.0.clone())
}

pub(crate) fn open_modal(m: Modal) {
    global::<ModalState>().update(|s| s.0 = Some(m));
}

pub(crate) fn close_modal() {
    let was = global::<ModalState>().with_untracked(|s| s.0.clone());
    global::<ModalState>().update(|s| s.0 = None);
    // Dismissed without an answer: the waiting side hears no at once.
    match was {
        Some(Modal::ApprovePairing { .. }) => crate::lan::answer_pairing(false, None),
        Some(Modal::PairNearby) => crate::lan::cancel_pairing(),
        _ => {}
    }
}

#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Settings {
    pub(crate) send_behavior: SendBehavior,
    pub(crate) keep_awake: KeepAwake,
    /// This Mac runs agents of its own (its Paseo service). Off: it only
    /// connects to other computers (a partner's Mac with no service).
    pub(crate) local_service: LocalService,
    /// What the first space on this Mac is called, when renamed.
    pub(crate) my_space_name: Option<String>,
    /// The phone: push notifications from the computer it follows.
    pub(crate) push: PushWanted,
    /// The phone: notifications say only that something needs you.
    pub(crate) push_hide: bool,
    /// The phone's id at the computers it registers with, made once.
    pub(crate) push_device: String,
    /// The phone: which kinds of news it wants pushed.
    pub(crate) push_events: crate::daemon::push::Events,
    /// When a finished turn is told with a notification here.
    pub(crate) notify_finished: NotifyWhen,
    /// An agent waiting for an approval is told.
    pub(crate) notify_approval: On,
    /// An agent that asks something or stops on an error is told.
    pub(crate) notify_attention: On,
    /// The notifications play the system's sound.
    pub(crate) notify_sound: On,
}

/// When a finished turn is told here: always, only while Sophon is not
/// the app in front (the default), or never.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(crate) enum NotifyWhen {
    Always,
    #[default]
    Away,
    Never,
}

/// A setting on unless set off.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct On(pub(crate) bool);

impl Default for On {
    fn default() -> Self {
        On(true)
    }
}

/// Whether the phone wants push notifications (on unless set off).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct PushWanted(pub(crate) bool);

impl Default for PushWanted {
    fn default() -> Self {
        PushWanted(true)
    }
}

/// Whether this Mac runs a service of its own (on unless set off; a Mac
/// without Paseo starts off).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct LocalService(pub(crate) bool);

impl Default for LocalService {
    fn default() -> Self {
        LocalService(true)
    }
}

/// Whether someone set the switch themselves: an "off" that is only an
/// earlier version's default does not hold.
#[derive(Clone, Default, PartialEq)]
struct LocalServiceChosen(bool);

/// The send behaviour was chosen in settings (not the default saved).
#[derive(Clone, Copy, Default)]
struct SendBehaviorChosen(bool);

/// Sets what Return does while the agent runs, as chosen in settings.
pub(crate) fn set_send_behavior(behavior: SendBehavior) {
    global::<SendBehaviorChosen>().set(SendBehaviorChosen(true));
    edit_settings(|s| s.send_behavior = behavior);
}

/// Whether this Mac runs agents of its own.
pub(crate) fn local_service() -> bool {
    !crate::ui::kit::MOBILE && settings().local_service.0
}

/// Turns this Mac's own service on or off: off, it goes to the first other
/// computer saved; on, back to its own.
pub(crate) fn set_local_service(on: bool) {
    global::<LocalServiceChosen>().set(LocalServiceChosen(true));
    edit_settings(|s| s.local_service = LocalService(on));
    if on {
        if current_host().is_some_and(|h| crate::spaces::home_of(&h.url).is_none()) {
            return;
        }
        start_bridge();
        switch_host(None);
        // The switch that did it stays on screen (a host switch goes home).
        global::<Nav>().update(|n| n.screen = Screen::Settings);
    } else if current_host().is_none_or(|h| crate::spaces::home_of(&h.url).is_some()) {
        let other = hosts().into_iter().find(|h| crate::spaces::home_of(&h.url).is_none()).map(|h| h.id);
        if other.is_some() {
            switch_host(other);
            global::<Nav>().update(|n| n.screen = Screen::Settings);
        }
    }
}

/// Whether this Mac stays awake while its agents run.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub(crate) enum KeepAwake {
    Off,
    /// Idle sleep held off; the display still sleeps.
    #[default]
    On,
    /// The display stays on too.
    Display,
}

/// Holds this Mac awake while an agent of its own runs, as the setting
/// says. A remote host's agents keep their own computer busy, not this one.
pub(crate) fn watch_keep_awake() {
    effect(|| {
        let mode = settings().keep_awake;
        let busy = on_this_mac() && global::<Agents>().with(|a| a.0.iter().any(|x| x.is_running()));
        #[cfg(target_os = "macos")]
        crate::awake::hold(match mode {
            KeepAwake::Off => None,
            _ if !busy => None,
            KeepAwake::On => Some(false),
            KeepAwake::Display => Some(true),
        });
        #[cfg(not(target_os = "macos"))]
        let _ = (mode, busy);
    });
}
/// What a notice's button does.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum NoticeAction {
    UndoArchive(String),
}

#[derive(Clone, Default)]
struct Notice(Option<(u64, String, Option<NoticeAction>)>);
/// Unsent composer text per agent.
#[derive(Clone, Default)]
struct Drafts(HashMap<String, String>);

/// What a new agent starts with: the new-workspace screen and a workspace's
/// draft tab share it.
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Form {
    pub(crate) path: String,
    pub(crate) worktree: bool,
    pub(crate) base_branch: Option<String>,
    pub(crate) branch_name: String,
    pub(crate) provider: String,
    pub(crate) model: Option<String>,
    pub(crate) mode: Option<String>,
    pub(crate) thinking: Option<String>,
    pub(crate) prompt: String,
    pub(crate) busy: bool,
    pub(crate) error: Option<String>,
    /// A fork's chat history, carried into the new agent; and from whom.
    pub(crate) context: Option<(serde_json::Value, String)>,
    /// The provider's features for a new agent, with the values chosen.
    pub(crate) features: Vec<crate::daemon::model::Feature>,
    /// A new conversation in its project already (the project's + and
    /// ⌘T): a blank chat, no pickers; else the New workspace screen.
    pub(crate) scoped: bool,
}

thread_local! {
    static COMMANDS: RefCell<Option<UnboundedSender<Command>>> = const { RefCell::new(None) };
}

pub(crate) fn install_sender(tx: UnboundedSender<Command>) {
    COMMANDS.with_borrow_mut(|c| *c = Some(tx));
}

fn send(cmd: Command) {
    COMMANDS.with_borrow(|c| {
        if let Some(tx) = c {
            let _ = tx.send(cmd);
        }
    });
}

// ------------------------------------------------------------------ reads

pub(crate) fn conn() -> Conn {
    global::<ConnState>().with(|c| c.0.clone())
}

/// What the connection is doing, for the UI to say (`ui::shared::conn_
/// banner`): the step under way, the route, since when it has been out
/// (all attempts of one outage together), when the next attempt starts,
/// and until when "Connected" is said once it is back. Times in ms.
#[derive(Clone, Default, PartialEq)]
pub(crate) struct ConnProgress {
    pub(crate) stage: Option<crate::daemon::connection::Stage>,
    pub(crate) via: Option<crate::daemon::connection::Via>,
    pub(crate) since: Option<i64>,
    pub(crate) retry_at: Option<i64>,
    pub(crate) connected_until: Option<i64>,
}

/// How long an attempt goes unsaid: one that ends within it shows nothing
/// (no strip flashing on and off at each start).
pub(crate) const CONN_QUIET_MS: i64 = 600;

pub(crate) fn conn_progress() -> ConnProgress {
    global::<ConnProgress>().with(Clone::clone)
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// The clock the connection's strip counts with: moved every half second
/// while it has something to count (an attempt, a wait, "Connected").
#[derive(Clone, Copy, Default, PartialEq)]
struct ConnClock(i64);

pub(crate) fn conn_clock() -> i64 {
    global::<ConnClock>().with(|c| c.0)
}

pub(crate) fn watch_conn_clock() {
    fn again() {
        set_timeout(std::time::Duration::from_millis(500), || {
            let now = now_ms();
            let counting = !matches!(conn(), Conn::Connected { .. }) || global::<ConnProgress>().with_untracked(|p| p.connected_until.is_some_and(|u| u > now - 1000));
            if counting {
                global::<ConnClock>().set(ConnClock(now));
            }
            again();
        });
    }
    Owner::detached().run(again);
}

/// The next attempt now, not after the wait.
pub(crate) fn retry_now() {
    global::<ConnProgress>().update(|p| p.retry_at = None);
    send(Command::Reconnect);
}

pub(crate) fn screen() -> Screen {
    global::<Nav>().with(|n| n.screen.clone())
}

pub(crate) fn tab() -> Tab {
    global::<Nav>().with(|n| n.tab.clone())
}

pub(crate) fn projects() -> Vec<Project> {
    global::<Projects>().with(|p| p.0.clone())
}

pub(crate) fn providers() -> Vec<Provider> {
    global::<Providers>().with(|p| p.0.clone())
}

/// What a provider is called where it is named (`Claude`, not `claude`):
/// its label, else its id with a capital.
pub(crate) fn provider_name(id: &str) -> String {
    provider(id).map(|p| p.label).filter(|l| !l.is_empty()).unwrap_or_else(|| {
        let mut c = id.chars();
        c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
    })
}

pub(crate) fn provider(id: &str) -> Option<Provider> {
    global::<Providers>().with(|p| p.0.iter().find(|p| p.id == id).cloned())
}

pub(crate) fn workspace(id: &str) -> Option<Workspace> {
    global::<Workspaces>().with(|w| w.0.iter().find(|w| w.id == id).cloned())
}

pub(crate) fn current_workspace() -> Option<Workspace> {
    match screen() {
        Screen::Workspace(id) => workspace(&id),
        _ => None,
    }
}

/// Every agent this host has, archived ones included.
pub(crate) fn agents() -> Vec<Agent> {
    global::<Agents>().with(|a| a.0.clone())
}

/// The workspaces the lists show: not those being archived, and not a
/// schedule's runs ([`is_a_run`]).
pub(crate) fn workspaces() -> Vec<Workspace> {
    let runs = runs_hidden();
    global::<Workspaces>().with(|w| w.0.iter().filter(|w| !w.archiving && !runs.contains(&w.id)).cloned().collect())
}

/// The run workspaces the user opened from a schedule's runs: listed like
/// any other from then on. Kept with the preferences.
#[derive(Clone, Default)]
struct KeptRuns(Vec<String>);

/// The workspace to open once the host lists it again (a run's, being
/// restored from the archive), and its agent.
#[derive(Clone, Default)]
struct OpenWhenListed(Option<(String, String)>);

/// Counts the restored conversations opened ([`open_when_listed`]): the
/// phone, whose screens are a stack of its own, shows the conversation then.
#[derive(Clone, Copy, Default)]
struct RestoredOpens(u32);

pub(crate) fn restored_opens() -> u32 {
    global::<RestoredOpens>().with(|r| r.0)
}

/// Whether `agent` is a schedule's run the lists leave out: started by a
/// schedule, in a workspace the user did not open from the schedule's runs.
pub(crate) fn is_hidden_run(agent: &Agent) -> bool {
    agent.scheduled
        && global::<KeptRuns>().with(|k| !agent.workspace_id.as_ref().is_some_and(|ws| k.0.contains(ws)))
}

/// The workspaces that are a schedule's runs and stay out of the lists: all
/// of a workspace's agents were started by a schedule, and the user did not
/// open it. The service makes one per run and archives it when the run
/// ends, so listed they would come and go on their own, every minute for a
/// schedule that runs so. They are under the schedule's runs.
fn runs_hidden() -> Vec<String> {
    let kept = global::<KeptRuns>().with(|k| k.0.clone());
    let open = match screen() {
        Screen::Workspace(id) => Some(id),
        _ => None,
    };
    global::<Agents>().with(|a| {
        let mut of_runs: Vec<&str> = Vec::new();
        let mut of_others: Vec<&str> = Vec::new();
        for agent in a.0.iter().filter(|a| a.parent_id.is_none()) {
            let Some(ws) = agent.workspace_id.as_deref() else { continue };
            if agent.scheduled { of_runs.push(ws) } else { of_others.push(ws) }
        }
        of_runs
            .into_iter()
            .filter(|ws| !of_others.contains(ws) && !kept.iter().any(|k| k == ws) && open.as_deref() != Some(*ws))
            .map(str::to_owned)
            .collect()
    })
}

pub(crate) fn agent(id: &str) -> Option<Agent> {
    global::<Agents>().with(|a| a.0.iter().find(|a| a.id == id).cloned())
}

/// The agent whose tab is open.
pub(crate) fn selected_agent() -> Option<Agent> {
    match (screen(), tab()) {
        (Screen::Workspace(_), Tab::Agent(id)) => agent(&id),
        _ => None,
    }
}

pub(crate) fn selected_id() -> Option<String> {
    selected_agent().map(|a| a.id)
}

/// A workspace's agents, oldest first: its tabs.
pub(crate) fn workspace_agents(workspace_id: &str) -> Vec<Agent> {
    let mut list: Vec<Agent> = global::<Agents>()
        .with(|a| a.0.iter().filter(|a| a.workspace_id.as_deref() == Some(workspace_id)).cloned().collect());
    list.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    list
}

/// The workspace and agent open last, opened again at launch (desktop).
#[derive(Clone, Default)]
struct LastOpen {
    workspace: Option<String>,
    agent: Option<String>,
    /// Restored already (or the user moved on first).
    done: bool,
}

/// The sidebar's project order, as the user dragged it (project ids).
#[derive(Clone, Default)]
struct ProjectOrder(Vec<String>);

/// Projects whose workspaces the sidebar folds away.
#[derive(Clone, Default)]
struct Collapsed(Vec<String>);

/// Models starred in the model picker, as `provider:model`.
#[derive(Clone, Default)]
struct FavoriteModels(Vec<String>);

/// User-chosen order of model ids per provider (`provider_id -> [model_id, ...]`).
#[derive(Clone, Default)]
struct ProviderModelOrder(std::collections::HashMap<String, Vec<String>>);

/// Models hidden from the model picker per provider (`provider_id -> [model_id, ...]`).
#[derive(Clone, Default)]
struct HiddenModels(std::collections::HashMap<String, Vec<String>>);

/// What a new conversation starts with: an agent, its model and (when the
/// model has levels) how hard it thinks. `None`: the one used last, else
/// the agent's own default.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct DefaultModel {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) thinking: Option<String>,
}

#[derive(Clone, Default)]
struct DefaultModelPref(Option<DefaultModel>);

pub(crate) fn default_model() -> Option<DefaultModel> {
    global::<DefaultModelPref>().with(|d| d.0.clone())
}

/// Sets what new conversations start with (`None`: the one used last).
/// A refused model is never kept. The draft open now takes it too.
pub(crate) fn set_default_model(choice: Option<DefaultModel>) {
    if let Some(c) = &choice
        && refuse_model(&c.provider, &c.model)
    {
        return;
    }
    global::<DefaultModelPref>().set(DefaultModelPref(choice.clone()));
    save_prefs();
    if let Some(c) = choice {
        let list = providers();
        edit_form(|f| {
            if let Some((provider, model, thinking)) = default_choice(&list, offered_models, &c) {
                let changed = f.provider != provider;
                f.provider = provider;
                if changed {
                    apply_provider_defaults(f);
                }
                f.model = Some(model);
                f.thinking = thinking;
            }
        });
        refresh_draft_features();
    }
}

/// A model an agent offers, as the model picker lists it: its id, its
/// name, its levels (id, label) and the one it starts at.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct OfferedModel {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) levels: Vec<(String, String)>,
    pub(crate) default_level: Option<String>,
}

/// The models `p` offers: the agent's own list on this computer first
/// (it names models the service's list may not have yet), then the
/// service's others; Claude Code's own models only, and never a Claude
/// model through a subscription.
pub(crate) fn offered_models(p: &Provider) -> Vec<OfferedModel> {
    offered_from(p, local_models(&p.id))
}

fn offered_from(p: &Provider, local: Option<Vec<crate::models::LocalModel>>) -> Vec<OfferedModel> {
    let service = |m: &crate::daemon::model::Model| OfferedModel {
        id: m.id.clone(),
        name: m.label.clone(),
        levels: m.thinking.iter().map(|o| (o.id.clone(), o.label.clone())).collect(),
        default_level: m.default_thinking.clone(),
    };
    let mut list: Vec<OfferedModel> = match local {
        Some(local) => {
            let mut list: Vec<OfferedModel> = local
                .into_iter()
                .map(|m| {
                    // Its levels from the service when the agent's list has none.
                    let known = p.model(&m.id);
                    OfferedModel {
                        levels: if m.thinking.is_empty() { known.map(|k| service(k).levels).unwrap_or_default() } else { m.thinking },
                        default_level: m.default_thinking.or_else(|| known.and_then(|k| k.default_thinking.clone())),
                        id: m.id,
                        name: m.name,
                    }
                })
                .collect();
            for m in &p.models {
                // The service's extras, not its bare aliases.
                let alias = matches!(m.id.as_str(), "opus" | "sonnet" | "haiku" | "fable" | "default");
                if !alias && !list.iter().any(|o| o.id == m.id) {
                    list.push(service(m));
                }
            }
            list
        }
        None => p.models.iter().map(service).collect(),
    };
    list.retain(|m| (p.id != "claude" || !m.id.contains('/')) && !forbidden_model(&m.id, &m.name));
    list
}

/// `saved` as a new conversation can start with it now: its agent there
/// and on, a model it offers, and a level of the model's (the saved one,
/// else the model's own). `None` when it cannot.
fn default_choice(list: &[Provider], offered: impl Fn(&Provider) -> Vec<OfferedModel>, saved: &DefaultModel) -> Option<(String, String, Option<String>)> {
    let p = list.iter().find(|p| p.id == saved.provider && p.available())?;
    let model = offered(p).into_iter().find(|m| m.id == saved.model)?;
    let thinking = saved
        .thinking
        .clone()
        .filter(|t| model.levels.iter().any(|(id, _)| id == t))
        .or(model.default_level.clone())
        .or_else(|| model.levels.first().map(|(id, _)| id.clone()));
    Some((p.id.clone(), model.id, thinking))
}

pub(crate) fn favorite_models() -> Vec<String> {
    global::<FavoriteModels>().with(|f| f.0.clone())
}

pub(crate) fn toggle_favorite_model(key: &str) {
    global::<FavoriteModels>().update(|f| {
        if let Some(i) = f.0.iter().position(|k| k == key) {
            f.0.remove(i);
        } else {
            f.0.push(key.to_owned());
        }
    });
    save_prefs();
}

pub(crate) fn model_order(provider: &str) -> Vec<String> {
    global::<ProviderModelOrder>().with(|m| m.0.get(provider).cloned().unwrap_or_default())
}

pub(crate) fn set_model_order(provider: &str, order: Vec<String>) {
    global::<ProviderModelOrder>().update(|m| {
        if order.is_empty() {
            m.0.remove(provider);
        } else {
            m.0.insert(provider.to_owned(), order);
        }
    });
    save_prefs();
}

pub(crate) fn hidden_models(provider: &str) -> Vec<String> {
    global::<HiddenModels>().with(|m| m.0.get(provider).cloned().unwrap_or_default())
}

pub(crate) fn set_model_hidden(provider: &str, model: &str, hidden: bool) {
    global::<HiddenModels>().update(|m| {
        let entry = m.0.entry(provider.to_owned()).or_default();
        if hidden {
            if !entry.iter().any(|x| x == model) {
                entry.push(model.to_owned());
            }
        } else {
            entry.retain(|x| x != model);
        }
        if entry.is_empty() {
            m.0.remove(provider);
        }
    });
    save_prefs();
}

pub(crate) fn set_models_hidden(provider: &str, models: &[String], hidden: bool) {
    global::<HiddenModels>().update(|m| {
        let entry = m.0.entry(provider.to_owned()).or_default();
        if hidden {
            for model in models {
                if !entry.iter().any(|x| x == model) {
                    entry.push(model.clone());
                }
            }
        } else {
            entry.retain(|x| !models.iter().any(|model| model == x));
        }
        if entry.is_empty() {
            m.0.remove(provider);
        }
    });
    save_prefs();
}

/// Orders a provider's models: favorites first (when `group_favorites` is
/// true), then explicit `model_order` rank, then original relative order.
pub(crate) fn sort_provider_models<T>(
    items: &mut [T],
    id_of: impl Fn(&T) -> &str,
    is_favorite: impl Fn(&str) -> bool,
    model_order: &[String],
    group_favorites: bool,
) {
    let rank = |id: &str| model_order.iter().position(|x| x == id).unwrap_or(usize::MAX);
    items.sort_by_key(|item| {
        let id = id_of(item);
        let fav = if group_favorites && is_favorite(id) { 0u8 } else { 1u8 };
        (fav, rank(id))
    });
}

/// Groups a provider's models for the Settings list: favorites, then visible
/// non-favorites, then hidden non-favorites, each ordered by `model_order`
/// then original order.
pub(crate) fn group_provider_models<T>(
    items: &mut [T],
    id_of: impl Fn(&T) -> &str,
    is_favorite: impl Fn(&str) -> bool,
    is_hidden: impl Fn(&str) -> bool,
    model_order: &[String],
) {
    let rank = |id: &str| model_order.iter().position(|x| x == id).unwrap_or(usize::MAX);
    items.sort_by_key(|item| {
        let id = id_of(item);
        let group = if is_favorite(id) {
            0u8
        } else if !is_hidden(id) {
            1u8
        } else {
            2u8
        };
        (group, rank(id))
    });
}

pub(crate) fn is_collapsed(project_id: &str) -> bool {
    global::<Collapsed>().with(|c| c.0.iter().any(|id| id == project_id))
}

pub(crate) fn toggle_collapsed(project_id: &str) {
    // The groups reveal on their own (nsh/base's Collapsible, a clipped
    // height on a native spring), which a layout animation would fight.
    global::<Collapsed>().update(|c| {
        if let Some(i) = c.0.iter().position(|id| id == project_id) {
            c.0.remove(i);
        } else {
            c.0.push(project_id.to_owned());
        }
    });
    save_prefs();
}

/// Where each project's header sits in the sidebar's list, for drops.
#[derive(Clone, Default)]
struct ProjectTops(std::collections::HashMap<String, f32>);

pub(crate) fn set_project_row_top(project_id: &str, top: f32) {
    global::<ProjectTops>().update(|t| {
        t.0.insert(project_id.to_owned(), top);
    });
}

/// A project header let go `dy` points from where it was: it goes before
/// the first header below its new place.
pub(crate) fn drop_project(project_id: &str, dy: f32) {
    if dy.abs() < 4.0 {
        return;
    }
    let tops = global::<ProjectTops>().with_untracked(|t| t.0.clone());
    let Some(start) = tops.get(project_id).copied() else { return };
    let landed = start + dy;
    let others: Vec<String> = rows()
        .into_iter()
        .filter_map(|r| match r {
            Row::Project(p) if p.id != project_id => Some(p.id),
            _ => None,
        })
        .collect();
    let index = others.iter().filter(|id| tops.get(*id).is_some_and(|t| *t < landed)).count();
    move_project(project_id, index);
}

/// Moves a project to `index` among the projects, as dropped there.
pub(crate) fn move_project(project_id: &str, index: usize) {
    let mut ids: Vec<String> = rows()
        .into_iter()
        .filter_map(|r| match r {
            Row::Project(p) => Some(p.id),
            _ => None,
        })
        .collect();
    let Some(from) = ids.iter().position(|id| id == project_id) else { return };
    let id = ids.remove(from);
    ids.insert(index.min(ids.len()), id);
    animate_rows();
    global::<ProjectOrder>().set(ProjectOrder(ids));
    save_prefs();
}

/// One line of the sidebar.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Row {
    Section(String),
    Project(Project),
    Workspace(Workspace),
}

/// The sidebar: pinned workspaces, then projects (most recent activity
/// first) each with its workspaces (most recent first).
/// The sidebar's groups: the pinned workspaces (`project: None`), then
/// each project with its own, folded or not.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Group {
    pub(crate) project: Option<Project>,
    pub(crate) workspaces: Vec<Workspace>,
    /// The pinned group's conversations pinned on their own (a workspace's
    /// one of several), newest first; none in a project's group.
    pub(crate) conversations: Vec<Agent>,
}

impl Group {
    pub(crate) fn key(&self) -> String {
        self.project.as_ref().map_or_else(|| "pinned".into(), |p| p.id.clone())
    }
}

pub(crate) fn groups() -> Vec<Group> {
    let projects = projects();
    let workspaces = workspaces();

    let mut project_list = projects;
    for w in &workspaces {
        if !project_list.iter().any(|p| p.id == w.project_id) {
            project_list.push(Project {
                id: w.project_id.clone(),
                name: if w.project_name.is_empty() {
                    crate::daemon::model::folder_name(&w.project_root)
                } else {
                    w.project_name.clone()
                },
                root_path: w.project_root.clone(),
                kind: String::new(),
            });
        }
    }
    let activity = |p: &Project| {
        workspaces.iter().filter(|w| w.project_id == p.id).map(|w| w.activity_at.clone()).max().unwrap_or_default()
    };
    project_list.sort_by(|a, b| activity(b).cmp(&activity(a)).then_with(|| a.name.cmp(&b.name)));
    // The user's order, from dragging: projects it does not have yet (new
    // ones) come first, by activity, then the ordered ones.
    let order = global::<ProjectOrder>().with(|o| o.0.clone());
    project_list.sort_by_key(|p| order.iter().position(|id| *id == p.id).map_or((0, 0), |i| (1, i)));

    let mut groups = Vec::new();
    let pinned: Vec<Workspace> = workspaces.iter().filter(|w| w.pinned).cloned().collect();
    let shown: std::collections::HashSet<&str> = workspaces.iter().map(|w| w.id.as_str()).collect();
    let mut conversations: Vec<Agent> = global::<Agents>().with(|a| {
        a.0.iter()
            .filter(|a| is_pinned_conversation(a) && a.workspace_id.as_deref().is_some_and(|w| shown.contains(w)))
            .cloned()
            .collect()
    });
    conversations.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    if !pinned.is_empty() || !conversations.is_empty() {
        groups.push(Group { project: None, workspaces: pinned, conversations });
    }
    for p in project_list {
        let mut ws: Vec<Workspace> = workspaces.iter().filter(|w| w.project_id == p.id && !w.pinned).cloned().collect();
        ws.sort_by(|a, b| b.activity_at.cmp(&a.activity_at));
        groups.push(Group { project: Some(p), workspaces: ws, conversations: vec![] });
    }
    groups
}

/// The groups as one list of rows, folded projects without theirs.
pub(crate) fn rows() -> Vec<Row> {
    let collapsed = global::<Collapsed>().with(|c| c.0.clone());
    let mut rows = Vec::new();
    for g in groups() {
        let folded = collapsed.contains(&g.key());
        match g.project {
            None => rows.push(Row::Section("Pinned".into())),
            Some(p) => rows.push(Row::Project(p)),
        }
        if !folded {
            rows.extend(g.workspaces.into_iter().map(Row::Workspace));
        }
    }
    rows
}

pub(crate) fn item_count() -> usize {
    global::<Timeline>().with(|t| t.items.len())
}

pub(crate) fn item_at(index: usize) -> Option<Item> {
    global::<Timeline>().with(|t| t.items.get(index).cloned())
}

/// The conversation's rows as the list shows them: runs of tool calls
/// folded into one summary row each.
/// The list reads it through one memo, so it is worked out once per change
/// rather than once per row.
pub(crate) fn display_rows() -> Vec<crate::fold::Row> {
    global::<Timeline>().with(|t| {
        // The conversation's own agent, read without cloning it: this runs
        // on every streamed word.
        let running = t.agent_id.as_deref().is_some_and(|id| {
            global::<Agents>().with(|a| a.0.iter().any(|x| x.id == id && x.is_running()))
        });
        let live = running || settling(t.agent_id.as_deref(), running);
        let mut rows = crate::fold::fold_as(&t.items, live, &t.folds, tool_display());
        // The desktop says what the agent is at in the conversation itself,
        // at its end (Claude Code's); the phone over its composer.
        if running && !crate::ui::kit::MOBILE {
            rows.push(crate::fold::Row::Live);
        }
        rows
    })
}

/// How long a turn seen to end stays as it was before it folds.
const SETTLE_FOR: std::time::Duration = std::time::Duration::from_millis(700);

thread_local! {
    /// The conversation last folded, whether its agent was running, and
    /// until when a turn that just ended stays unfolded.
    static SETTLE: std::cell::RefCell<(Option<String>, bool, Option<std::time::Instant>)> =
        const { std::cell::RefCell::new((None, false, None)) };
}

/// A turn ended now: wakes the rows once it has settled.
#[derive(Clone, Default, PartialEq)]
struct Settled(u64);

/// Whether the turn of `agent`, which has just ended, stays a moment as it
/// was while it ran (its steps, before its cards), so the eye sees it fold:
/// then the rows glide to their places (`animate_rows`).
fn settling(agent: Option<&str>, running: bool) -> bool {
    global::<Settled>().with(|_| ());
    let agent = agent.map(str::to_owned);
    SETTLE.with_borrow_mut(|(seen, was, until)| {
        if *seen != agent {
            *until = None;
        } else if *was && !running {
            *until = Some(std::time::Instant::now() + SETTLE_FOR);
            set_timeout(SETTLE_FOR, || {
                SETTLE.with_borrow_mut(|(.., until)| *until = None);
                animate_rows();
                global::<Settled>().update(|s| s.0 += 1);
            });
        } else if running {
            *until = None;
        }
        *seen = agent;
        *was = running;
        until.is_some_and(|u| std::time::Instant::now() < u)
    })
}

/// The list's keys for `rows`: the agent's id with each row's own.
pub(crate) fn row_keys(rows: &[crate::fold::Row]) -> Vec<String> {
    let agent = global::<Timeline>().with(|t| t.agent_id.clone().unwrap_or_default());
    rows.iter().map(|r| format!("{agent}:{}", r.key())).collect()
}

/// What a group's calls did, for its summary row.
pub(crate) fn group_summary(start: usize, end: usize) -> crate::fold::Summary {
    global::<Timeline>().with(|t| crate::fold::summarize(t.items.get(start..end).unwrap_or_default()))
}

/// A done turn's work (`start..end`) for its line, with how long the turn
/// took: from the user's message to its reply.
pub(crate) fn work_tally(start: usize, end: usize) -> (crate::fold::Tally, Option<u64>) {
    global::<Timeline>().with(|t| {
        let tally = crate::fold::tally(t.items.get(start..end).unwrap_or_default());
        let at = |i: Option<usize>| match i.and_then(|i| t.items.get(i)) {
            Some(Item::User { at, .. } | Item::Assistant { at, .. }) => at.as_deref().and_then(crate::usage::parse::rfc3339),
            _ => None,
        };
        let took = match (at(start.checked_sub(1)), at(Some(end))) {
            (Some(from), Some(to)) if to >= from => Some((to - from) as u64),
            _ => None,
        };
        (tally, took)
    })
}

/// What a turn's work (`start..end`) did, by kind of call, and the lines
/// its edits added and took out.
pub(crate) fn work_summary(start: usize, end: usize) -> (crate::fold::Summary, usize, usize) {
    global::<Timeline>().with(|t| {
        let run = t.items.get(start..end).unwrap_or_default();
        let (added, removed) = crate::fold::changes(run).iter().fold((0, 0), |(a, r), c| (a + c.added, r + c.removed));
        (crate::fold::summarize(run), added, removed)
    })
}

/// What the turn that the reply at `reply` ends took, for under it: how
/// long ("47 秒") and how many calls ("6 步"); nothing for a reply alone.
pub(crate) fn turn_stats(reply: usize) -> String {
    let start = global::<Timeline>().with(|t| (0..reply).rev().find(|&i| matches!(t.items.get(i), Some(Item::User { .. }))).map_or(0, |i| i + 1));
    let (tally, took) = work_tally(start, reply);
    let zh = crate::i18n::is_zh();
    let mut parts = Vec::new();
    if let Some(secs) = took.filter(|s| *s > 0) {
        parts.push(match (secs, zh) {
            (s, true) if s < 60 => format!("{s} 秒"),
            (s, true) => format!("{} 分 {} 秒", s / 60, s % 60),
            (s, false) if s < 60 => format!("{s}s"),
            (s, false) => format!("{}m {:02}s", s / 60, s % 60),
        });
    }
    if tally.calls > 0 {
        parts.push(if zh { format!("{} 步", tally.calls) } else if tally.calls == 1 { "1 step".to_owned() } else { format!("{} steps", tally.calls) });
    }
    parts.join(" · ")
}

/// The files a turn (`start..end`) changed, less those it made for the
/// user (`fold::work_changes`).
pub(crate) fn turn_changes(start: usize, end: usize) -> Vec<crate::fold::FileChange> {
    global::<Timeline>().with(|t| crate::fold::work_changes(t.items.get(start..end).unwrap_or_default()))
}

/// The files a turn (`start..end`) made for the user, each a path to open:
/// one it named relative to the conversation's folder, under it.
pub(crate) fn turn_made(start: usize, end: usize) -> Vec<String> {
    let cwd = selected_agent().map(|a| a.cwd).unwrap_or_default();
    let made = global::<Timeline>().with(|t| crate::fold::made(t.items.get(start..end).unwrap_or_default()));
    made.into_iter()
        .map(|p| if p.starts_with('/') || p.starts_with("~/") || cwd.is_empty() { p } else { format!("{}/{p}", cwd.trim_end_matches('/')) })
        .collect()
}

/// Opens or folds a group of tool calls.
/// The conversation's list scrolled: its offset from the top, the
/// content's height and its own. Keeps how far it is from its end, and
/// whether it is more than a screen from either end (the buttons that go
/// there show then).
pub(crate) fn set_timeline_scroll(offset: f32, content: f32, height: f32) {
    let from_end = content - offset - height;
    TIMELINE_FROM_END.with(|d| d.set(from_end));
    TIMELINE_HEIGHT.with(|h| h.set(height));
    if content > height + 1.0 && TIMELINE_FILLING.with(|f| f.replace(false)) {
        set_timeout(std::time::Duration::ZERO, timeline_to_end_now);
    }
    fill_timeline();
    // The content grew or shrank (a reply streaming, a group opened, a
    // page measured): the scroll that comes with it, and for a moment
    // after, is the list's own, not the user's.
    let now = std::time::Instant::now();
    let own = TIMELINE_CONTENT.with(|c| {
        let (last, changed) = c.get();
        if (content - last).abs() > 0.5 {
            c.set((content, Some(now)));
            return true;
        }
        changed.is_some_and(|at| now.duration_since(at) < std::time::Duration::from_millis(400))
    });
    // Scrolling now (not the list settling as it opens, nor following its
    // content): the jumps show until it has been still a moment.
    let settling = TIMELINE_OPENED.with(|o| o.get().is_some_and(|at| at.elapsed() < std::time::Duration::from_millis(1200)));
    if !settling && !own {
        timeline_scrolled_by_user();
    }
    // Shown past a screen from an end, hidden within 0.7 of one: no
    // flicker at the edge as the content moves.
    let before = global::<TimelineEnds>().with_untracked(|e| *e);
    let past = |was: bool, distance: f32| if was { distance > height * 0.7 } else { distance > height };
    let ends = TimelineEnds { away_from_start: past(before.away_from_start, offset) || jumping_start(), away_from_end: past(before.away_from_end, from_end) };
    if global::<TimelineEnds>().with_untracked(|e| *e != ends) {
        global::<TimelineEnds>().set(ends);
    }
}

/// The user scrolls the conversation (a scroll of theirs, or a drag
/// started): the jumps show until it has been still a moment.
pub(crate) fn timeline_scrolled_by_user() {
    let n = TIMELINE_SCROLLS.with(|c| {
        c.set(c.get() + 1);
        c.get()
    });
    if !global::<TimelineScrolling>().with_untracked(|s| s.0) {
        global::<TimelineScrolling>().set(TimelineScrolling(true));
    }
    set_timeout(std::time::Duration::from_millis(1500), move || {
        if TIMELINE_SCROLLS.with(std::cell::Cell::get) == n {
            global::<TimelineScrolling>().set(TimelineScrolling(false));
        }
    });
}

/// How far the conversation's list is from its ends: more than a screen.
#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) struct TimelineEnds {
    pub(crate) away_from_start: bool,
    pub(crate) away_from_end: bool,
}

pub(crate) fn timeline_ends() -> TimelineEnds {
    global::<TimelineEnds>().get()
}

/// The conversation's list is being scrolled, or was a moment ago.
#[derive(Clone, Copy, Default, PartialEq)]
struct TimelineScrolling(bool);

pub(crate) fn timeline_scrolling() -> bool {
    global::<TimelineScrolling>().with(|s| s.0)
}

/// Going to the conversation's start: each earlier page, as it comes, is
/// gone to as well, until there is none.
#[derive(Clone, Copy, Default)]
struct JumpingStart(bool);

fn jumping_start() -> bool {
    global::<JumpingStart>().with_untracked(|j| j.0)
}

/// Goes to the start of the conversation: its first message, the earlier
/// pages loaded on the way.
pub(crate) fn jump_timeline_start() {
    TIMELINE_LIST.with_borrow(|l| {
        if let Some(list) = l {
            list.scroll_to_index(0, nsh_core::geometry::Percentage(0.0), px(0.0), true);
        }
    });
    let more = global::<Timeline>().with_untracked(|t| t.older.is_some());
    global::<JumpingStart>().set(JumpingStart(more));
    if more {
        load_older();
    }
}

/// An earlier page came while going to the start: to its first row too,
/// and on to the next page while there is one.
fn go_on_to_start() {
    if !jumping_start() {
        return;
    }
    set_timeout(std::time::Duration::from_millis(60), || {
        TIMELINE_LIST.with_borrow(|l| {
            if let Some(list) = l {
                list.scroll_to_index(0, nsh_core::geometry::Percentage(0.0), px(0.0), false);
            }
        });
        let more = global::<Timeline>().with_untracked(|t| t.older.is_some());
        global::<JumpingStart>().set(JumpingStart(more));
        if more {
            load_older();
        }
    });
}

/// Goes to the end of the conversation.
pub(crate) fn jump_timeline_end() {
    global::<JumpingStart>().set(JumpingStart(false));
    scroll_timeline_end_after(&[0], true);
}

pub(crate) fn set_group_open(id: &str, open: bool) {
    global::<Timeline>().update(|t| {
        t.folds.insert(id.to_owned(), open);
    });
    // Only at the end: further up the calls open downwards under the summary,
    // which stays where it was pressed, and moving it then is a jump (on
    // the phone, where the calls are most of a screen, a bounce).
    let at_end = TIMELINE_FROM_END.with(std::cell::Cell::get) <= crate::ui::shared::timeline::FOLLOW_END;
    if open && at_end {
        // At the end of the conversation the list keeps its end in place,
        // so the calls push the summary up out of view: bring it back near
        // the top once they are laid out, where it folds them again.
        let id = id.to_owned();
        set_timeout(std::time::Duration::from_millis(60), move || {
            let row = untracked(display_rows).iter().position(|r| matches!(r, crate::fold::Row::Group(g) | crate::fold::Row::Work(g) if g.id == id));
            if let Some(row) = row {
                TIMELINE_LIST.with_borrow(|l| {
                    if let Some(list) = l {
                        // At once on the phone: the list has just moved
                        // to keep its end, and a glide back after that
                        // reads as a bounce.
                        list.scroll_to_index(row as u32, nsh_core::geometry::Percentage(0.1), px(0.0), !crate::ui::kit::MOBILE);
                    }
                });
            }
        });
    }
}

/// Asks the host's Sophon for the pictures of the user messages among
/// `items` that name one and have none here (sent from another device).
/// Each once per conversation opening; a host without them says nothing.
fn ask_pictures(items: &[Item], agent_id: Option<&str>) {
    // The conversation's folder: where the host reads the agent's record.
    let cwd = agent_id.and_then(agent).map(|a| a.cwd).unwrap_or_default();
    for item in items {
        let Item::User { text, message_id, images, .. } = item else { continue };
        if images.is_empty() && crate::sent_pictures::names_a_picture(text) {
            send(Command::AskPictures { message_id: message_id.clone().unwrap_or_default(), text: text.clone(), cwd: cwd.clone() });
        }
    }
}

pub(crate) fn timeline_loaded() -> bool {
    global::<Timeline>().with(|t| t.loaded)
}

/// Whether the open conversation shows this device's copy still, the host
/// not having said yet what came since.
/// The page shown does not fill the view (a turn of tool calls folds to a
/// row or two, and there is nothing to scroll to the start by): the pages
/// before it come at once, one by one until it does, and then the list is
/// at its end again. Asked as the list measures itself, and a moment
/// after its rows or pages change.
pub(crate) fn fill_timeline() {
    let (content, height) = (TIMELINE_CONTENT.with(|c| c.get().0), TIMELINE_HEIGHT.with(std::cell::Cell::get));
    if height <= 0.0 || content > height + 1.0 {
        return;
    }
    if global::<Timeline>().with_untracked(|t| t.older.is_some() && !t.loading_older && !t.syncing) {
        TIMELINE_FILLING.with(|f| f.set(true));
        load_older();
    }
}

/// Whether the conversation shown has earlier pages, and is settled with
/// its host (read in an effect: a page coming asks [`fill_timeline`]).
pub(crate) fn timeline_pages() -> (bool, bool, bool) {
    global::<Timeline>().with(|t| (t.older.is_some(), t.loading_older, t.syncing))
}

pub(crate) fn timeline_syncing() -> bool {
    global::<Timeline>().with(|t| t.syncing)
}

pub(crate) fn loading_older() -> bool {
    global::<Timeline>().with(|t| t.loading_older)
}

pub(crate) fn load_older() {
    let (agent_id, cursor) = global::<Timeline>().with_untracked(|t| (t.agent_id.clone(), t.older.clone()));
    let (Some(agent_id), Some(cursor)) = (agent_id, cursor) else { return };
    if loading_older() {
        return;
    }
    global::<Timeline>().update(|t| t.loading_older = true);
    send(Command::LoadOlder { agent_id, cursor });
}

/// Images waiting to go with the next message, per composer (an agent's
/// id, or "" for the new-agent form). Each is a chip in the composer's
/// text, which names it by `id`; the bytes stay here, out of the document.
#[derive(Clone, Default)]
struct PendingImages(HashMap<String, Vec<PendingImage>>);

#[derive(Clone, Debug, PartialEq)]
struct PendingImage {
    id: String,
    image: ImageInput,
    /// Its chip was deleted. Kept (not sent) rather than dropped, so an
    /// undo that brings the chip back finds the image again.
    detached: bool,
}

fn image_key() -> String {
    match (screen(), tab()) {
        (Screen::Workspace(_), Tab::Agent(id)) => id,
        _ => String::new(),
    }
}

pub(crate) fn pending_images() -> Vec<ImageInput> {
    let key = image_key();
    global::<PendingImages>()
        .with(|p| p.0.get(&key).map(|l| l.iter().filter(|i| !i.detached).map(|i| i.image.clone()).collect()).unwrap_or_default())
}

/// Adds an image to this composer's message: the id its chip names it by.
pub(crate) fn add_image(image: ImageInput) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let key = image_key();
    global::<PendingImages>()
        .update(|p| p.0.entry(key).or_default().push(PendingImage { id: id.clone(), image, detached: false }));
    id
}

/// The image a chip names, in whichever composer it waits.
pub(crate) fn pending_image(id: &str) -> Option<ImageInput> {
    global::<PendingImages>().with(|p| p.0.values().flatten().find(|i| i.id == id).map(|i| i.image.clone()))
}

/// A file going with the next message: uploading to the host until
/// `attachment` (what names it in the message) arrives.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PendingFile {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) mime: String,
    pub(crate) size: usize,
    attachment: Option<serde_json::Value>,
    /// Its chip was deleted (see [`PendingImage::detached`]).
    detached: bool,
}

impl PendingFile {
    pub(crate) fn uploading(&self) -> bool {
        self.attachment.is_none()
    }
}

#[derive(Clone, Default)]
struct PendingFiles(HashMap<String, Vec<PendingFile>>);

/// The largest file the host takes.
const FILE_MAX_BYTES: usize = 50 * 1024 * 1024;

pub(crate) fn pending_files() -> Vec<PendingFile> {
    let key = image_key();
    global::<PendingFiles>().with(|p| p.0.get(&key).map(|l| l.iter().filter(|f| !f.detached).cloned().collect()).unwrap_or_default())
}

/// The file a chip names, in whichever composer it waits.
pub(crate) fn pending_file(id: &str) -> Option<PendingFile> {
    global::<PendingFiles>().with(|p| p.0.values().flatten().find(|f| f.id == id).cloned())
}

/// Starts uploading `bytes` to the host; the file's chip shows it
/// meanwhile and it goes with the message once it is there. The id its
/// chip names it by; none when it is too large.
pub(crate) fn attach_file(name: String, mime: String, bytes: Vec<u8>) -> Option<String> {
    if bytes.len() > FILE_MAX_BYTES {
        notify(tf("“{}” is over 50 MB", &[&name]));
        return None;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let key = image_key();
    let file = PendingFile { id: id.clone(), name: name.clone(), mime: mime.clone(), size: bytes.len(), attachment: None, detached: false };
    global::<PendingFiles>().update(|p| p.0.entry(key).or_default().push(file));
    send(Command::Upload { id: id.clone(), name, mime, bytes });
    Some(id)
}

/// This composer's attachments still to send (not detached), images then
/// files.
pub(crate) fn pending_attachment_ids() -> Vec<String> {
    let key = image_key();
    let mut ids: Vec<String> = global::<PendingImages>()
        .with_untracked(|p| p.0.get(&key).map(|l| l.iter().filter(|i| !i.detached).map(|i| i.id.clone()).collect()).unwrap_or_default());
    global::<PendingFiles>()
        .with_untracked(|p| ids.extend(p.0.get(&key).into_iter().flatten().filter(|f| !f.detached).map(|f| f.id.clone())));
    ids
}

/// Every image and file id that waits in a composer, sent or not yet
/// (tracked: the composer drops chips whose attachment went away, as one
/// that failed to upload or was just sent).
pub(crate) fn known_attachments() -> std::collections::HashSet<String> {
    let mut ids: std::collections::HashSet<String> =
        global::<PendingImages>().with(|p| p.0.values().flatten().map(|i| i.id.clone()).collect());
    global::<PendingFiles>().with(|p| ids.extend(p.0.values().flatten().map(|f| f.id.clone())));
    ids
}

/// Makes this composer's attachments those its chips name (`ids`, in the
/// text's order): one whose chip is gone is detached and not sent, one
/// whose chip came back (undo) attached again, and the message carries
/// them in the chips' order. Writes only when something changed, as it
/// runs on every edit.
pub(crate) fn sync_attachments(ids: &[String]) {
    let key = image_key();
    let images = global::<PendingImages>()
        .with_untracked(|p| p.0.get(&key).map(|l| l.iter().map(|i| (i.id.clone(), i.detached)).collect::<Vec<_>>()));
    if let Some(order) = images.and_then(|now| arrangement(&now, ids)) {
        global::<PendingImages>().update(|p| {
            if let Some(list) = p.0.get_mut(&key) {
                let mut old: Vec<Option<PendingImage>> = std::mem::take(list).into_iter().map(Some).collect();
                for (i, detached) in order {
                    if let Some(mut item) = old.get_mut(i).and_then(Option::take) {
                        item.detached = detached;
                        list.push(item);
                    }
                }
            }
        });
    }
    let files = global::<PendingFiles>()
        .with_untracked(|p| p.0.get(&key).map(|l| l.iter().map(|f| (f.id.clone(), f.detached)).collect::<Vec<_>>()));
    if let Some(order) = files.and_then(|now| arrangement(&now, ids)) {
        global::<PendingFiles>().update(|p| {
            if let Some(list) = p.0.get_mut(&key) {
                let mut old: Vec<Option<PendingFile>> = std::mem::take(list).into_iter().map(Some).collect();
                for (i, detached) in order {
                    if let Some(mut item) = old.get_mut(i).and_then(Option::take) {
                        item.detached = detached;
                        list.push(item);
                    }
                }
            }
        });
    }
}

/// How a list of `(id, detached)` should be arranged for chips `ids`: each
/// item's index and whether it is detached, the chips' first in their
/// order, then the detached in theirs; `None` when it already is.
fn arrangement(now: &[(String, bool)], ids: &[String]) -> Option<Vec<(usize, bool)>> {
    let rank = |id: &String| ids.iter().position(|x| x == id);
    let mut order: Vec<usize> = (0..now.len()).collect();
    order.sort_by_key(|&i| match rank(&now[i].0) {
        Some(r) => (0, r),
        None => (1, i),
    });
    let next: Vec<(usize, bool)> = order.into_iter().map(|i| (i, rank(&now[i].0).is_none())).collect();
    let same = next.iter().enumerate().all(|(n, &(i, detached))| n == i && now[i].1 == detached);
    (!same).then_some(next)
}

/// Files on their way here, by request id: their path in the workspace.
#[derive(Clone, Default)]
struct Downloads(HashMap<String, (String, bool)>);

/// Saves the workspace's file `path` on this device, whatever its size or
/// kind: on the Mac where the save panel says, on the phone in Sophon's
/// folder of the Files app.
/// How tall the phone's foot is over the end of the conversation: what
/// floats there (the queue, the pet, the capsule, a permission, the
/// composer), as laid out. The conversation leaves that much room at its
/// end, so nothing floats over its last words.
#[derive(Clone, PartialEq)]
struct FloatingFoot(f32);

impl Default for FloatingFoot {
    fn default() -> Self {
        Self(200.0)
    }
}

pub(crate) fn floating_foot() -> f32 {
    global::<FloatingFoot>().with(|f| f.0)
}

pub(crate) fn set_floating_foot(height: f32) {
    if global::<FloatingFoot>().with_untracked(|f| (f.0 - height).abs() > 0.5) {
        global::<FloatingFoot>().set(FloatingFoot(height));
    }
}

/// `path` as the workspace's files are named, under its folder: a path the
/// agent gave whole (`/Users/…/budget/out/a.pdf`) as `out/a.pdf`. The
/// computer serves the files under that folder only.
pub(crate) fn workspace_path(path: &str) -> String {
    let path = path.strip_prefix("file://").unwrap_or(path);
    match tree_cwd() {
        Some(cwd) if !cwd.is_empty() => path.strip_prefix(&format!("{}/", cwd.trim_end_matches('/'))).unwrap_or(path).to_owned(),
        _ => path.to_owned(),
    }
}

/// Shows the workspace's file `path` (whole, or under its folder) in the
/// phone's sheet, fetched from the computer: nothing kept on the phone
/// unless downloaded.
pub(crate) fn open_file_sheet(path: &str) {
    let path = workspace_path(path);
    // Text is read as the file page reads it; the rest fetched whole for
    // its preview as it shows.
    if crate::ui::shared::preview::kind_of(&path).is_none() {
        load_file(&path);
    }
    open_modal(Modal::FileSheet { path });
}

pub(crate) fn download_file(path: &str) {
    let Some(cwd) = tree_cwd() else { return };
    if downloading(path) {
        return;
    }
    let id = uuid::Uuid::new_v4().to_string();
    global::<Downloads>().update(|d| {
        d.0.insert(id.clone(), (path.to_owned(), false));
    });
    notify(tf("Downloading “{}”…", &[file_name(path)]));
    send(Command::Download { id, cwd, path: path.to_owned() });
}

/// Whether `path` is on its way here.
pub(crate) fn downloading(path: &str) -> bool {
    global::<Downloads>().with(|d| d.0.values().any(|(p, preview)| p == path && !preview))
}

/// A file's bytes for its preview (a PDF, an image, a video): on their
/// way, here, or why not.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Preview {
    Loading,
    Ready(std::rc::Rc<Vec<u8>>),
    Failed(String),
    TooLarge,
}

#[derive(Clone, Default)]
struct Previews(HashMap<String, Preview>);

/// The largest file previewed; a larger one downloads.
pub(crate) const PREVIEW_MAX_BYTES: u64 = 100 * 1024 * 1024;

/// The open workspace's file `path` for its preview, fetched whole (the
/// read a text file takes stops at 2 MB) the first time it is asked for.
pub(crate) fn preview(path: &str) -> Preview {
    if let Some(p) = global::<Previews>().with(|p| p.0.get(path).cloned()) {
        return p;
    }
    let state = match (tree_cwd(), entry_size(path)) {
        (None, _) => Preview::Failed(t("No workspace is open").into()),
        (_, Some(size)) if size > PREVIEW_MAX_BYTES => Preview::TooLarge,
        (Some(cwd), _) => {
            let id = uuid::Uuid::new_v4().to_string();
            untracked(|| global::<Downloads>().update(|d| {
                d.0.insert(id.clone(), (path.to_owned(), true));
            }));
            send(Command::Download { id, cwd, path: path.to_owned() });
            Preview::Loading
        }
    };
    untracked(|| global::<Previews>().update(|p| {
        p.0.insert(path.to_owned(), state.clone());
    }));
    state
}

/// The size of the workspace's file `path` as its folder's listing gave it.
fn entry_size(path: &str) -> Option<u64> {
    let dir = path.rsplit_once('/').map(|(d, _)| d).unwrap_or(ROOT);
    global::<FileTree>().with_untracked(|t| {
        t.dirs.get(dir).and_then(|entries| entries.iter().find(|e| e.path == path)).map(|e| e.size)
    })
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn downloaded(id: String, result: Result<Vec<u8>, String>) {
    let mut entry = None;
    global::<Downloads>().update(|d| entry = d.0.remove(&id));
    let Some((path, for_preview)) = entry else { return };
    if for_preview {
        let state = match result {
            Ok(bytes) if bytes.len() as u64 > PREVIEW_MAX_BYTES => Preview::TooLarge,
            Ok(bytes) => Preview::Ready(std::rc::Rc::new(bytes)),
            Err(e) => Preview::Failed(e),
        };
        global::<Previews>().update(|p| {
            p.0.insert(path, state);
        });
        return;
    }
    let name = file_name(&path).to_owned();
    match result {
        Ok(bytes) => save_download(name, bytes),
        Err(e) => notify(tf("Could not download “{}”: {}", &[&name, &e])),
    }
}

/// The phone: into the app's Documents, which the Files app shows as
/// Sophon's folder (`UIFileSharingEnabled`), under a name not taken there.
#[cfg(target_os = "ios")]
fn save_download(name: String, bytes: Vec<u8>) {
    let dir = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_default().join("Documents");
    save_download_in(&dir, name, &bytes, "Saved “{}” to Files › Sophon");
}

/// An Android phone: into the shared Downloads folder.
#[cfg(target_os = "android")]
fn save_download(name: String, bytes: Vec<u8>) {
    save_download_in(&crate::platform::android::downloads_dir(), name, &bytes, "Saved “{}” to Downloads");
}

/// Writes a download into `dir` under a name not taken there, and says so
/// with `saved` (its `{}` is the name).
#[cfg(any(target_os = "ios", target_os = "android"))]
fn save_download_in(dir: &std::path::Path, name: String, bytes: &[u8], saved: &'static str) {
    let target = free_path(dir, &name);
    match std::fs::create_dir_all(dir).and_then(|_| std::fs::write(&target, bytes)) {
        Ok(()) => notify(tf(saved, &[&target.file_name().and_then(|n| n.to_str()).unwrap_or(&name)])),
        Err(e) => notify(tf("Could not download “{}”: {}", &[&name, &e.to_string()])),
    }
}

/// The desktop: where the save panel says.
#[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
fn save_download(name: String, bytes: Vec<u8>) {
    spawn_detached(async move {
        let dialog = nsh_core::file_dialog::SaveDialog::new().file_name(name.clone());
        match pick_save_path(dialog).await {
            Ok(Some(target)) => match std::fs::write(&target, &bytes) {
                Ok(()) => notify(tf("Saved “{}”", &[target.file_name().and_then(|n| n.to_str()).unwrap_or(&name)])),
                Err(e) => notify(tf("Could not download “{}”: {}", &[&name, &e.to_string()])),
            },
            Ok(None) => {}
            Err(e) => notify(tf("Could not download “{}”: {}", &[&name, &e])),
        }
    });
}

#[cfg(target_arch = "wasm32")]
fn save_download(name: String, _bytes: Vec<u8>) {
    notify(tf("Could not download “{}”: {}", &[&name, "not in the browser yet"]));
}

/// `dir/name`, or `dir/name (2).ext`, ... when taken.
#[cfg(any(target_os = "ios", target_os = "android"))]
fn free_path(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    (1..)
        .map(|n| if n == 1 { dir.join(name) } else { dir.join(format!("{stem} ({n}){ext}")) })
        .find(|p| !p.exists())
        .expect("a free name")
}

fn uploaded(id: String, result: Result<serde_json::Value, String>) {
    global::<PendingFiles>().update(|p| {
        for list in p.0.values_mut() {
            if let Some(i) = list.iter().position(|f| f.id == id) {
                match &result {
                    Ok(att) => list[i].attachment = Some(att.clone()),
                    Err(e) => {
                        let f = list.remove(i);
                        if !f.detached {
                            notify(tf("Could not upload “{}”: {}", &[&f.name, e]));
                        }
                    }
                }
                return;
            }
        }
    });
}

/// Whether a file of this composer is still on its way to the host.
pub(crate) fn uploading() -> bool {
    pending_files().iter().any(PendingFile::uploading)
}

/// This composer's files, in their chips' order; the detached ones go.
fn take_files() -> Vec<serde_json::Value> {
    let key = image_key();
    let mut out = vec![];
    global::<PendingFiles>().update(|p| out = p.0.remove(&key).unwrap_or_default());
    out.into_iter().filter(|f| !f.detached).filter_map(|f| f.attachment).collect()
}

/// This composer's images, in their chips' order; the detached ones go.
fn take_images() -> Vec<ImageInput> {
    let key = image_key();
    let mut out = vec![];
    global::<PendingImages>().update(|p| out = p.0.remove(&key).unwrap_or_default());
    out.into_iter().filter(|i| !i.detached).map(|i| i.image).collect()
}

/// A saved remote daemon.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct HostProfile {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) url: String,
    pub(crate) password: Option<String>,
}

impl HostProfile {
    /// What the host is called: its name, or, while it has none of its own
    /// (an address pasted with no name; earlier versions stored the address
    /// as the name, a pairing link's keys and token included), the address's
    /// host, never the link.
    pub(crate) fn label(&self) -> String {
        if !self.name.trim().is_empty() && !is_address(&self.name) {
            return self.name.trim().to_owned();
        }
        address_label(&self.url)
    }

    /// Whether the host has a name of its own.
    pub(crate) fn named(&self) -> bool {
        !self.name.trim().is_empty() && !is_address(&self.name)
    }
}

/// A pasted address rather than a name.
fn is_address(text: &str) -> bool {
    let t = text.trim();
    t.contains("://") || t.contains("#offer=") || t.contains("token=")
}

/// A short label for a daemon's address: a pairing link's LAN address (no
/// port), an URL's host, else "Remote host" (a link through the relay only).
fn address_label(url: &str) -> String {
    let url = url.trim();
    if let Some(query) = url.strip_prefix("sophon://pair?") {
        if let Some(lan) = query.split('&').find_map(|kv| kv.strip_prefix("lan=")) {
            let host = lan.rsplit_once(':').map(|(h, _)| h).unwrap_or(lan);
            if !host.is_empty() {
                return host.to_owned();
            }
        }
        return t("Remote host").to_owned();
    }
    if url.contains("#offer=") {
        return t("Remote host").to_owned();
    }
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let host = host.rsplit_once(':').filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit())).map(|(h, _)| h).unwrap_or(host);
    if host.is_empty() { t("Remote host").to_owned() } else { host.to_owned() }
}

/// Renames saved host `id`.
pub(crate) fn rename_host(id: &str, name: &str) {
    let name = name.trim();
    if name.is_empty() {
        return;
    }
    global::<Hosts>().update(|h| {
        if let Some(p) = h.list.iter_mut().find(|p| p.id == id) {
            p.name = name.to_owned();
        }
    });
    save_hosts();
}

#[derive(Clone, Default)]
struct Hosts {
    list: Vec<HostProfile>,
    /// The host in use; `None` is this machine's daemon.
    current: Option<String>,
}

/// The pairing link of the daemon in use, and a QR code of it (SVG).
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Pairing {
    pub(crate) loaded: bool,
    pub(crate) url: Option<String>,
    /// Sophon's link: `sophon://pair?lan=…#offer=…`.
    pub(crate) sophon_url: Option<String>,
    pub(crate) qr_svg: Option<String>,
    pub(crate) relay_enabled: bool,
    pub(crate) error: Option<String>,
}

/// Starts the LAN bridge (desktops), so paired phones on this network skip
/// the relay, and phones nearby can ask to pair.
pub(crate) fn start_bridge() {
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !local_service() || STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    match crate::daemon::bridge::start() {
        Some((_, events)) => crate::lan::watch_bridge(events),
        None => log::warn!("the LAN bridge could not start; phones pair through the relay only"),
    }
}

/// The link a phone pairs with: the LAN bridge (at its addresses now) and
/// its place at the relay, Sophon's own (a device away from home reaches
/// the bridge, which sees and can cut it off), else the daemon's.
pub(crate) fn pairing_link(daemon_relay: Option<&str>) -> Option<String> {
    #[cfg(not(target_arch = "wasm32"))]
    let own = crate::daemon::bridge::relay_offer();
    #[cfg(target_arch = "wasm32")]
    let own: Option<String> = None;
    let relay_link = own.as_deref().or(daemon_relay);
    // The space in use: its own token, and its name for the device to show.
    let space = current_host().filter(|h| crate::spaces::home_of(&h.url).is_some());
    #[cfg(not(target_arch = "wasm32"))]
    let lan = {
        let home = space.as_ref().and_then(|h| crate::spaces::home_of(&h.url)).map(|h| h.to_string_lossy().into_owned());
        crate::daemon::bridge::info_for(home.as_deref())
    };
    #[cfg(not(target_arch = "wasm32"))]
    let p2p = lan.as_ref().and_then(|b| b.p2p.clone().map(|id| (id, b.p2p_relay.clone())));
    #[cfg(not(target_arch = "wasm32"))]
    let lan = lan.map(|b| (b.addr, b.key, b.token));
    #[cfg(target_arch = "wasm32")]
    let (lan, p2p): (Option<(String, [u8; 32], String)>, Option<(String, Option<String>)>) = (None, None);
    if lan.is_none() && relay_link.is_none() {
        return None;
    }
    let name = space.map(|h| format!("{} · {}", crate::lan::device_name(), h.label()));
    Some(crate::daemon::relay::PairingLink::format_named(
        lan.as_ref().map(|(a, k, t)| (a.as_str(), k, t.as_str())),
        relay_link,
        name.as_deref(),
        p2p.as_ref().map(|(id, relay)| (id.as_str(), relay.as_deref())),
    ))
}

pub(crate) fn bridge_addr() -> Option<String> {
    #[cfg(not(target_arch = "wasm32"))]
    return crate::daemon::bridge::info().map(|b| b.addr);
    #[cfg(target_arch = "wasm32")]
    None
}

/// Runs `future` owned by nothing, so it outlives what started it: a
/// dialog opened from a menu row must still answer once the menu closes
/// (or its list redraws), which disposes the row and every task under it.
pub(crate) fn spawn_detached(future: impl std::future::Future<Output = ()> + 'static) {
    Owner::detached().run(|| {
        spawn(future);
    });
}

/// Answers `sophon://` links: pairs from a scanned `sophon://pair…` link
/// (the system camera opens it), and opens a draft from a
/// `sophon://prompt…` one. One loop takes every link, so no other listener
/// can swallow one.
pub(crate) fn watch_pairing_links() {
    spawn(async move {
        loop {
            let url = next_url_scheme_open().await;
            if let Some(link) = crate::prompt_link::PromptLink::parse(&url) {
                open_prompt_link(link);
            } else if crate::daemon::relay::PairingLink::parse(&url).is_some() {
                if hosts().iter().any(|h| h.url == url) {
                    if let Some(h) = hosts().into_iter().find(|h| h.url == url) {
                        switch_host(Some(h.id));
                    }
                } else {
                    add_host("Paired Mac", &url, "");
                }
                notify(t("Paired").into());
            }
        }
    });
}

/// A prompt link's text waiting for the next new draft, and a link waiting
/// for the host's workspaces and providers (a link can launch the app).
#[derive(Clone, Default)]
struct PromptLinks {
    /// Taken by the next fresh form ([`reset_form`]).
    text: Option<String>,
    waiting: Option<crate::prompt_link::PromptLink>,
    workspaces_known: bool,
    providers_known: bool,
}

/// Opens `link` as a new draft: in its workspace when this host has it,
/// else the open one, else Home's new chat. It only fills the composer;
/// the user reads it and sends it.
fn open_prompt_link(link: crate::prompt_link::PromptLink) {
    let ready = global::<PromptLinks>().with_untracked(|p| p.workspaces_known && p.providers_known);
    if !ready {
        // Navigating now would be undone by restoring the last workspace
        // and by the first providers resetting the form.
        global::<PromptLinks>().update(|p| p.waiting = Some(link));
        // A host with no agents never lists providers: open it anyway
        // after a while rather than hold it for good.
        set_timeout(std::time::Duration::from_secs(5), || {
            prompt_links_known(|p| {
                p.workspaces_known = true;
                p.providers_known = true;
            })
        });
        return;
    }
    let current = untracked(|| current_workspace().map(|w| w.id));
    let target = link.workspace.as_deref().filter(|id| untracked(|| workspace(id)).is_some()).map(str::to_owned).or(current.clone());
    // A new-agent draft already on screen there (the workspace's draft tab,
    // or the new-workspace screen) stays as it is, its folder, branch and
    // model too: the link's text goes under what it holds.
    let in_place = untracked(|| match (screen(), tab()) {
        (Screen::Workspace(id), Tab::Draft) => target.as_deref() == Some(id.as_str()),
        (Screen::NewWorkspace, _) => target.is_none(),
        _ => false,
    });
    if in_place {
        edit_form(|f| {
            f.prompt = if f.prompt.trim().is_empty() { link.text } else { format!("{}\n\n{}", f.prompt.trim_end(), link.text) };
        });
    } else {
        global::<PromptLinks>().update(|p| p.text = Some(link.text));
        crate::ui::open_new_draft(target.as_deref());
    }
    notify(t("Opened a prompt link as a draft. Review it, then send").into());
}

/// Notes that the host's workspaces (or providers) arrived, and opens a
/// link that waited for them.
fn prompt_links_known(change: impl FnOnce(&mut PromptLinks)) {
    global::<PromptLinks>().update(change);
    let waiting = global::<PromptLinks>().with_untracked(|p| if p.workspaces_known && p.providers_known { p.waiting.clone() } else { None });
    if let Some(link) = waiting {
        global::<PromptLinks>().update(|p| p.waiting = None);
        open_prompt_link(link);
    }
}

/// A prompt link's text, once: the fresh draft that takes it.
fn take_prompt_link_text() -> Option<String> {
    let text = global::<PromptLinks>().with_untracked(|p| p.text.clone())?;
    global::<PromptLinks>().update(|p| p.text = None);
    Some(text)
}

/// The text of the draft on screen: the new agent's form, or the open
/// agent's unsent message.
pub(crate) fn current_draft_text() -> String {
    match (screen(), tab()) {
        (Screen::NewWorkspace, _) | (Screen::Workspace(_), Tab::Draft) => form().prompt,
        (Screen::Workspace(_), Tab::Agent(id)) => draft(&id),
        _ => String::new(),
    }
}

/// Copies a prompt link for the draft on screen.
pub(crate) fn copy_prompt_link() {
    let text = current_draft_text();
    if text.trim().is_empty() {
        notify(t("Write a draft first, then copy its link").into());
        return;
    }
    let ws = current_workspace().map(|w| w.id);
    match crate::prompt_link::PromptLink::format(&text, ws.as_deref()) {
        Some(link) => {
            let _ = set_clipboard(link);
            notify(t("Prompt link copied").into());
        }
        None => notify(t("This draft is too long for a link").into()),
    }
}

pub(crate) fn pairing() -> Pairing {
    global::<Pairing>().with(Clone::clone)
}

pub(crate) fn open_pairing() {
    global::<Pairing>().update(|p| *p = Pairing::default());
    send(Command::PairingOffer);
    open_modal(Modal::PairDevice);
}

fn qr_svg(text: &str) -> Option<String> {
    let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
    Some(
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(240, 240)
            .quiet_zone(true)
            .dark_color(qrcode::render::svg::Color("#1f1e1d"))
            .light_color(qrcode::render::svg::Color("#ffffff"))
            .build(),
    )
}

pub(crate) fn hosts() -> Vec<HostProfile> {
    global::<Hosts>().with(|h| h.list.clone())
}

pub(crate) fn current_host() -> Option<HostProfile> {
    global::<Hosts>().with(|h| h.current.as_ref().and_then(|id| h.list.iter().find(|x| &x.id == id).cloned()))
}

/// The folder of the space on this Mac in use: `None` for the first space
/// (Paseo's own `~/.paseo`) or another computer.
pub(crate) fn current_space_home() -> Option<std::path::PathBuf> {
    current_host().and_then(|h| crate::spaces::home_of(&h.url))
}

/// Whether the service in use runs on this Mac: its first space or another.
/// What reads this Mac's files (the agents' own model lists, their CLIs,
/// the session logs) holds for every space alike.
pub(crate) fn on_this_mac() -> bool {
    local_service() && current_host().is_none_or(|h| crate::spaces::home_of(&h.url).is_some())
}

/// What the first space on this Mac is called: its name when renamed, "My
/// space" once there are others, else nothing (the host shows its name).
pub(crate) fn my_space_label() -> Option<String> {
    settings().my_space_name.clone().or_else(|| (!spaces().is_empty()).then(|| t("My space").to_owned()))
}

/// Renames the first space on this Mac (empty: its default name back).
pub(crate) fn rename_my_space(name: &str) {
    let name = name.trim().to_owned();
    edit_settings(|s| s.my_space_name = Some(name).filter(|n| !n.is_empty()));
}

/// The spaces on this Mac besides the first: saved hosts at `space:` addresses.
pub(crate) fn spaces() -> Vec<HostProfile> {
    hosts().into_iter().filter(|h| crate::spaces::home_of(&h.url).is_some()).collect()
}

/// Starts every space's service (Sophon starting on this Mac): Paseo's app
/// keeps only the first one running.
pub(crate) fn start_spaces() {
    if !local_service() {
        return;
    }
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    {
        // The other spaces' services are brought up to the carried one's
        // version once they are still: looked at every few minutes.
        static WATCHING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !WATCHING.swap(true, std::sync::atomic::Ordering::Relaxed) {
            spawn_detached(async {
                loop {
                    nsh_core::element::timer(std::time::Duration::from_secs(120)).await;
                    update_space_services();
                }
            });
        }
        let homes: Vec<_> = spaces().iter().filter_map(|h| crate::spaces::home_of(&h.url)).collect();
        if !homes.is_empty() {
            std::thread::spawn(move || {
                for home in homes {
                    if let Err(e) = crate::spaces::start(&home) {
                        log::warn!("space {}: {e}", home.display());
                    }
                }
            });
        }
    }
}

/// Makes a space called `name` and switches to it once its service runs.
pub(crate) fn create_space(name: &str) {
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    {
        let name = name.trim().to_owned();
        notify(tf("Creating “{}”…", &[&name]));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let n = name.clone();
        std::thread::spawn(move || {
            let _ = tx.send(crate::spaces::create(&n));
        });
        spawn_detached(async move {
            match rx.recv().await {
                Some(Ok(home)) => add_host(&name, &crate::spaces::url_of(&home), ""),
                Some(Err(e)) => notify(tf("Cannot create the space: {}", &[&e])),
                None => {}
            }
        });
    }
    #[cfg(any(target_os = "ios", target_os = "android", target_arch = "wasm32"))]
    let _ = name;
}

fn save_hosts() {
    let h = global::<Hosts>().with_untracked(Clone::clone);
    let json = serde_json::json!({
        "current": h.current,
        "hosts": h.list.iter().map(|x| serde_json::json!({ "id": x.id, "name": x.name, "url": x.url, "password": x.password })).collect::<Vec<_>>(),
    });
    if let Err(e) = crate::daemon::write_file("hosts.json", &json.to_string()) {
        log::warn!("cannot save hosts: {e}");
    }
}

/// Restores the saved hosts and connects to the one last used.
pub(crate) fn load_hosts() {
    let Some(text) = crate::daemon::read_file("hosts.json") else { return };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return };
    let list: Vec<HostProfile> = v
        .get("hosts")
        .and_then(|h| h.as_array())
        .map(|l| {
            l.iter()
                .filter_map(|x| {
                    let s = |k: &str| x.get(k).and_then(|v| v.as_str()).map(str::to_owned);
                    Some(HostProfile { id: s("id")?, name: s("name").unwrap_or_default(), url: s("url")?, password: s("password") })
                })
                .collect()
        })
        .unwrap_or_default();
    let current = v.get("current").and_then(|c| c.as_str()).map(str::to_owned).filter(|c| list.iter().any(|x| &x.id == c));
    global::<Hosts>().update(|h| *h = Hosts { list, current });
    if !crate::ui::kit::MOBILE && !local_service() && current_host().is_none_or(|h| crate::spaces::home_of(&h.url).is_some()) {
        let other = hosts().into_iter().find(|h| crate::spaces::home_of(&h.url).is_none()).map(|h| h.id);
        global::<Hosts>().update(|h| h.current = other);
    }
    if let Some(host) = current_host() {
        crate::daemon::connection::switch_host(Some(crate::daemon::connection::RemoteHost { url: host.url, password: host.password }));
    }
}

/// Connects to `id` (`None`: this machine), starting fresh.
/// The host picked in a menu: nothing when it is the one in use (a switch
/// would drop its lists and what is open, to load the same again).
pub(crate) fn choose_host(id: Option<String>) {
    if global::<Hosts>().with_untracked(|h| h.current != id) {
        switch_host(id);
    }
}

/// Whether the workspace open last was looked for already: until then the
/// home screen stays empty, as that workspace is about to cover it.
pub(crate) fn last_open_restored() -> bool {
    global::<LastOpen>().with(|l| l.done)
}

pub(crate) fn switch_host(id: Option<String>) {
    global::<Hosts>().update(|h| h.current = id.clone());
    save_hosts();
    batch(|| {
        global::<Projects>().update(|p| p.0.clear());
        global::<Workspaces>().update(|w| w.0.clear());
        global::<Agents>().update(|a| a.0.clear());
        global::<Providers>().update(|p| p.0.clear());
        global::<Diagnostics>().update(|d| *d = Diagnostics::default());
        global::<DaemonConfig>().update(|c| c.0 = None);
        global::<Nav>().update(|n| *n = Nav::default());
        // The conversation that was open is the host's left behind: an
        // answer or an event for it that comes late finds nothing to fill.
        global::<Timeline>().update(|t| *t = Timeline::default());
        // Its history page's list too: an entry of it opened here would
        // be asked of a host that has no such conversation.
        global::<HistoryState>().update(|h| *h = HistoryState { search: h.search.clone(), ..Default::default() });
        // The workspace open last is looked for in this host's too.
        global::<LastOpen>().update(|l| l.done = false);
    });
    let remote = current_host().map(|h| crate::daemon::connection::RemoteHost { url: h.url, password: h.password });
    crate::daemon::connection::switch_host(remote);
}

pub(crate) fn add_host(name: &str, url: &str, password: &str) {
    // A pairing link that names the computer (a space's) names it here.
    let named = crate::daemon::relay::PairingLink::parse(url).and_then(|l| l.name);
    let name = named.as_deref().unwrap_or(name);
    let id = format!("host_{}", uuid::Uuid::new_v4().simple());
    let profile = HostProfile {
        id: id.clone(),
        // No name: the host's own once connected (see `Event::Connected`).
        name: name.trim().to_owned(),
        url: url.trim().to_owned(),
        password: Some(password.to_owned()).filter(|p| !p.is_empty()),
    };
    global::<Hosts>().update(|h| h.list.push(profile));
    switch_host(Some(id));
}

pub(crate) fn remove_host(id: &str) {
    // A space's service stops with it; its folder, with its conversations,
    // stays.
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    if let Some(home) = hosts().into_iter().find(|h| h.id == id).and_then(|h| crate::spaces::home_of(&h.url)) {
        log::info!("stopping the service of space {} (removed)", home.display());
        std::thread::spawn(move || {
            if let Err(e) = crate::spaces::stop(&home) {
                log::warn!("space {}: {e}", home.display());
            }
        });
    }
    let was_current = global::<Hosts>().with_untracked(|h| h.current.as_deref() == Some(id));
    #[cfg(target_os = "ios")]
    forget_push(id, was_current);
    global::<Hosts>().update(|h| h.list.retain(|x| x.id != id));
    if was_current {
        switch_host(None);
    } else {
        save_hosts();
    }
}

/// The phone forgets the computer `id`: the computer is told to send it no
/// more push notifications (and to revoke this phone's pairing), over the
/// connection when it is the one in use, and through its gateway, which
/// reaches it wherever it is (`ios_push::forget_host`).
#[cfg(target_os = "ios")]
fn forget_push(id: &str, current: bool) {
    let Some(host) = hosts().into_iter().find(|h| h.id == id) else { return };
    let device = settings().push_device;
    if device.is_empty() {
        return;
    }
    if current {
        send(Command::PushRegister {
            device: device.clone(),
            token: String::new(),
            env: crate::platform::ios_push::environment().to_owned(),
            lang: String::new(),
            hide: false,
            events: Default::default(),
        });
    }
    if let Some((_, key, token)) = crate::daemon::relay::PairingLink::parse(&host.url).and_then(|l| l.lan) {
        crate::platform::ios_push::forget_host(&key, &token, &device);
    }
}

pub(crate) fn settings() -> Settings {
    global::<Settings>().with(Clone::clone)
}

pub(crate) fn edit_settings(change: impl FnOnce(&mut Settings)) {
    global::<Settings>().update(change);
    save_prefs();
}


/// What Sophon remembers between launches.
fn save_prefs() {
    let s = global::<Settings>().with_untracked(Clone::clone);
    let json = serde_json::json!({
        "sendBehavior": match s.send_behavior {
            SendBehavior::Steer => "steer",
            SendBehavior::Interrupt => "interrupt",
            SendBehavior::Queue => "queue",
        },
        "localService": s.local_service.0,
        "localServiceChosen": global::<LocalServiceChosen>().with_untracked(|c| c.0),
        "sendBehaviorChosen": global::<SendBehaviorChosen>().with_untracked(|c| c.0),
        "mySpaceName": s.my_space_name,
        "push": s.push.0,
        "pushHide": s.push_hide,
        "pushDevice": s.push_device,
        "dictationKey": global::<DictationKeyPref>().with_untracked(|k| k.0.as_ref().map(Hotkey::to_json)),
        "notifyFinished": match s.notify_finished {
            NotifyWhen::Always => "always",
            NotifyWhen::Away => "away",
            NotifyWhen::Never => "never",
        },
        "notifyApproval": s.notify_approval.0,
        "notifyAttention": s.notify_attention.0,
        "notifySound": s.notify_sound.0,
        "keepAwake": match s.keep_awake {
            KeepAwake::Off => "off",
            KeepAwake::On => "on",
            KeepAwake::Display => "display",
        },
        "sidebarHidden": global::<SidebarHidden>().with_untracked(|h| h.0),
        "explorerOpen": global::<Explorer>().with_untracked(|e| e.open),
        "sidebarWidth": global::<SidebarWidth>().with_untracked(|w| w.0),
        "explorerWidth": global::<ExplorerWidth>().with_untracked(|w| w.0),
        "terminalHeight": global::<TerminalPanel>().with_untracked(|p| p.height),
        "projectOrder": global::<ProjectOrder>().with_untracked(|o| o.0.clone()),
        "keptRuns": global::<KeptRuns>().with_untracked(|k| k.0.clone()),
        "lastWorkspace": global::<LastOpen>().with_untracked(|l| l.workspace.clone()),
        "lastAgent": global::<LastOpen>().with_untracked(|l| l.agent.clone()),
        "collapsedProjects": global::<Collapsed>().with_untracked(|c| c.0.clone()),
        "favoriteModels": global::<FavoriteModels>().with_untracked(|f| f.0.clone()),
        "providerModelOrder": global::<ProviderModelOrder>().with_untracked(|m| m.0.clone()),
        "hiddenModels": global::<HiddenModels>().with_untracked(|m| m.0.clone()),
        "defaultModel": global::<DefaultModelPref>().with_untracked(|d| d.0.as_ref().map(|c| serde_json::json!({
            "provider": c.provider, "model": c.model, "thinking": c.thinking,
        }))),
        "language": crate::i18n::lang_untracked().as_str(),
        "fontFamily": global::<Fonts>().with_untracked(|f| f.ui.clone()),
        "monoFontFamily": global::<Fonts>().with_untracked(|f| f.mono.clone()),
        "fontSize": global::<Look>().with_untracked(|l| l.font_size),
        "compact": global::<Look>().with_untracked(|l| l.compact),
        "contentWidth": global::<Look>().with_untracked(|l| l.width.as_str()),
        "colorTheme": global::<ColorTheme>().with_untracked(|t| t.preset.clone()),
        "customBackground": global::<ColorTheme>().with_untracked(|t| t.background.map(hex_of)),
        "customAccent": global::<ColorTheme>().with_untracked(|t| t.accent.map(hex_of)),
        "numberShortcuts": global::<NumberShortcuts>().with_untracked(|n| n.0),
        "toolCalls": global::<ToolCalls>().with_untracked(|d| d.0.as_str()),
        "toolCallsChosen": global::<ToolCallsChosen>().with_untracked(|c| c.0),
        "appearance": match global::<Theme>().with_untracked(|t| t.0) {
            nsh_core::platform::Appearance::Light => "light",
            nsh_core::platform::Appearance::Dark => "dark",
            _ => "system",
        },
    });
    // Apart: one more field in the macro passes its recursion limit.
    let mut json = json;
    json["pushEvents"] = s.push_events.to_json();
    json["showPet"] = global::<ShowPet>().with_untracked(|p| p.0).into();
    json["showPetChosen"] = global::<ShowPetChosen>().with_untracked(|c| c.0).into();
    json["explorerTabs"] = global::<Explorer>().with_untracked(|e| e.tabs.iter().map(|t| t.key()).collect::<Vec<_>>()).into();
    json["explorerTab"] = global::<Explorer>().with_untracked(|e| e.tab.map(ExplorerTab::key)).into();
    json["linkOpen"] = global::<LinkOpenPref>().with_untracked(|l| l.0.map(LinkOpen::key)).into();
    if let Err(e) = crate::daemon::write_file("settings.json", &json.to_string()) {
        log::warn!("cannot save settings: {e}");
    }
}

/// Restores what `save_prefs` wrote.
/// A modifier of a [`Hotkey`].
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const MOD_CTRL: u8 = 1;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const MOD_ALT: u8 = 2;
pub(crate) const MOD_SHIFT: u8 = 4;
pub(crate) const MOD_CMD: u8 = 8;

/// A shortcut, as the keyboard sends it: a key (by its code, which does
/// not change with the keyboard's layout), the modifiers held, and how it
/// is shown (`⇧⌘D`). Fn on its own is code 63 with no modifiers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Hotkey {
    pub(crate) code: u16,
    pub(crate) mods: u8,
    pub(crate) label: String,
}

impl Hotkey {
    /// Fn (🌐) on its own: dictation's default, held to talk.
    pub(crate) fn fn_key() -> Self {
        Self { code: 63, mods: 0, label: "Fn".to_owned() }
    }

    pub(crate) fn is_fn(&self) -> bool {
        self.code == 63 && self.mods == 0
    }

    /// The modifiers' symbols, in macOS's order.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn mods_label(mods: u8) -> String {
        [(MOD_CTRL, "⌃"), (MOD_ALT, "⌥"), (MOD_SHIFT, "⇧"), (MOD_CMD, "⌘")].iter().filter(|(b, _)| mods & b != 0).map(|(_, s)| *s).collect()
    }

    fn to_json(&self) -> serde_json::Value {
        serde_json::json!({ "code": self.code, "mods": self.mods, "label": self.label })
    }

    fn from_json(v: &serde_json::Value) -> Option<Self> {
        Some(Self {
            code: u16::try_from(v.get("code")?.as_u64()?).ok()?,
            mods: u8::try_from(v.get("mods")?.as_u64()?).ok()?,
            label: v.get("label")?.as_str()?.to_owned(),
        })
    }
}

/// Dictation's shortcut (the desktop's): Fn by default, `None` for none.
#[derive(Clone, PartialEq)]
struct DictationKeyPref(Option<Hotkey>);

impl Default for DictationKeyPref {
    fn default() -> Self {
        Self(Some(Hotkey::fn_key()))
    }
}

pub(crate) fn dictation_key() -> Option<Hotkey> {
    global::<DictationKeyPref>().with(|k| k.0.clone())
}

/// The picture viewer's wheel, as it turns: the zoom asked, numbered.
#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) struct PictureZoom(pub(crate) u64, pub(crate) f32);

pub(crate) fn picture_zoom() -> PictureZoom {
    global::<PictureZoom>().get()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn zoom_picture(factor: f32) {
    global::<PictureZoom>().update(|z| *z = PictureZoom(z.0 + 1, factor));
}

pub(crate) fn set_dictation_key(key: Option<Hotkey>) {
    #[cfg(target_os = "macos")]
    crate::platform::fn_key::set_shortcut(key.as_ref());
    global::<DictationKeyPref>().set(DictationKeyPref(key));
    save_prefs();
}

/// A new shortcut for dictation is being recorded in settings.
#[derive(Clone, Copy, Default, PartialEq)]
struct RecordingKey(bool);

pub(crate) fn recording_dictation_key() -> bool {
    global::<RecordingKey>().with(|r| r.0)
}

/// Starts (or stops) recording a new shortcut for dictation: the next
/// combination pressed becomes it.
pub(crate) fn record_dictation_key(on: bool) {
    #[cfg(target_os = "macos")]
    crate::platform::fn_key::record(on);
    global::<RecordingKey>().set(RecordingKey(on));
}

pub(crate) fn load_prefs() {
    // (A Mac with no service of its own runs agents all the same: Sophon
    // carries one. It used to start as one that only connects to others.)
    let Some(text) = crate::daemon::read_file("settings.json") else { return };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return };
    // `dictationKey`: a shortcut, `null` for none; an earlier version's
    // names ("off", "shift+mod+d") read as they meant.
    global::<DictationKeyPref>().set(DictationKeyPref(match v.get("dictationKey") {
        None => Some(Hotkey::fn_key()),
        Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) => match s.as_str() {
            "off" => None,
            "shift+mod+d" => Some(Hotkey { code: 2, mods: MOD_SHIFT | MOD_CMD, label: "⇧⌘D".to_owned() }),
            _ => Some(Hotkey::fn_key()),
        },
        Some(v) => Some(Hotkey::from_json(v).unwrap_or_else(Hotkey::fn_key)),
    }));
    // Steering was the default, and was saved as it was: only where
    // someone chose it does it stay (`sendBehaviorChosen`), the rest queue.
    let chosen = v.get("sendBehaviorChosen").and_then(serde_json::Value::as_bool).unwrap_or(false);
    global::<SendBehaviorChosen>().set(SendBehaviorChosen(chosen));
    let behavior = match v.get("sendBehavior").and_then(serde_json::Value::as_str) {
        Some("interrupt") => SendBehavior::Interrupt,
        Some("steer") if chosen => SendBehavior::Steer,
        _ => SendBehavior::Queue,
    };
    let keep_awake = match v.get("keepAwake").and_then(serde_json::Value::as_str) {
        Some("off") => KeepAwake::Off,
        Some("display") => KeepAwake::Display,
        _ => KeepAwake::On,
    };
    // Off only where someone chose so, or where this Mac follows other
    // computers: an "off" saved by an earlier version for a Mac that had
    // no service (and no one to connect to) was never a choice.
    let chosen = v.get("localServiceChosen").and_then(serde_json::Value::as_bool).unwrap_or(false);
    let follows_others = crate::daemon::read_file("hosts.json")
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|h| h.get("hosts").and_then(serde_json::Value::as_array).map(|l| !l.is_empty()))
        .unwrap_or(false);
    let local = match v.get("localService").and_then(serde_json::Value::as_bool) {
        Some(false) if chosen || follows_others || service_cli().is_some() => false,
        _ => true,
    };
    global::<LocalServiceChosen>().set(LocalServiceChosen(chosen));
    let my_space = v.get("mySpaceName").and_then(serde_json::Value::as_str).map(str::to_owned).filter(|n| !n.trim().is_empty());
    let font = |k: &str| v.get(k).and_then(serde_json::Value::as_str).and_then(font_name);
    global::<Fonts>().set(Fonts { ui: font("fontFamily"), mono: font("monoFontFamily") });
    apply_look(Look {
        font_size: v.get("fontSize").and_then(serde_json::Value::as_f64).map_or(DEFAULT_FONT_SIZE, font_size_of),
        compact: v.get("compact").and_then(serde_json::Value::as_bool).unwrap_or(false),
        width: ContentWidth::of(v.get("contentWidth").and_then(serde_json::Value::as_str).unwrap_or_default()),
    });
    global::<Settings>().update(|s| {
        s.send_behavior = behavior;
        s.keep_awake = keep_awake;
        s.local_service = LocalService(local);
        s.my_space_name = my_space;
        s.push = PushWanted(v.get("push").and_then(serde_json::Value::as_bool).unwrap_or(true));
        s.push_hide = v.get("pushHide").and_then(serde_json::Value::as_bool).unwrap_or(false);
        s.push_device = v.get("pushDevice").and_then(serde_json::Value::as_str).unwrap_or_default().to_owned();
        s.push_events = crate::daemon::push::Events::from_json(v.get("pushEvents"));
        s.notify_finished = match v.get("notifyFinished").and_then(serde_json::Value::as_str) {
            Some("always") => NotifyWhen::Always,
            Some("never") => NotifyWhen::Never,
            _ => NotifyWhen::Away,
        };
        let on = |k: &str| On(v.get(k).and_then(serde_json::Value::as_bool).unwrap_or(true));
        s.notify_approval = on("notifyApproval");
        s.notify_attention = on("notifyAttention");
        s.notify_sound = on("notifySound");
    });
    if let Some(h) = v.get("sidebarHidden").and_then(serde_json::Value::as_bool) {
        global::<SidebarHidden>().update(|s| s.0 = h);
    }
    if let Some(o) = v.get("explorerOpen").and_then(serde_json::Value::as_bool) {
        global::<Explorer>().update(|e| e.open = o);
    }
    if let Some(tabs) = v.get("explorerTabs").and_then(serde_json::Value::as_array) {
        let tabs: Vec<ExplorerTab> = tabs.iter().filter_map(|t| t.as_str().and_then(ExplorerTab::from_key)).collect();
        let tab = v.get("explorerTab").and_then(serde_json::Value::as_str).and_then(ExplorerTab::from_key).filter(|t| tabs.contains(t));
        global::<Explorer>().update(|e| {
            e.tab = tab.or_else(|| tabs.first().copied());
            e.tabs = tabs;
        });
    }
    global::<LinkOpenPref>().set(LinkOpenPref(v.get("linkOpen").and_then(serde_json::Value::as_str).and_then(LinkOpen::from_key)));
    let strings = |k: &str| -> Vec<String> {
        v.get(k).and_then(serde_json::Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()).unwrap_or_default()
    };
    global::<ProjectOrder>().set(ProjectOrder(strings("projectOrder")));
    let string = |k: &str| v.get(k).and_then(serde_json::Value::as_str).map(str::to_owned);
    global::<LastOpen>().set(LastOpen { workspace: string("lastWorkspace"), agent: string("lastAgent"), done: false });
    global::<Collapsed>().set(Collapsed(strings("collapsedProjects")));
    global::<KeptRuns>().set(KeptRuns(strings("keptRuns")));
    global::<FavoriteModels>().set(FavoriteModels(strings("favoriteModels")));
    let string_map = |k: &str| -> std::collections::HashMap<String, Vec<String>> {
        v.get(k)
            .and_then(serde_json::Value::as_object)
            .map(|obj| {
                obj.iter()
                    .filter_map(|(pid, val)| {
                        let items: Vec<String> = val
                            .as_array()?
                            .iter()
                            .filter_map(|x| x.as_str().map(str::to_owned))
                            .filter(|s| !s.is_empty())
                            .collect();
                        (!items.is_empty()).then(|| (pid.clone(), items))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    global::<ProviderModelOrder>().set(ProviderModelOrder(string_map("providerModelOrder")));
    global::<HiddenModels>().set(HiddenModels(string_map("hiddenModels")));
    global::<DefaultModelPref>().set(DefaultModelPref(v.get("defaultModel").and_then(|d| {
        let field = |k: &str| d.get(k).and_then(serde_json::Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
        Some(DefaultModel { provider: field("provider")?, model: field("model")?, thinking: field("thinking") })
    })));
    if let Some(h) = v.get("terminalHeight").and_then(serde_json::Value::as_f64) {
        global::<TerminalPanel>().update(|p| p.height = (h as f32).clamp(120.0, 900.0));
    }
    if let Some(w) = v.get("explorerWidth").and_then(serde_json::Value::as_f64) {
        global::<ExplorerWidth>().set(ExplorerWidth((w as f32).clamp(EXPLORER_MIN, EXPLORER_MAX)));
    }
    if let Some(w) = v.get("sidebarWidth").and_then(serde_json::Value::as_f64) {
        global::<SidebarWidth>().set(SidebarWidth((w as f32).clamp(SIDEBAR_MIN, SIDEBAR_MAX)));
    }
    if let Some(l) = v.get("language").and_then(serde_json::Value::as_str) {
        crate::i18n::set_lang(crate::i18n::Lang::parse(l));
    }
    let appearance = match v.get("appearance").and_then(serde_json::Value::as_str) {
        Some("light") => nsh_core::platform::Appearance::Light,
        Some("dark") => nsh_core::platform::Appearance::Dark,
        _ => nsh_core::platform::Appearance::System,
    };
    global::<Theme>().set(Theme(appearance));
    if appearance != nsh_core::platform::Appearance::System {
        set_color_scheme(appearance);
    }
    // Every save wrote the default it was ("folded") as if chosen: only a
    // choice made since `toolCallsChosen` holds, the rest are quiet.
    let chosen = v.get("toolCallsChosen").and_then(serde_json::Value::as_bool).unwrap_or(false);
    global::<ToolCallsChosen>().set(ToolCallsChosen(chosen));
    if let Some(d) = v.get("toolCalls").and_then(serde_json::Value::as_str).filter(|_| chosen) {
        global::<ToolCalls>().set(ToolCalls(crate::fold::ToolDisplay::parse(d)));
    }
    if let Some(on) = v.get("numberShortcuts").and_then(serde_json::Value::as_bool) {
        global::<NumberShortcuts>().set(NumberShortcuts(on));
    }
    // As the tool calls': only a choice made since `showPetChosen` holds.
    let pet_chosen = v.get("showPetChosen").and_then(serde_json::Value::as_bool).unwrap_or(false);
    global::<ShowPetChosen>().set(ShowPetChosen(pet_chosen));
    if let Some(on) = v.get("showPet").and_then(serde_json::Value::as_bool).filter(|_| pet_chosen) {
        global::<ShowPet>().set(ShowPet(on));
    }
    let color = |k: &str| v.get(k).and_then(serde_json::Value::as_str).and_then(parse_hex);
    let theme = ColorTheme {
        preset: v.get("colorTheme").and_then(serde_json::Value::as_str).unwrap_or_default().to_owned(),
        background: color("customBackground"),
        accent: color("customAccent"),
    };
    apply_color_theme(&theme);
    global::<ColorTheme>().set(theme);
}

#[derive(Clone, Default, PartialEq)]
struct Theme(nsh_core::platform::Appearance);

/// Light, dark, or the system's appearance.
pub(crate) fn appearance() -> nsh_core::platform::Appearance {
    global::<Theme>().with(|t| t.0)
}

/// The fonts the user chose, by family name: the interface's, and the one
/// for code. `None`: the system's, and Menlo. In `settings.json` as
/// `fontFamily` and `monoFontFamily`, as an editor's settings have them;
/// a list (`"SF Mono, Menlo"`) is read as its first name.
#[derive(Clone, Default, PartialEq)]
struct Fonts {
    ui: Option<String>,
    mono: Option<String>,
}

/// The interface's text size and density: the base text size in points
/// (`fontSize`, 14 unless set, from 11 to 20) and whether rows and gaps
/// are tighter (`compact`).
#[derive(Clone, Copy, PartialEq)]
struct Look {
    font_size: f32,
    compact: bool,
    width: ContentWidth,
}

impl Default for Look {
    fn default() -> Self {
        Look { font_size: DEFAULT_FONT_SIZE, compact: false, width: ContentWidth::Standard }
    }
}

/// How wide the conversation and the composer go (`contentWidth`).
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub(crate) enum ContentWidth {
    #[default]
    Standard,
    Wide,
    /// The window's width, less its margins.
    Full,
}

impl ContentWidth {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            ContentWidth::Standard => "standard",
            ContentWidth::Wide => "wide",
            ContentWidth::Full => "full",
        }
    }

    fn of(s: &str) -> Self {
        match s {
            "wide" => ContentWidth::Wide,
            "full" => ContentWidth::Full,
            _ => ContentWidth::Standard,
        }
    }

    /// The most the conversation's column takes, in points.
    pub(crate) fn points(self) -> f32 {
        match self {
            ContentWidth::Standard => 820.0,
            ContentWidth::Wide => 1080.0,
            ContentWidth::Full => 100_000.0,
        }
    }
}

pub(crate) const DEFAULT_FONT_SIZE: f32 = 14.0;
/// How much of the usual spacing and control heights compact mode keeps.
const COMPACT: f32 = 0.82;

thread_local! {
    /// (text, spacing) factors for `kit::tx` and `kit::sp`, which run for
    /// every view made: kept beside the global, not read through it.
    static SCALE: std::cell::Cell<(f32, f32)> = const { std::cell::Cell::new((1.0, 1.0)) };
    /// The column's width, for `kit::CONTENT_MAX_WIDTH`, as `SCALE` is kept.
    static WIDTH: std::cell::Cell<ContentWidth> = const { std::cell::Cell::new(ContentWidth::Standard) };
}

/// The conversation column's width as set (read as views are made).
pub(crate) fn content_width() -> ContentWidth {
    WIDTH.get()
}

/// The column's width setting, tracked.
pub(crate) fn content_width_tracked() -> ContentWidth {
    global::<Look>().with(|l| l.width)
}

pub(crate) fn set_content_width(width: ContentWidth) {
    let look = global::<Look>().with_untracked(|l| *l);
    apply_look(Look { width, ..look });
    save_prefs();
}

/// The factors text sizes and spacing are multiplied by.
pub(crate) fn ui_scale() -> (f32, f32) {
    SCALE.get()
}

fn apply_look(look: Look) {
    SCALE.set((look.font_size / DEFAULT_FONT_SIZE, if look.compact { COMPACT } else { 1.0 }));
    WIDTH.set(look.width);
    global::<Look>().set(look);
}

/// (base text size, compact), tracked: a change mounts the UI again.
pub(crate) fn look() -> (f32, bool) {
    global::<Look>().with(|l| (l.font_size, l.compact))
}

/// A text size as set: within what the layout holds, in half points.
pub(crate) fn font_size_of(points: f64) -> f32 {
    ((points.clamp(11.0, 20.0) * 2.0).round() / 2.0) as f32
}

pub(crate) fn set_font_size(points: f32) {
    let look = global::<Look>().with_untracked(|l| *l);
    apply_look(Look { font_size: font_size_of(f64::from(points)), ..look });
    save_prefs();
}

pub(crate) fn set_compact(compact: bool) {
    let look = global::<Look>().with_untracked(|l| *l);
    apply_look(Look { compact, ..look });
    save_prefs();
}

/// A font setting as typed: the first family of a comma list, without
/// quotes; nothing when empty.
pub(crate) fn font_name(typed: &str) -> Option<String> {
    let first = typed.split(',').next().unwrap_or_default().trim().trim_matches(|c| c == '"' || c == '\'').trim();
    (!first.is_empty()).then(|| first.to_owned())
}

/// (interface, code), for the UI to mount with: tracked, so a change
/// mounts it again.
pub(crate) fn fonts() -> (Option<String>, Option<String>) {
    global::<Fonts>().with(|f| (f.ui.clone(), f.mono.clone()))
}

pub(crate) fn fonts_untracked() -> (Option<String>, Option<String>) {
    global::<Fonts>().with_untracked(|f| (f.ui.clone(), f.mono.clone()))
}

/// Sets the interface's font (`mono`: the code font) and remembers it.
pub(crate) fn set_font(mono: bool, typed: &str) {
    let name = font_name(typed);
    global::<Fonts>().update(|f| if mono { f.mono = name } else { f.ui = name });
    save_prefs();
}

/// Opens `settings.json` in the text editor (written first, so it is
/// there and current).
pub(crate) fn open_settings_file() {
    save_prefs();
    #[cfg(target_os = "macos")]
    {
        let path = crate::daemon::data_dir().join("settings.json");
        let _ = std::process::Command::new("/usr/bin/open").arg("-t").arg(path).spawn();
    }
}

/// Shows the app in `appearance` and remembers it. (A background of the
/// user's own decides it while there is one: `apply_color_theme`.)
pub(crate) fn set_appearance(appearance: nsh_core::platform::Appearance) {
    global::<Theme>().set(Theme(appearance));
    if global::<ColorTheme>().with_untracked(|t| t.background.is_none()) {
        set_color_scheme(appearance);
    }
    save_prefs();
}

/// The colour theme: a preset (`""`: Ivory & Clay, the default), or a
/// solid background and an accent of the user's own over it. In
/// `settings.json` as `colorTheme`, `customBackground` and `customAccent`
/// (`"#rrggbb"`).
#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct ColorTheme {
    pub(crate) preset: String,
    pub(crate) background: Option<u32>,
    pub(crate) accent: Option<u32>,
}

/// The colour theme, tracked: a change mounts the UI again.
pub(crate) fn color_theme() -> ColorTheme {
    global::<ColorTheme>().with(Clone::clone)
}

/// Draws the app in `theme` from now on and remembers it.
pub(crate) fn set_color_theme(theme: ColorTheme) {
    apply_color_theme(&theme);
    global::<ColorTheme>().set(theme);
    save_prefs();
}

pub(crate) fn edit_color_theme(f: impl FnOnce(&mut ColorTheme)) {
    let mut theme = global::<ColorTheme>().with_untracked(Clone::clone);
    f(&mut theme);
    set_color_theme(theme);
}

/// Sets the palette views are made with; a background of the user's own
/// also sets the appearance its lightness asks for (dark text on a light
/// one), the system's controls and the status colours with it.
fn apply_color_theme(theme: &ColorTheme) {
    use crate::ui::kit::{Palette, luminance, palette_preset, set_palette};
    let preset = palette_preset(&theme.preset);
    let palette = match theme.background {
        Some(bg) => {
            let light = luminance(bg) > 0.4;
            let accent = theme.accent.unwrap_or_else(|| crate::ui::kit::preset_accent(&theme.preset, !light));
            let fg = if light { 0x1f1e1d } else { 0xf2f1ec };
            let tone = crate::ui::kit::Tone { bg, fg, accent };
            set_color_scheme(if light { nsh_core::platform::Appearance::Light } else { nsh_core::platform::Appearance::Dark });
            Palette::derived(tone, tone)
        }
        None => {
            set_color_scheme(global::<Theme>().with_untracked(|t| t.0));
            preset.unwrap_or(Palette::IVORY).with_accent(theme.accent, &theme.preset)
        }
    };
    set_palette(palette);
    // `nsh/base`'s parts (a reply's links, the selection's highlight,
    // menus' checks) draw with the theme's `primary`: theme.json's clay
    // unless it is the accent chosen.
    let mut tokens = (*nsh_core::element::tokens()).clone();
    let (accent, on_accent) = (crate::ui::kit::ACCENT(), crate::ui::kit::ACCENT_FG());
    for name in ["primary", "ring", "sidebar-primary", "sidebar-ring"] {
        tokens.set_color(name, accent);
    }
    for name in ["primary-foreground", "sidebar-primary-foreground"] {
        tokens.set_color(name, on_accent);
    }
    if *nsh_core::element::tokens() != tokens {
        nsh_core::element::set_tokens(tokens);
    }
}

/// `#rrggbb` (or `rrggbb`, `#rgb`) as `0xRRGGBB`.
pub(crate) fn parse_hex(text: &str) -> Option<u32> {
    let h = text.trim().trim_start_matches('#');
    let h = match h.len() {
        3 => h.chars().flat_map(|c| [c, c]).collect::<String>(),
        6 => h.to_owned(),
        _ => return None,
    };
    u32::from_str_radix(&h, 16).ok()
}

pub(crate) fn hex_of(c: u32) -> String {
    format!("#{c:06x}")
}

/// How the conversation shows tool calls (`fold::ToolDisplay`).
#[derive(Clone, Default, PartialEq)]
struct ToolCalls(crate::fold::ToolDisplay);

pub(crate) fn tool_display() -> crate::fold::ToolDisplay {
    global::<ToolCalls>().with(|d| d.0)
}

pub(crate) fn set_tool_display(display: crate::fold::ToolDisplay) {
    global::<ToolCalls>().set(ToolCalls(display));
    global::<ToolCallsChosen>().set(ToolCallsChosen(true));
    save_prefs();
}

/// The tool calls' display was picked in the settings, not left as it was.
#[derive(Clone, Default, PartialEq)]
struct ToolCallsChosen(bool);

/// Whether ⌘1–⌘9 open the sidebar's conversations, first to ninth (on by
/// default); off, they open the workspace's tabs. `numberShortcuts`.
#[derive(Clone, PartialEq)]
struct NumberShortcuts(bool);

impl Default for NumberShortcuts {
    fn default() -> Self {
        Self(true)
    }
}

pub(crate) fn number_shortcuts() -> bool {
    global::<NumberShortcuts>().with(|n| n.0)
}

pub(crate) fn number_shortcuts_untracked() -> bool {
    global::<NumberShortcuts>().with_untracked(|n| n.0)
}

pub(crate) fn set_number_shortcuts(on: bool) {
    global::<NumberShortcuts>().set(NumberShortcuts(on));
    save_prefs();
}

/// Whether the pet stands over the composer: off unless turned on in the
/// settings. `showPet`, held only with `showPetChosen` (every save wrote
/// the old default, on, as if chosen).
#[derive(Clone, Default, PartialEq)]
struct ShowPet(bool);

pub(crate) fn show_pet() -> bool {
    global::<ShowPet>().with(|p| p.0)
}

pub(crate) fn set_show_pet(on: bool) {
    global::<ShowPet>().set(ShowPet(on));
    global::<ShowPetChosen>().set(ShowPetChosen(true));
    save_prefs();
}

/// The pet was turned on or off in the settings, not left as it was.
#[derive(Clone, Default, PartialEq)]
struct ShowPetChosen(bool);

/// ⌘ held on its own for a moment (macOS): the sidebar shows each
/// conversation's number, the one ⌘1–⌘9 opens.
#[derive(Clone, Default, PartialEq)]
struct CommandHeld(bool);

pub(crate) fn command_held() -> bool {
    global::<CommandHeld>().with(|c| c.0)
}

pub(crate) fn set_command_held(on: bool) {
    if global::<CommandHeld>().with_untracked(|c| c.0) != on {
        global::<CommandHeld>().set(CommandHeld(on));
    }
}

/// The service Sophon carries inside its own app bundle
/// (`Sophon.app/Contents/Resources/service`, put there when the app is
/// packaged: `scripts/bundle-service.sh`). `SOPHON_SERVICE_DIR`
/// names another copy (tests, a development build).
#[cfg(not(target_arch = "wasm32"))]
fn bundled_service_cli() -> Option<std::path::PathBuf> {
    let dir = match std::env::var_os("SOPHON_SERVICE_DIR") {
        Some(dir) => std::path::PathBuf::from(dir),
        None => std::env::current_exe().ok()?.parent()?.parent()?.join("Resources/service"),
    };
    let cli = dir.join("sophon-service");
    cli.is_file().then_some(cli)
}

/// Finds the bundled service, a sibling development build, or an installed service.
pub(crate) fn service_cli() -> Option<std::path::PathBuf> {
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(cli) = bundled_service_cli() {
        return Some(cli);
    }
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir|dir.join("sophon-service")))
        .filter(|cli| cli.is_file())
        .or_else(|| std::env::split_paths(&std::env::var_os("PATH")?).filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("sophon-service")).find(|cli| cli.is_file()))
}

/// The `PATH` to run the service's command line with. The app, opened
/// from the Finder, has only the system's (`/usr/bin:/bin:…`): a service
/// installed with npm is a script that starts `node`, which is not there
/// ("env: node: No such file or directory"), and the service it starts
/// looks for the agents on what it is given. So: the app's own, then the
/// folder of the command line itself first (its own `node` runs it), then
/// the app's own PATH, then the usual folders for what is installed by
/// hand, Homebrew or a Node version manager.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn service_path(cli: &std::path::Path) -> std::ffi::OsString {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_default();
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    let mut add = |dir: std::path::PathBuf| {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    // The command line's own folder first: the `node` beside it is the one
    // it was installed with (the one Sophon carries, for its own service),
    // not whichever a shell's PATH happens to have first.
    if let Some(dir) = cli.parent() {
        add(dir.to_path_buf());
    }
    // Where the link points too.
    if let Some(dir) = std::fs::canonicalize(cli).ok().and_then(|p| p.parent().map(std::path::Path::to_path_buf)) {
        add(dir);
    }
    for dir in std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect::<Vec<_>>()).unwrap_or_default() {
        add(dir);
    }
    for dir in crate::bundled_cli::install_dirs(&home) {
        add(dir);
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

/// Whether this Mac's service is the one inside Sophon's own bundle: it
/// updates with Sophon, so there is nothing to update apart.
pub(crate) fn service_in_sophon() -> bool {
    #[cfg(not(target_arch = "wasm32"))]
    return bundled_service_cli().is_some();
    #[cfg(target_arch = "wasm32")]
    false
}

/// Whether this Mac's service comes with the desktop app (its updates come
/// with the app's) rather than from npm, whose package the service can
/// update itself.
pub(crate) fn service_bundled() -> bool {
    service_cli().is_some()
}

#[derive(Clone, Default, PartialEq)]
struct Starting(bool);

pub(crate) fn service_starting() -> bool {
    global::<Starting>().with(|s| s.0)
}

/// The service's start this run: tried on its own once the connection to
/// this Mac's service fails (the app starts it, as a Mac app starts what it
/// needs), and why it failed, if it did.
#[derive(Clone, Default, PartialEq)]
struct AutoStart {
    tried: bool,
    error: Option<String>,
}

/// Why this Mac's service could not be started, if starting it failed.
pub(crate) fn service_start_error() -> Option<String> {
    global::<AutoStart>().with(|a| a.error.clone())
}

/// This Mac's service is down: start it, once a run (a service stopped on
/// purpose afterwards stays stopped; Start service starts it again).
fn auto_start_service() {
    if crate::ui::kit::MOBILE || cfg!(target_arch = "wasm32") || !on_this_mac() {
        return;
    }
    if global::<AutoStart>().with_untracked(|a| a.tried) {
        return;
    }
    global::<AutoStart>().update(|a| a.tried = true);
    start_service();
}

/// Starts the agent service on this Mac; the connection, which retries on
/// its own, picks it up.
pub(crate) fn start_service() {
    if global::<Starting>().with_untracked(|s| s.0) {
        return;
    }
    let Some(cli) = service_cli() else {
        // (A packaged Sophon carries its own; a development build may not.)
        global::<AutoStart>().update(|a| a.error = Some(t("The service is not installed on this Mac").into()));
        return;
    };
    global::<AutoStart>().update(|a| a.error = None);
    global::<Starting>().set(Starting(true));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Result<(), String>>();
    let home = current_space_home();
    log::info!("starting the service ({})", home.as_deref().map_or_else(|| "the first space".into(), |h| h.display().to_string()));
    std::thread::spawn(move || {
        let mut args = vec!["daemon".to_owned(), "start".to_owned()];
        if let Some(home) = home {
            args.extend(["--home".to_owned(), home.to_string_lossy().into_owned()]);
        }
        let out = std::process::Command::new(&cli).args(&args).env("PATH", service_path(&cli)).output();
        let _ = tx.send(match out {
            Ok(o) if o.status.success() => Ok(()),
            Ok(o) => {
                // What it said last, on either stream; never nothing.
                let said = |bytes: &[u8]| String::from_utf8_lossy(bytes).lines().rev().find(|l| !l.trim().is_empty()).map(|l| l.trim().to_owned());
                let why = said(&o.stderr).or_else(|| said(&o.stdout)).unwrap_or_else(|| format!("{} ended with {}", cli.display(), o.status));
                log::warn!("starting the service failed: {why}");
                Err(why)
            }
            Err(e) => Err(format!("{}: {e}", cli.display())),
        });
    });
    spawn(async move {
        let result = rx.recv().await;
        global::<Starting>().set(Starting(false));
        match result {
            Some(Err(e)) => {
                log::warn!("the service did not start: {e}");
                global::<AutoStart>().update(|a| a.error = Some(e));
            }
            // Up: connect now rather than after the wait between attempts
            // (up to 30 s once a few have failed).
            _ => send(Command::Reconnect),
        }
    });
}

/// A connection lost to this Mac's own service: whether the service is
/// still there, and if not what its log says of why it stopped (a signal,
/// an update, a crash). Said once a run of failed attempts, not on each.
fn log_service_gone(reason: &str) {
    let was_up = global::<ConnState>().with_untracked(|c| matches!(c.0, Conn::Connected { .. }));
    if !was_up {
        return;
    }
    log::info!("disconnected: {reason}");
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    if on_this_mac() {
        let home = current_space_home().unwrap_or_else(crate::spaces::home_of_first);
        if crate::spaces::running(&home) {
            log::info!("the service is still running ({}): the connection dropped, not the service", home.display());
        } else {
            log::warn!("the service is not running ({})", home.display());
            for line in crate::applog::service_lifecycle(&home, 4) {
                log::warn!("  service log: {line}");
            }
        }
    }
}

/// Everything to share when the service misbehaves (Settings, "Copy
/// diagnostics"): versions, the service's starts and stops, and the ends
/// of Sophon's logs. Copied for the user to read and pass on; sent nowhere.
pub(crate) fn copy_diagnostics() {
    let mut versions = vec![
        ("Sophon".to_owned(), env!("CARGO_PKG_VERSION").to_owned()),
        ("System".to_owned(), format!("{} {}", std::env::consts::OS, std::env::consts::ARCH)),
    ];
    if let Conn::Connected { hostname, version, .. } = conn() {
        versions.push(("Service".to_owned(), format!("{version} on {hostname}")));
    }
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    let home = on_this_mac().then(|| current_space_home().unwrap_or_else(crate::spaces::home_of_first));
    #[cfg(any(target_os = "ios", target_os = "android", target_arch = "wasm32"))]
    let home: Option<std::path::PathBuf> = None;
    let _ = set_clipboard(crate::applog::diagnostics(home.as_deref(), &versions));
    notify(t("Diagnostics copied: paste them where you report the problem").into());
}

/// Opens the folder Sophon's logs are in (Finder). Desktop only; the
/// settings page that offers it is compiled for every target.
pub(crate) fn open_logs() {
    #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
    let _ = open_path(crate::daemon::data_dir());
}

/// The version of the service Sophon carries: its package's.
#[cfg(not(target_arch = "wasm32"))]
fn bundled_service_version() -> Option<String> {
    static VERSION: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    VERSION
        .get_or_init(|| {
            let output = std::process::Command::new(bundled_service_cli()?).arg("--version").output().ok()?;
            output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        })
        .clone()
}

/// Whether version `a` is newer than `b` (`0.15.4` and `0.11.4`: their
/// numbers, compared in turn; what follows a `-` or `+` is left out).
fn newer_version(a: &str, b: &str) -> bool {
    let numbers = |v: &str| -> Vec<u64> {
        v.trim().trim_start_matches('v').split(['-', '+']).next().unwrap_or("").split('.').map(|n| n.parse().unwrap_or(0)).collect()
    };
    numbers(a) > numbers(b)
}

/// The running service was replaced with the one Sophon carries, this run.
#[derive(Clone, Copy, Default)]
struct ServiceUpdated(bool);

/// A replacement of the running service waits for (`update_running_service`).
#[derive(Clone, Copy, Default)]
struct ServiceUpdatePending(bool);

/// How long a space stays still before its service is replaced: a message
/// sent as a turn ends is a turn a moment later, and a replacement in that
/// moment lost it (the old service had it, the new one never sent it on).
#[cfg(not(target_arch = "wasm32"))]
const SERVICE_QUIET: std::time::Duration = std::time::Duration::from_secs(30);

/// The running service's version and the carried one's, when the carried
/// one is newer and nothing of the running one runs an agent.
#[cfg(not(target_arch = "wasm32"))]
fn service_update_due() -> Option<(String, String)> {
    if crate::ui::kit::MOBILE || !on_this_mac() || global::<ServiceUpdated>().with_untracked(|u| u.0) {
        return None;
    }
    let running = global::<ConnState>().with_untracked(|c| match &c.0 {
        Conn::Connected { version, .. } => Some(version.clone()),
        _ => None,
    })?;
    let carried = bundled_service_version()?;
    if running.trim().is_empty() || !newer_version(&carried, &running) {
        return None;
    }
    if global::<Agents>().with_untracked(|a| a.0.iter().any(|x| x.is_running())) {
        return None;
    }
    Some((running, carried))
}

/// This Mac's service keeps running when Sophon is updated, so after an
/// update that carries a newer one the old still answers. Once nothing of
/// it runs an agent, and nothing has changed for a while
/// (`SERVICE_QUIET`), it is stopped and the carried one started (a restart
/// asked of the service would keep the old one's supervisor). Looked at
/// whenever the agents' states are heard, once done a run; terminals open
/// in the old service end with it.
fn update_running_service() {
    #[cfg(not(target_arch = "wasm32"))]
    {
        if global::<ServiceUpdatePending>().with_untracked(|p| p.0) || service_update_due().is_none() {
            return;
        }
        global::<ServiceUpdatePending>().set(ServiceUpdatePending(true));
        set_timeout(SERVICE_QUIET, confirm_service_update);
    }
}

/// The wait for a still moment is over: the service is replaced if it is
/// still due and nothing changed meanwhile, looked at again later if
/// something did.
#[cfg(not(target_arch = "wasm32"))]
fn confirm_service_update() {
    let Some((running, carried)) = service_update_due() else {
        global::<ServiceUpdatePending>().set(ServiceUpdatePending(false));
        return;
    };
    let since = chrono::Utc::now() - chrono::TimeDelta::from_std(SERVICE_QUIET).unwrap_or_default();
    let stirred = global::<Agents>().with_untracked(|a| {
        a.0.iter().any(|x| {
            [&x.updated_at, &x.last_user_message_at]
                .into_iter()
                .filter_map(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .any(|t| t.to_utc() >= since)
        })
    });
    if stirred {
        set_timeout(SERVICE_QUIET, confirm_service_update);
        return;
    }
    global::<ServiceUpdatePending>().set(ServiceUpdatePending(false));
    replace_running_service(&running, &carried);
}

#[cfg(not(target_arch = "wasm32"))]
fn replace_running_service(running: &str, carried: &str) {
    let Some(cli) = service_cli() else { return };
    global::<ServiceUpdated>().set(ServiceUpdated(true));
    // The start is this function's, after the stop: not the one a lost
    // connection brings, which would race the stop.
    global::<AutoStart>().update(|a| a.tried = true);
    global::<Restarting>().set(Restarting(true));
    log::info!("the running service is {running}, Sophon carries {carried}: replacing it");
    notify(t("Updating the service…").into());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let home = current_space_home();
    std::thread::spawn(move || {
        let mut args = vec!["daemon".to_owned(), "stop".to_owned()];
        if let Some(home) = home {
            args.extend(["--home".to_owned(), home.to_string_lossy().into_owned()]);
        }
        if let Err(e) = std::process::Command::new(&cli).args(&args).env("PATH", service_path(&cli)).output() {
            log::warn!("stopping the older service failed: {e}");
        }
        let _ = tx.send(());
    });
    spawn(async move {
        rx.recv().await;
        // Started now; were it still up, the start says so and the
        // connection goes on with it.
        start_service();
    });
}

/// The services of this Mac's other spaces (not the one in use, which
/// `update_running_service` replaces): Sophon updated, an older one goes
/// on answering the people who connect to it. Each that is older than the
/// carried one is replaced once its space is still (`SERVICE_QUIET`), as
/// looked at every few minutes.
#[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
fn update_space_services() {
    if !local_service() {
        return;
    }
    let current = current_space_home().unwrap_or_else(crate::spaces::home_of_first);
    let mut homes: Vec<_> = spaces().iter().filter_map(|h| crate::spaces::home_of(&h.url)).collect();
    homes.push(crate::spaces::home_of_first());
    homes.retain(|h| *h != current);
    if homes.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let Some(carried) = bundled_service_version() else { return };
        for home in homes {
            let Some(running) = crate::spaces::version_of(&home) else { continue };
            if !newer_version(&carried, &running) || !crate::spaces::quiet(&home, SERVICE_QUIET) {
                continue;
            }
            log::info!("space {}: its service is {running}, Sophon carries {carried}: replacing it", home.display());
            if let Err(e) = crate::spaces::stop(&home).and_then(|()| crate::spaces::start(&home)) {
                log::warn!("space {}: {e}", home.display());
            }
        }
    });
}

/// Sets the UI's language and remembers it.
pub(crate) fn set_language(lang: crate::i18n::Lang) {
    crate::i18n::set_lang(lang);
    save_prefs();
}

pub(crate) fn queue(agent_id: &str) -> Vec<Queued> {
    global::<Queues>().with(|q| q.0.get(agent_id).cloned().unwrap_or_default())
}

/// Whether `agent_id`'s queue waits (stopped with Escape).
pub(crate) fn queue_held(agent_id: &str) -> bool {
    global::<QueueHeld>().with(|h| h.0.contains(agent_id))
}

/// Escape in the open agent's composer, as Claude Code's: while the agent
/// runs it stops it, and what is queued waits instead of being sent; once
/// more, the queued messages come back into the composer to be edited.
/// With nothing queued, twice in a row takes the last message sent back:
/// the conversation goes to before it, and its words stand in the
/// composer to be written again.
pub(crate) fn escape_composer() {
    let Some(agent) = selected_agent() else { return };
    let queued = global::<Queues>().with_untracked(|q| q.0.get(&agent.id).cloned().unwrap_or_default());
    let now = std::time::Instant::now();
    let again = global::<Escaped>().with_untracked(|e| e.0.get(&agent.id).is_some_and(|last| now.duration_since(*last) < TWICE));
    global::<Escaped>().update(|e| {
        if again {
            // The second of two is not the first of another two.
            e.0.remove(&agent.id);
        } else {
            e.0.insert(agent.id.clone(), now);
        }
    });
    if agent.is_running() {
        if !queued.is_empty() {
            global::<QueueHeld>().update(|h| {
                h.0.insert(agent.id.clone());
            });
        } else if again {
            // It was asked to stop a moment ago: its message comes back
            // once it has.
            global::<TakingBack>().update(|b| {
                b.0.insert(agent.id.clone());
            });
        }
        send(Command::Cancel(agent.id));
        return;
    }
    if queued.is_empty() {
        if again {
            take_back(&agent);
        } else if last_sent(&agent.id).is_some() {
            notify(t("Esc again to take your last message back").into());
        }
        return;
    }
    // Attachments stand as chips in the composer's text, which this would
    // replace: they are sent or removed first. Queued messages that carry
    // their own stay queued (their chips are gone from the composer).
    if !pending_images().is_empty() || !pending_files().is_empty() || queued.iter().any(|m| !m.images.is_empty() || !m.attachments.is_empty()) {
        return;
    }
    global::<Queues>().update(|q| {
        q.0.remove(&agent.id);
    });
    global::<QueueHeld>().update(|h| {
        h.0.remove(&agent.id);
    });
    let mut text = queued.iter().map(|m| m.text.as_str()).collect::<Vec<_>>().join("\n");
    let draft = draft(&agent.id);
    if !draft.trim().is_empty() {
        text.push('\n');
        text.push_str(&draft);
    }
    set_draft(&agent.id, &text);
}

/// The last message sent in `agent_id`'s open conversation that a rewind
/// can name: its id, its words, and whether it carried pictures.
fn last_sent(agent_id: &str) -> Option<(String, String, Vec<String>)> {
    global::<Timeline>().with_untracked(|t| {
        if t.agent_id.as_deref() != Some(agent_id) {
            return None;
        }
        t.items.iter().rev().find_map(|i| match i {
            Item::User { text, message_id: Some(id), images, .. } if !text.trim().is_empty() || !images.is_empty() => {
                Some((id.clone(), text.clone(), images.clone()))
            }
            _ => None,
        })
    })
}

/// Takes the last message sent back to be written again (as
/// [`edit_sent`]).
fn take_back(agent: &Agent) {
    let Some((message, text, images)) = last_sent(&agent.id) else { return };
    give_back(agent, &message, &text, &images);
}

/// Writes a message sent in the open conversation again, as T3 Code's
/// "edit from here": the conversation goes back to before it (the files
/// stay as they are: the message's own menu rewinds those), and its words
/// and pictures stand in the composer, after whatever was being typed
/// there, to be changed and sent as a new message. Not while the agent
/// works.
pub(crate) fn edit_sent(message_id: &str, text: &str, images: &[String]) {
    let Some(agent) = selected_agent() else { return };
    if agent.is_running() {
        notify(t("The agent is working: stop it first").into());
        return;
    }
    give_back(&agent, message_id, text, images);
}

/// A sent message's text without the pictures named in it (`[image.png]`).
fn without_pictures(text: &str) -> String {
    use crate::ui::shared::composer_doc::{Segment, is_image_name, segments};
    let kept: String = segments(text)
        .into_iter()
        .map(|s| match s {
            Segment::Chip(name) if is_image_name(&name) => String::new(),
            Segment::Chip(name) => format!("[{name}]"),
            Segment::Text(t) => t,
        })
        .collect();
    kept.trim().to_owned()
}

fn give_back(agent: &Agent, message_id: &str, text: &str, images: &[String]) {
    // Files waiting in the composer would be written over with its text.
    if !pending_files().is_empty() {
        notify(t("A file is waiting in the composer: send or remove it first").into());
        return;
    }
    send(Command::Rewind { agent: agent.id.clone(), message_id: message_id.to_owned(), mode: "conversation" });
    let draft = draft(&agent.id);
    // Its pictures come back as chips of their own; a file is named still.
    let text = if images.is_empty() { text.to_owned() } else { without_pictures(text) };
    set_draft(&agent.id, &if draft.trim().is_empty() { text } else { format!("{}\n\n{text}", draft.trim_end()) });
    crate::ui::shared::composer::put_back_images(&agent.id, images);
}

/// `agent` as it stands now: one whose message was asked back while it
/// worked gives it back once it has stopped.
fn take_back_once_stopped(agent: &Agent) {
    if agent.is_running() || !global::<TakingBack>().with_untracked(|b| b.0.contains(&agent.id)) {
        return;
    }
    global::<TakingBack>().update(|b| {
        b.0.remove(&agent.id);
    });
    // Only for the conversation that is open: its timeline is what names the message.
    if selected_id().as_deref() == Some(agent.id.as_str()) {
        take_back(agent);
    }
}

/// Sends queued message `index` now, into the running turn (steer), as
/// Codex's queue does; the rest stay queued.
pub(crate) fn steer_queued(agent_id: &str, index: usize) {
    let mut text = None;
    global::<Queues>().update(|q| {
        if let Some(list) = q.0.get_mut(agent_id)
            && index < list.len()
        {
            text = Some(list.remove(index));
        }
    });
    let Some(m) = text else { return };
    let running = agent(agent_id).is_some_and(|a| a.is_running());
    deliver_with(agent_id, &m.text, running.then_some("steer"), m.images, m.attachments);
}

/// Takes queued message `index` back into the composer to be changed,
/// before whatever is being written there; the rest stay queued. One
/// with pictures or files stays where it is: those stand as chips in
/// the composer's text, which only the composer that made them has.
pub(crate) fn edit_queued(agent_id: &str, index: usize) {
    use crate::ui::shared::composer_doc::{self, Chip, Kind, Part, Segment};
    let mut taken = None;
    global::<Queues>().update(|q| {
        if let Some(list) = q.0.get_mut(agent_id)
            && index < list.len()
        {
            taken = Some(list.remove(index));
        }
    });
    let Some(message) = taken else { return };
    // Its attachments wait in the composer again (a file is on the host
    // already: not sent again), each with a chip.
    let mut chips: Vec<Chip> = Vec::new();
    for image in message.images {
        let id = uuid::Uuid::new_v4().to_string();
        chips.push(Chip { id: id.clone(), kind: Kind::Image, name: image.name.clone(), mime: image.mime.clone() });
        global::<PendingImages>().update(|p| p.0.entry(agent_id.to_owned()).or_default().push(PendingImage { id, image, detached: false }));
    }
    for attachment in message.attachments {
        let field = |k: &str| attachment.get(k).and_then(serde_json::Value::as_str).unwrap_or_default().to_owned();
        let (name, mime) = (field("fileName"), field("mimeType"));
        let size = attachment.get("size").and_then(serde_json::Value::as_u64).unwrap_or(0) as usize;
        let id = uuid::Uuid::new_v4().to_string();
        chips.push(Chip { id: id.clone(), kind: Kind::File, name: name.clone(), mime: mime.clone() });
        let file = PendingFile { id, name, mime, size, attachment: Some(attachment), detached: false };
        global::<PendingFiles>().update(|p| p.0.entry(agent_id.to_owned()).or_default().push(file));
    }
    // Its words, each chip where its `[name]` stood; any not named, after.
    let mut parts: Vec<Part> = Vec::new();
    for segment in composer_doc::segments(&message.text) {
        match segment {
            Segment::Text(t) => parts.push(Part::Text(t)),
            Segment::Chip(name) => match chips.iter().position(|c| c.name.replace(['[', ']', '\n'], " ").trim() == name) {
                Some(i) => parts.push(Part::Chip(chips.remove(i))),
                None => parts.push(Part::Text(format!("[{name}]"))),
            },
        }
    }
    parts.extend(chips.into_iter().map(Part::Chip));
    match composer_doc::existing(&format!("agent:{agent_id}")) {
        Some(session) => {
            composer_doc::prepend_parts(&session, &parts);
            // The draft as the composer now holds it: the composer keeps
            // its document (chips and all) when they agree.
            let text = composer_doc::outgoing(session.state().doc()).text;
            set_draft(agent_id, &text);
        }
        // No composer made yet: its words alone, as before.
        None => {
            let words: String = parts.iter().filter_map(|p| if let Part::Text(t) = p { Some(t.as_str()) } else { None }).collect();
            let writing = draft(agent_id);
            set_draft(agent_id, &if writing.trim().is_empty() { words } else { format!("{words}\n{writing}") });
        }
    }
}

pub(crate) fn unqueue(agent_id: &str, index: usize) {
    global::<Queues>().update(|q| {
        if let Some(list) = q.0.get_mut(agent_id)
            && index < list.len()
        {
            list.remove(index);
        }
    });
}

/// The agent's slash commands, asked for once per agent.
pub(crate) fn commands(agent_id: &str) -> Vec<SlashCommand> {
    let known = global::<Commands>().with(|c| c.0.get(agent_id).cloned());
    match known {
        Some(list) => list,
        None => {
            global::<Commands>().update(|c| {
                c.0.insert(agent_id.to_owned(), vec![]);
            });
            send(Command::ListCommands(agent_id.to_owned()));
            vec![]
        }
    }
}

/// A new conversation's commands: its provider's in its folder, asked of
/// the host once and kept as a conversation's are.
pub(crate) fn draft_commands(provider: &str, cwd: &str) -> Vec<SlashCommand> {
    let key = format!("draft:{provider}:{cwd}");
    let known = global::<Commands>().with(|c| c.0.get(&key).cloned());
    match known {
        Some(list) => list,
        None => {
            global::<Commands>().update(|c| {
                c.0.insert(key.clone(), vec![]);
            });
            send(Command::ListDraftCommands { key, provider: provider.to_owned(), cwd: cwd.to_owned() });
            vec![]
        }
    }
}

/// Files and folders for an @ mention: asks the daemon when the query
/// changes and gives the last answer meanwhile.
pub(crate) fn suggestions(cwd: &str, query: &str) -> Vec<(String, bool)> {
    let (last, entries) = global::<Suggestions>().with(|s| (s.query.clone(), s.entries.clone()));
    if last != query {
        global::<Suggestions>().update(|s| s.query = query.to_owned());
        send(Command::Suggest { cwd: cwd.to_owned(), query: query.to_owned() });
    }
    entries
}

pub(crate) fn notice() -> Option<(String, Option<NoticeAction>)> {
    global::<Notice>().with(|n| n.0.as_ref().map(|(_, m, a)| (m.clone(), a.clone())))
}

pub(crate) fn run_notice_action() {
    let action = global::<Notice>().with_untracked(|n| n.0.as_ref().and_then(|(_, _, a)| a.clone()));
    dismiss_notice();
    match action {
        Some(NoticeAction::UndoArchive(id)) => send(Command::UndoArchive(id)),
        None => {}
    }
}

/// A folder of the host being browsed (the phone's add project screen).
#[derive(Clone, Default, PartialEq)]
pub(crate) struct Browse {
    pub(crate) cwd: String,
    pub(crate) loaded: bool,
    pub(crate) folders: Vec<String>,
    pub(crate) error: Option<String>,
}

pub(crate) fn browse_state() -> Browse {
    global::<Browse>().with(Clone::clone)
}

/// Lists the folders in `cwd`, an absolute path on the host.
pub(crate) fn browse(cwd: &str) {
    global::<Browse>().set(Browse { cwd: cwd.to_owned(), ..Default::default() });
    send(Command::ListDir { cwd: cwd.to_owned(), path: ".".into() });
}

/// The host's home folder, as its workspaces' paths show it
/// (`/Users/name`, `/home/name`), or `/`.
pub(crate) fn host_home() -> String {
    let paths: Vec<String> = global::<Workspaces>().with(|w| w.0.iter().map(|w| w.project_root.clone()).collect());
    paths
        .iter()
        .find_map(|p| {
            let parts: Vec<&str> = p.split('/').collect();
            (parts.len() > 2 && matches!(parts[1], "Users" | "home")).then(|| format!("/{}/{}", parts[1], parts[2]))
        })
        .unwrap_or_else(|| "/".into())
}

/// Folders on the host matching `query`: asks when the query changes and
/// gives the last answer meanwhile.
pub(crate) fn find_dirs(query: &str) -> Vec<String> {
    let (last, entries) = global::<Suggestions>().with(|s| (s.query.clone(), s.entries.clone()));
    if last != query {
        global::<Suggestions>().update(|s| s.query = query.to_owned());
        send(Command::FindDirs { query: query.to_owned() });
    }
    entries.into_iter().filter(|(_, dir)| *dir).map(|(p, _)| p).collect()
}

pub(crate) fn add_project(path: &str) {
    send(Command::AddProject(path.to_owned()));
}

pub(crate) fn create_project_dir(parent: &str, name: &str) {
    send(Command::CreateProjectDir { parent: parent.to_owned(), name: name.to_owned() });
}

pub(crate) fn rename_project(id: &str, name: &str) {
    send(Command::RenameProject { id: id.to_owned(), name: name.to_owned() });
}

pub(crate) fn remove_project(id: &str) {
    global::<Projects>().update(|p| p.0.retain(|x| x.id != id));
    send(Command::RemoveProject(id.to_owned()));
}

pub(crate) fn mark_unread(id: &str) {
    send(Command::MarkUnread(id.to_owned()));
}

pub(crate) fn form() -> Form {
    global::<Form>().with(Clone::clone)
}

pub(crate) fn draft(agent_id: &str) -> String {
    global::<Drafts>().with(|d| d.0.get(agent_id).cloned().unwrap_or_default())
}

pub(crate) fn set_draft(agent_id: &str, text: &str) {
    global::<Drafts>().update(|d| {
        d.0.insert(agent_id.to_owned(), text.to_owned());
    });
}

// -------------------------------------------------------------- navigation

#[derive(Clone, Default)]
struct HistoryState {
    search: String,
    agents: Vec<Agent>,
    loaded: bool,
}

pub(crate) fn open_history() {
    global::<Nav>().update(|n| n.screen = Screen::History);
    send(Command::WatchDiff(None));
    search_history(&global::<HistoryState>().with_untracked(|h| h.search.clone()));
}

pub(crate) fn search_history(query: &str) {
    global::<HistoryState>().update(|h| h.search = query.to_owned());
    send(Command::History { search: query.to_owned() });
}

pub(crate) fn history() -> (String, Vec<Agent>, bool) {
    global::<HistoryState>().with(|h| (h.search.clone(), h.agents.clone(), h.loaded))
}

/// Opens a session: its workspace and tab, restoring it first when archived.
pub(crate) fn open_session(agent: &Agent) {
    if agent.archived {
        send(Command::Unarchive(agent.id.clone()));
        global::<HistoryState>().update(|h| {
            if let Some(a) = h.agents.iter_mut().find(|a| a.id == agent.id) {
                a.archived = false;
            }
        });
    }
    if let Some(ws) = agent.workspace_id.clone() {
        global::<Nav>().update(|n| n.screen = Screen::Workspace(ws.clone()));
        watch_changes(&ws);
        open_tab(Tab::Agent(agent.id.clone()));
    }
}

#[derive(Clone, Default)]
struct SchedulesState {
    list: Option<Vec<crate::daemon::connection::Schedule>>,
    /// The runs of the schedules opened on the page, by schedule id.
    runs: HashMap<String, Vec<crate::daemon::connection::ScheduleRun>>,
}

pub(crate) fn open_schedules() {
    global::<Nav>().update(|n| n.screen = Screen::Schedules);
    send(Command::WatchDiff(None));
    send(Command::Schedules);
}

pub(crate) fn schedules() -> Option<Vec<crate::daemon::connection::Schedule>> {
    global::<SchedulesState>().with(|s| s.list.clone())
}

/// A schedule's runs, newest first, once asked for (`toggle_schedule_runs`).
pub(crate) fn schedule_runs(id: &str) -> Option<Vec<crate::daemon::connection::ScheduleRun>> {
    global::<SchedulesState>().with(|s| s.runs.get(id).cloned())
}

/// Shows a schedule's runs, or puts them away.
pub(crate) fn toggle_schedule_runs(id: &str) {
    let shown = global::<SchedulesState>().with_untracked(|s| s.runs.contains_key(id));
    if shown {
        global::<SchedulesState>().update(|s| {
            s.runs.remove(id);
        });
    } else {
        global::<SchedulesState>().update(|s| {
            s.runs.insert(id.to_owned(), Vec::new());
        });
        send(Command::ScheduleRuns(id.to_owned()));
    }
}

/// Opens the conversation a run started, and lists its workspace from then
/// on. The service archives a run's workspace when the run ends: that is
/// restored first (the workspace, then its agent), and the conversation
/// opens once the host lists the workspace again. Also how any conversation
/// whose workspace was archived under it opens.
pub(crate) fn open_run_agent(agent_id: &str, workspace_id: Option<&str>) {
    let workspace_id = workspace_id.map(str::to_owned).or_else(|| agent(agent_id).and_then(|a| a.workspace_id));
    let workspace_id = workspace_id.as_deref();
    let listed = agent(agent_id).and_then(|a| a.workspace_id).filter(|ws| workspace(ws).is_some());
    let Some(ws) = listed.clone().or_else(|| workspace_id.map(str::to_owned)) else {
        notify(t("That conversation is no longer listed; look in History").to_owned());
        return;
    };
    global::<KeptRuns>().update(|k| {
        if !k.0.contains(&ws) {
            k.0.push(ws.clone());
            // The last few hundred: runs opened long ago are archived again or gone.
            let extra = k.0.len().saturating_sub(300);
            k.0.drain(..extra);
        }
    });
    save_prefs();
    if listed.is_some() {
        open_workspace(&ws);
        open_tab(Tab::Agent(agent_id.to_owned()));
        return;
    }
    global::<OpenWhenListed>().set(OpenWhenListed(Some((ws.clone(), agent_id.to_owned()))));
    send(Command::UndoArchive(ws));
    send(Command::Unarchive(agent_id.to_owned()));
    notify(t("Restoring the conversation…").to_owned());
}

/// Opens the run's conversation that was waiting for its workspace.
fn open_when_listed() {
    let Some((ws, agent)) = global::<OpenWhenListed>().with_untracked(|o| o.0.clone()) else { return };
    if workspace(&ws).is_some() {
        global::<OpenWhenListed>().set(OpenWhenListed(None));
        open_workspace(&ws);
        open_tab(Tab::Agent(agent));
        global::<RestoredOpens>().update(|r| r.0 += 1);
    }
}

pub(crate) fn schedule_op(id: &str, op: &'static str) {
    send(Command::ScheduleOp { id: id.to_owned(), op });
}

/// A command tried from the automation editor: on its way, or how it went.
#[derive(Clone, Default, PartialEq)]
pub(crate) enum Trial {
    #[default]
    None,
    Running,
    /// Whether it ended well, the end of what it wrote, and how long it took.
    Done { ok: bool, output: String, took_ms: u64 },
}

pub(crate) fn trial() -> Trial {
    global::<Trial>().get()
}

/// The editor opened on another automation, or the command changed: what
/// the last try said is not about this one.
pub(crate) fn reset_trial() {
    if global::<Trial>().with_untracked(|trial| *trial != Trial::None && *trial != Trial::Running) {
        global::<Trial>().set(Trial::None);
    }
}

/// Runs `command` once on the host, in `cwd`, as an automation would;
/// nothing is kept of it.
pub(crate) fn try_command(command: &str, cwd: &str) {
    if command.trim().is_empty() || global::<Trial>().with_untracked(|trial| *trial == Trial::Running) {
        return;
    }
    global::<Trial>().set(Trial::Running);
    send(Command::TryCommand { command: command.trim().to_owned(), cwd: cwd.to_owned() });
}

/// What the schedule's form asks beyond its prompt and cadence.
pub(crate) struct ScheduleExtras {
    pub cwd: String,
    pub worktree: bool,
    pub probe: String,
    pub reply: String,
    pub integration: String,
    pub trigger: String,
    pub trigger_options: Vec<(String, String)>,
    pub plugin: String,
    pub template: String,
    pub options: Vec<(String, String)>,
    pub command: String,
    pub daily_limit: Option<u32>,
    /// What it runs on was picked again in the editor.
    pub repicked: bool,
}

/// The integrations and plugins on the host; none before it said.
#[derive(Clone, Default)]
struct PluginsState {
    list: Vec<crate::daemon::connection::Plugin>,
    /// Those whose setup is underway, and why the last one of each failed.
    busy: std::collections::HashSet<String>,
    failed: HashMap<String, String>,
    /// Those whose settings are open on the page: kept here, since a
    /// change of one redraws its card.
    open: std::collections::HashSet<String>,
    /// The choices asked of a plugin for a parameter, by plugin and
    /// parameter: none while they are on their way.
    choices: HashMap<(String, String), Option<Result<Vec<crate::daemon::connection::PluginChoice>, String>>>,
    /// What the automation open in the editor says for what its trigger
    /// and its plugin's automation ask, by what each is kept under
    /// (`ParamOf::key`): kept with it when saved.
    drafts: HashMap<String, String>,
    /// Those that come with Sophon and were removed: id, name and which
    /// of the two it is.
    away: Vec<(String, String, crate::daemon::connection::PluginKind)>,
}

pub(crate) fn plugins() -> Vec<crate::daemon::connection::Plugin> {
    global::<PluginsState>().with(|s| s.list.clone())
}

pub(crate) fn load_plugins() {
    send(Command::Plugins);
}

pub(crate) fn open_extensions() {
    global::<Nav>().update(|n| n.screen = Screen::Extensions);
    load_plugins();
}

pub(crate) fn open_plugins() {
    global::<Nav>().update(|n| n.screen = Screen::Plugins);
    send(Command::WatchDiff(None));
}

/// Installs a plugin from a git address, or a folder of the host.
pub(crate) fn add_plugin(source: &str) {
    if !source.trim().is_empty() {
        send(Command::AddPlugin(source.trim().to_owned()));
    }
}

/// How an integration's settings handed on begin (the service's own word).
const EXPORTED: &str = "sophon-integration:";

/// What was typed where an integration is added: a line of settings
/// someone handed on, else where to install one from.
pub(crate) fn add_or_import_plugin(typed: &str) {
    let typed = typed.trim();
    if typed.contains(EXPORTED) {
        send(Command::ImportPlugin(typed.to_owned()));
    } else {
        add_plugin(typed);
    }
}

/// The integrations that come with Sophon and were removed.
pub(crate) fn plugins_away(kind: crate::daemon::connection::PluginKind) -> Vec<(String, String)> {
    global::<PluginsState>().with(|s| s.away.iter().filter(|(.., of)| *of == kind).map(|(id, name, _)| (id.clone(), name.clone())).collect())
}

pub(crate) fn enable_plugin(id: &str, enabled: bool) {
    send(Command::EnablePlugin { id: id.to_owned(), enabled });
}

pub(crate) fn restore_plugin(id: &str) {
    send(Command::RestorePlugin(id.to_owned()));
}

/// The integration's own settings, copied as a line to hand on.
pub(crate) fn export_plugin(id: &str) {
    send(Command::ExportPlugin(id.to_owned()));
}

/// The integration or plugin `id` as a file, saved on this device once
/// the service made it: `settings` is `all`, `plain` (none of the
/// secrets) or `none`; `schedule` an automation made with it, to go along.
pub(crate) fn pack_plugin(id: &str, settings: &'static str, schedule: Option<String>) {
    send(Command::PackPlugin { id: id.to_owned(), settings, schedule });
}

/// A file someone handed on, chosen on this device: read by the service
/// and shown (`Modal::TakeIn`) before any of it is installed.
pub(crate) fn choose_handed_file() {
    spawn_detached(async move {
        let picked = pick_files(nsh_core::picker::FilePickRequest::new(false, 1)).await;
        let Some(file) = picked.into_iter().next() else { return };
        let bytes = file.data.bytes().to_vec();
        // As large as the service takes, carried whole in a message.
        if bytes.len() > 8 * 1024 * 1024 {
            notify(t("That file is too large to be one of Sophon's").to_owned());
            return;
        }
        send(Command::UnpackPlugin(bytes));
    });
}

/// Installs the file read under `token`; or lets go of it.
pub(crate) fn install_handed(token: &str) {
    send(Command::InstallPlugin(token.to_owned()));
}

pub(crate) fn discard_handed(token: &str) {
    send(Command::DiscardPlugin(token.to_owned()));
}

/// The automation that came with a file just installed, for the
/// automations page to open filled in.
#[derive(Clone, Default)]
struct Handed(Option<crate::daemon::connection::HandedAutomation>);

/// That automation, while the automations page has not taken it.
pub(crate) fn handed_automation() -> Option<crate::daemon::connection::HandedAutomation> {
    global::<Handed>().with(|h| h.0.clone())
}

pub(crate) fn take_handed_automation() {
    global::<Handed>().update(|h| h.0 = None);
}

pub(crate) fn remove_plugin(id: &str) {
    send(Command::RemovePlugin(id.to_owned()));
}

pub(crate) fn update_plugin(id: &str) {
    send(Command::UpdatePlugin(id.to_owned()));
}

pub(crate) fn set_plugin_params(id: &str, values: Vec<(String, String)>) {
    send(Command::SetPluginParams { id: id.to_owned(), values });
}

/// Runs the plugin's setup on the host: its browser opens there.
pub(crate) fn setup_plugin(id: &str) {
    global::<PluginsState>().update(|s| {
        s.busy.insert(id.to_owned());
        s.failed.remove(id);
    });
    send(Command::SetupPlugin(id.to_owned()));
}

pub(crate) fn plugin_busy(id: &str) -> bool {
    global::<PluginsState>().with(|s| s.busy.contains(id))
}

pub(crate) fn plugin_open(id: &str) -> bool {
    global::<PluginsState>().with(|s| s.open.contains(id))
}

pub(crate) fn toggle_plugin_open(id: &str, open: bool) {
    global::<PluginsState>().update(|s| {
        if open {
            s.open.insert(id.to_owned());
        } else {
            s.open.remove(id);
        }
    });
}

/// Asks `id` for the choices of `param`.
pub(crate) fn load_plugin_choices(id: &str, param: &crate::daemon::connection::PluginParam) {
    global::<PluginsState>().update(|s| {
        s.choices.insert((id.to_owned(), param.of.key(&param.name)), None);
    });
    send(Command::PluginOptions { id: id.to_owned(), name: param.name.clone(), of: param.of.clone() });
}

/// Those choices: none while they are on their way.
pub(crate) fn plugin_choices(id: &str, param: &crate::daemon::connection::PluginParam) -> Option<Result<Vec<crate::daemon::connection::PluginChoice>, String>> {
    global::<PluginsState>().with(|s| s.choices.get(&(id.to_owned(), param.of.key(&param.name))).cloned().flatten())
}

/// What the automation in the editor says for the parameter kept under
/// `name` (`ParamOf::key`): none while it has not said, and what its
/// manifest gives stands.
pub(crate) fn option_draft(name: &str) -> Option<String> {
    global::<PluginsState>().with(|s| s.drafts.get(name).cloned())
}

pub(crate) fn set_option_draft(name: &str, value: String) {
    global::<PluginsState>().update(|s| {
        s.drafts.insert(name.to_owned(), value);
    });
}

/// The editor opened on another automation: what the last one said goes.
pub(crate) fn reset_option_drafts(said: Vec<(String, String)>) {
    global::<PluginsState>().update(|s| s.drafts = said.into_iter().collect());
}

pub(crate) fn plugin_failed(id: &str) -> Option<String> {
    global::<PluginsState>().with(|s| s.failed.get(id).cloned())
}

fn schedule_of(name: String, prompt: String, cadence: String, extras: ScheduleExtras) -> crate::daemon::connection::NewSchedule {
    let ScheduleExtras { cwd, worktree, probe, reply, integration, trigger, trigger_options, plugin, template, options, command, daily_limit, repicked } = extras;
    let f = form();
    let provider = if f.provider.is_empty() { "claude".to_owned() } else { f.provider };
    crate::daemon::connection::NewSchedule {
        name,
        prompt,
        cadence,
        timezone: crate::cadence::local_zone(),
        cwd,
        provider,
        model: f.model,
        worktree,
        // The mode the editor shows, which is the composer's own: auto
        // where none was chosen, since nobody is there to answer a run.
        // Left to a plugin to say, for an automation made from it.
        mode: f.mode.or_else(|| plugin.is_empty().then(|| "auto".to_owned())),
        probe,
        reply,
        integration,
        trigger,
        trigger_options,
        plugin,
        template,
        options,
        command,
        daily_limit,
        repicked,
    }
}

pub(crate) fn create_schedule(name: String, prompt: String, cadence: String, extras: ScheduleExtras) {
    send(Command::CreateSchedule(schedule_of(name, prompt, cadence, extras)));
}

/// Changes a schedule; its agent and model stay as they were.
pub(crate) fn update_schedule(id: &str, name: String, prompt: String, cadence: String, extras: ScheduleExtras) {
    send(Command::UpdateSchedule { id: id.to_owned(), to: schedule_of(name, prompt, cadence, extras) });
}

#[derive(Clone, Default)]
struct DaemonConfig(Option<serde_json::Value>);

pub(crate) fn daemon_config() -> Option<serde_json::Value> {
    global::<DaemonConfig>().with(|c| c.0.clone())
}

/// Sets `pointer` (`/autoArchiveAfterMerge`) to `value`, shown at once and
/// sent as a patch.
pub(crate) fn set_daemon_config(pointer: &str, value: serde_json::Value) {
    let patch = config_patch(pointer, value.clone());
    let keys: Vec<&str> = pointer.trim_start_matches('/').split('/').collect();
    global::<DaemonConfig>().update(|c| {
        if let Some(cfg) = c.0.as_mut() {
            let mut node = cfg;
            for (i, k) in keys.iter().enumerate() {
                if i + 1 == keys.len() {
                    node[*k] = value.clone();
                } else {
                    node = &mut node[*k];
                }
            }
        }
    });
    send(Command::SetConfig(patch));
}

/// The patch that sets only `pointer` to `value`: `/a/b` and 1 make
/// `{"a":{"b":1}}`. The daemon merges it, so every other key stays.
fn config_patch(pointer: &str, value: serde_json::Value) -> serde_json::Value {
    let mut patch = serde_json::json!({});
    let mut node = &mut patch;
    for k in pointer.trim_start_matches('/').split('/') {
        node = &mut node[k];
    }
    *node = value;
    patch
}

/// Where the daemon keeps the model that names chats and branches
/// (`agents.metadataGeneration`): an ordered list it tries, empty for its
/// own choice.
const TEXT_GENERATION: &str = "/metadataGeneration/providers";

/// The value [`TEXT_GENERATION`] takes for `choice` (provider, model):
/// that one model, or none (the daemon's default).
fn text_generation_value(choice: Option<(&str, &str)>) -> serde_json::Value {
    match choice {
        Some((provider, model)) => serde_json::json!([{ "provider": provider, "model": model }]),
        None => serde_json::json!([]),
    }
}

/// The model the daemon writes titles with: (provider, model), or `None`
/// for its default.
pub(crate) fn text_generation_model() -> Option<(String, String)> {
    let config = daemon_config()?;
    let first = config.pointer(&format!("{TEXT_GENERATION}/0"))?;
    let provider = first.get("provider")?.as_str()?.to_owned();
    let model = first.get("model").and_then(|m| m.as_str()).unwrap_or_default().to_owned();
    Some((provider, model))
}

/// Sets the model the daemon writes titles with; `None` gives the choice
/// back to the daemon. A refused model is never sent.
pub(crate) fn set_text_generation_model(choice: Option<(&str, &str)>) {
    if let Some((provider, model)) = choice
        && refuse_model(provider, model)
    {
        return;
    }
    set_daemon_config(TEXT_GENERATION, text_generation_value(choice));
}

// ------------------------------------------------------------------ agents

/// Providers' diagnostics (binary, version, login), by provider id.
/// `wanted`: the Agents page is open, so new providers get theirs too.
#[derive(Clone, Default)]
struct Diagnostics {
    map: HashMap<String, crate::daemon::agents::Diagnostic>,
    wanted: bool,
}

pub(crate) fn diagnostic(id: &str) -> Option<crate::daemon::agents::Diagnostic> {
    global::<Diagnostics>().with(|d| d.map.get(id).cloned())
}

/// Asks every provider for its diagnostic: the Agents page shows them.
pub(crate) fn load_diagnostics() {
    global::<Diagnostics>().update(|d| d.wanted = true);
    for p in global::<Providers>().with_untracked(|p| p.0.clone()) {
        send(Command::ProviderDiagnostic(p.id));
    }
}

/// The host's home folder for agent config folders: from Claude Code's
/// config folder there, this machine's own when the host is this machine,
/// else as the workspaces' paths show it.
pub(crate) fn agent_home() -> Option<String> {
    let from_claude = global::<Diagnostics>().with(|d| {
        d.map
            .values()
            .filter_map(|x| x.login.as_ref()?.config_dir.as_deref())
            .find_map(crate::daemon::agents::home_from_config_dir)
    });
    from_claude.or_else(|| {
        if !on_this_mac() {
            return None;
        }
        std::env::var("HOME").ok().filter(|h| h.starts_with('/'))
    })
    .or_else(|| Some(host_home()).filter(|h| h != "/"))
}

/// Every provider id the host knows, in the list or only in the config.
pub(crate) fn provider_ids() -> Vec<String> {
    let mut ids: Vec<String> = providers().into_iter().map(|p| p.id).collect();
    if let Some(cfg) = daemon_config()
        && let Some(map) = cfg.get("providers").and_then(serde_json::Value::as_object)
    {
        ids.extend(map.keys().cloned());
    }
    ids
}

/// Sends a providers patch, merged into the shown config at once; the
/// daemon answers with the whole config and the list refreshes after.
pub(crate) fn patch_providers(patch: serde_json::Value) {
    global::<DaemonConfig>().update(|c| {
        if let Some(cfg) = c.0.as_mut() {
            if let Some(remove) = patch.get("removeProviders").and_then(serde_json::Value::as_array)
                && let Some(map) = cfg.get_mut("providers").and_then(serde_json::Value::as_object_mut)
            {
                for id in remove.iter().filter_map(serde_json::Value::as_str) {
                    map.remove(id);
                }
            }
            if let Some(add) = patch.get("providers").and_then(serde_json::Value::as_object) {
                for (id, fields) in add {
                    let entry = &mut cfg["providers"][id.as_str()];
                    if !entry.is_object() {
                        *entry = serde_json::json!({});
                    }
                    if let (Some(e), Some(f)) = (entry.as_object_mut(), fields.as_object()) {
                        e.extend(f.clone());
                    }
                }
            }
        }
    });
    send(Command::PatchProviders(patch));
}

thread_local! {
    /// The command patches sent for the apps' CLIs, by host and provider:
    /// each is sent once, so an agent that stays unavailable on the app's
    /// CLI is not patched over and over.
    static BUNDLED_SENT: RefCell<std::collections::HashSet<String>> = RefCell::new(std::collections::HashSet::new());
}

/// Claude Code and Codex not installed for the service, on this Mac, run
/// from the CLI their desktop app carries ([`crate::bundled_cli`]); a
/// command already there follows the app's updates.
fn use_bundled_clis() {
    if !on_this_mac() {
        return;
    }
    let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else { return };
    let list = global::<Providers>().with_untracked(|p| p.0.clone());
    let config = global::<DaemonConfig>().with_untracked(|c| c.0.clone());
    let host = current_host().map(|h| h.url).unwrap_or_default();
    for id in ["claude", "codex"] {
        let Some(p) = list.iter().find(|p| p.id == id) else { continue };
        let unavailable = p.enabled && p.status == "unavailable";
        if config.is_none() {
            // The config says whether the command is someone's own: ask
            // for it first, and come back with it.
            if unavailable && crate::bundled_cli::find(id).is_some() {
                send(Command::GetConfig);
                return;
            }
            continue;
        }
        let Some(patch) = crate::bundled_cli::patch_for(id, unavailable, config.as_ref(), &home) else { continue };
        if !BUNDLED_SENT.with_borrow_mut(|sent| sent.insert(format!("{host} {patch}"))) {
            continue;
        }
        log::info!("{id}: its command follows the desktop app's CLI");
        if patch["providers"][id]["command"][0].as_str().is_some_and(|c| c.starts_with('/')) {
            let bin = std::path::PathBuf::from(patch["providers"][id]["command"][0].as_str().unwrap_or_default());
            if crate::bundled_cli::in_an_app(id, &bin) {
                notify(tf("{} runs from its desktop app: it is not installed on its own", &[&p.label]));
            } else {
                notify(tf("{} was not on the service's PATH: Sophon found it and pointed the service at it", &[&p.label]));
            }
        }
        patch_providers(patch);
    }
}

/// What the Agents section reads: the host's config and the diagnostics.
pub(crate) fn load_agents() {
    send(Command::GetConfig);
    load_diagnostics();
}

/// A local agent CLI's update: how it was installed, the newest version that
/// way, and an update under way or failed. By the binary the service runs,
/// which instances of one CLI share.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct AgentUpdate {
    pub(crate) install: Option<crate::agent_update::Install>,
    pub(crate) latest: Option<String>,
    pub(crate) updating: bool,
    pub(crate) error: Option<String>,
}

#[derive(Clone, Default)]
struct AgentUpdates(HashMap<String, AgentUpdate>);

/// The update of the CLI at `path`, while the host is this computer.
pub(crate) fn agent_update(path: &str) -> Option<AgentUpdate> {
    if !on_this_mac() {
        return None;
    }
    global::<AgentUpdates>().with(|u| u.0.get(path).cloned())
}

/// Looks up the newest version of the CLI at `path`, once a run: a network
/// or Homebrew call, on a thread of its own.
#[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
fn check_agent_update(path: String) {
    if !on_this_mac() || global::<AgentUpdates>().with_untracked(|u| u.0.contains_key(&path)) {
        return;
    }
    let real = std::fs::canonicalize(&path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| path.clone());
    let install = crate::agent_update::install_of(&real);
    global::<AgentUpdates>().update(|u| {
        u.0.insert(path.clone(), AgentUpdate { install: install.clone(), ..Default::default() });
    });
    let Some(install) = install else { return };
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let _ = tx.send(crate::agent_update::latest(&install));
    });
    spawn_detached(async move {
        // Not found is not shown: the row only offers what it knows.
        if let Some(Ok(latest)) = rx.recv().await {
            global::<AgentUpdates>().update(|u| {
                if let Some(e) = u.0.get_mut(&path) {
                    e.latest = Some(latest);
                }
            });
        }
    });
}

#[cfg(any(target_os = "ios", target_os = "android", target_arch = "wasm32"))]
fn check_agent_update(_path: String) {}

/// Where a provider's sign-in from Sophon is ([`sign_in`]).
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum SignIn {
    /// Asked for; no page yet.
    Starting,
    /// Waiting for the person on the page `url`, with the `code` to type
    /// there for a device-code sign-in; `paste`: a reply can be pasted back;
    /// `code_login`: the Antigravity page shows a code to paste back.
    Waiting { url: String, code: Option<String>, paste: bool, code_login: bool },
    /// Code/callback received; verifying access and loading models.
    Verifying,
    /// Signed in.
    Done,
    Failed(String),
}

#[derive(Clone, Default)]
struct SignIns(HashMap<String, SignIn>);

/// How the sign-in Sophon started for `provider` is going, if it started one.
pub(crate) fn sign_in_state(provider: &str) -> Option<SignIn> {
    global::<SignIns>().with(|s| s.0.get(provider).cloned())
}

/// Signs Codex provider `provider` in to ChatGPT by Codex's own sign-in
/// (as T3 Code does): its page opens in this computer's browser, which
/// Codex waits for on the host; on another computer than the host, with a
/// code typed on the page (`device`).
pub(crate) fn sign_in(provider: &str, device: bool) {
    global::<SignIns>().update(|s| {
        s.0.insert(provider.to_owned(), SignIn::Starting);
    });
    send(Command::ProviderLogin { provider: provider.to_owned(), device });
}

/// Hands the address a Google sign-in's page went to (pasted, from a
/// device other than the host) to the CLI waiting for it on the host.
pub(crate) fn sign_in_reply(provider: &str, url: &str) {
    send(Command::ProviderLoginReply { provider: provider.to_owned(), url: url.trim().to_owned() });
}

/// Ends the sign-in under way for `provider`.
pub(crate) fn cancel_sign_in(provider: &str) {
    global::<SignIns>().update(|s| {
        s.0.remove(provider);
    });
    send(Command::ProviderLoginCancel(provider.to_owned()));
}

/// Forgets how the last sign-in for `provider` went.
pub(crate) fn clear_sign_in(provider: &str) {
    global::<SignIns>().update(|s| {
        s.0.remove(provider);
    });
}

/// Signs `provider` out through its CLI's native logout.
pub(crate) fn sign_out(provider: &str) {
    clear_sign_in(provider);
    send(Command::ProviderLogout(provider.to_owned()));
}

/// Updates the CLI at `path` the way it was installed, then asks the
/// providers again for their versions. This computer's only.
#[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
pub(crate) fn update_agent(path: &str) {
    if !on_this_mac() {
        return;
    }
    let mut install = None;
    global::<AgentUpdates>().update(|u| {
        if let Some(e) = u.0.get_mut(path).filter(|e| !e.updating) {
            install = e.install.clone();
            if install.is_some() {
                e.updating = true;
                e.error = None;
            }
        }
    });
    let Some(install) = install else { return };
    let (path, binary) = (path.to_owned(), path.to_owned());
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let _ = tx.send(crate::agent_update::run_update(&install, &binary));
    });
    spawn_detached(async move {
        let result = rx.recv().await.unwrap_or_else(|| Err("stopped".into()));
        global::<AgentUpdates>().update(|u| {
            if let Some(e) = u.0.get_mut(&path) {
                e.updating = false;
                e.error = result.as_ref().err().cloned();
            }
        });
        if result.is_ok() {
            refresh_agents();
        }
    });
}

#[cfg(any(target_os = "ios", target_os = "android", target_arch = "wasm32"))]
pub(crate) fn update_agent(_path: &str) {}

/// An agent's CLI being installed by Sophon (`agent_update::install_cli`),
/// by provider: under way, or why it failed.
#[derive(Clone, Default, PartialEq)]
pub(crate) struct AgentInstall {
    pub(crate) running: bool,
    pub(crate) error: Option<String>,
}

#[derive(Clone, Default)]
struct AgentInstalls(HashMap<String, AgentInstall>);

pub(crate) fn agent_install(provider: &str) -> Option<AgentInstall> {
    global::<AgentInstalls>().with(|i| i.0.get(provider).cloned())
}

/// Installs `provider`'s CLI on this Mac, then asks the providers again:
/// the service is pointed at what was installed.
#[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
pub(crate) fn install_agent(provider: &str) {
    if !on_this_mac() || agent_install(provider).is_some_and(|i| i.running) {
        return;
    }
    let id = provider.to_owned();
    global::<AgentInstalls>().update(|i| {
        i.0.insert(id.clone(), AgentInstall { running: true, error: None });
    });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let which = id.clone();
    std::thread::spawn(move || {
        let _ = tx.send(crate::agent_update::install_cli(&which));
    });
    spawn_detached(async move {
        let result = rx.recv().await.unwrap_or_else(|| Err("stopped".into()));
        global::<AgentInstalls>().update(|i| {
            i.0.insert(id.clone(), AgentInstall { running: false, error: result.as_ref().err().cloned() });
        });
        if result.is_ok() {
            // Found again where it now is, even if it was looked for before.
            BUNDLED_SENT.with_borrow_mut(|sent| sent.clear());
            refresh_agents();
        }
    });
}

#[cfg(any(target_os = "ios", target_os = "android", target_arch = "wasm32"))]
pub(crate) fn install_agent(_provider: &str) {}

/// Opens Terminal on `command` (an agent's own sign-in, which asks in the
/// browser and waits there): a script of its own, so the window says what
/// it runs and closes nothing of the user's.
pub(crate) fn run_in_terminal(command: &str) {
    #[cfg(target_os = "macos")]
    {
        let path = std::env::temp_dir().join("sophon-sign-in.command");
        let script = format!("#!/bin/bash\nclear\necho '{}'\necho\n{}\necho\necho 'Done: you can close this window and go back to Sophon.'\n", command.replace('\'', ""), command);
        if std::fs::write(&path, script).is_ok() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700));
            let _ = std::process::Command::new("/usr/bin/open").arg(&path).spawn();
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = command;
}

/// Asks the providers again, and their diagnostics.
pub(crate) fn refresh_agents() {
    global::<Diagnostics>().update(|d| d.map.clear());
    send(Command::RefreshProviders);
    load_diagnostics();
}

#[derive(Clone, Default)]
struct LabelCatalog(Vec<(String, String)>);

pub(crate) fn labels() -> Vec<(String, String)> {
    global::<LabelCatalog>().with(|l| l.0.clone())
}

pub(crate) fn label_color(name: &str) -> String {
    global::<LabelCatalog>().with(|l| l.0.iter().find(|(n, _)| n == name).map(|(_, c)| c.clone()).unwrap_or_else(|| "violet".into()))
}

pub(crate) fn set_label(workspace_id: &str, name: &str, color: &str, assigned: bool) {
    global::<Workspaces>().update(|w| {
        if let Some(ws) = w.0.iter_mut().find(|w| w.id == workspace_id) {
            ws.labels.retain(|l| l != name);
            if assigned {
                ws.labels.push(name.to_owned());
            }
        }
    });
    send(Command::AssignLabel { workspace: workspace_id.to_owned(), name: name.to_owned(), color: color.to_owned(), assigned });
}

pub(crate) fn update_daemon() {
    send(Command::UpdateDaemon);
    notify(t("Updating the service…").into());
}

pub(crate) fn recover_workspace(id: &str) {
    send(Command::RecoverWorkspace(id.to_owned()));
}

/// A restart is under way: the next connection says it is done.
#[derive(Clone, Copy, Default)]
struct Restarting(bool);

/// Has the service read `agent_id`'s record again: what was written to it
/// outside Sophon shows (`follow`).
#[cfg_attr(any(target_os = "ios", target_os = "android", target_arch = "wasm32"), allow(dead_code))]
pub(crate) fn reload_agent(agent_id: &str) {
    send(Command::Reload(agent_id.to_owned()));
}

pub(crate) fn restart_daemon() {
    log::info!("restarting the service (asked in Settings)");
    global::<Restarting>().set(Restarting(true));
    send(Command::RestartDaemon);
    notify(t("Restarting the service…").into());
}

pub(crate) fn open_settings() {
    send(Command::GetConfig);
    load_diagnostics();
    global::<Nav>().update(|n| n.screen = Screen::Settings);
    send(Command::WatchDiff(None));
}

pub(crate) fn go_home() {
    global::<Nav>().update(|n| *n = Nav::default());
    send(Command::WatchDiff(None));
}

/// At launch, the workspace (and agent) open last, once the workspaces are
/// known; not on the phone, whose home is its lists.
fn restore_last_open() {
    if crate::ui::kit::MOBILE {
        return;
    }
    let (ws, agent, done) = global::<LastOpen>().with_untracked(|l| (l.workspace.clone(), l.agent.clone(), l.done));
    if done || screen() != Screen::Home {
        return;
    }
    global::<LastOpen>().update(|l| l.done = true);
    let Some(ws) = ws.filter(|id| workspace(id).is_some()) else { return };
    open_workspace(&ws);
    if let Some(agent) = agent.filter(|a| self::agent(a).is_none_or(|a| a.workspace_id.as_deref() == Some(ws.as_str()))) {
        open_tab(Tab::Agent(agent));
    }
}

pub(crate) fn open_workspace(id: &str) {
    global::<LastOpen>().update(|l| {
        l.workspace = Some(id.to_owned());
        l.done = true;
    });
    let tab = workspace_agents(id).into_iter().last().map(|a| Tab::Agent(a.id)).unwrap_or(Tab::Draft);
    global::<Nav>().update(|n| n.screen = Screen::Workspace(id.to_owned()));
    watch_changes(id);
    open_tab(tab);
    if workspace(id).is_some_and(|w| matches!(w.status.as_str(), "attention" | "needs_input")) {
        send(Command::ClearAttention(id.to_owned()));
    }
}

fn watch_changes(workspace_id: &str) {
    let Some(cwd) = workspace(workspace_id).map(|w| w.directory) else { return };
    if global::<FileTree>().with_untracked(|t| t.cwd != cwd) {
        global::<Files>().update(|f| f.0.clear());
    }
    if global::<Git>().with_untracked(|g| g.cwd != cwd) {
        global::<Git>().update(|g| *g = Git { cwd: cwd.clone(), ..Default::default() });
    }
    send(Command::GitStatus(cwd.clone()));
    if global::<Terminals>().with_untracked(|t| t.cwd != cwd) {
        global::<Terminals>().update(|t| *t = Terminals { cwd: cwd.clone(), list: vec![] });
        send(Command::WatchTerminals { cwd: cwd.clone(), workspace_id: workspace_id.to_owned() });
    }
    if global::<Changes>().with_untracked(|c| c.cwd != cwd) {
        global::<Changes>().update(|c| *c = Changes { cwd: cwd.clone(), ..Default::default() });
    }
    send(Command::WatchDiff(Some(cwd)));
}

pub(crate) fn open_tab(tab: Tab) {
    if let Tab::Agent(id) = &tab {
        global::<LastOpen>().update(|l| l.agent = Some(id.clone()));
        save_prefs();
        // Looked at: its finished turn is seen. The workspace's own mark
        // is cleared as it opens (`open_workspace`); the agent's was not,
        // and its count stayed in the lists (the phone's above all).
        if agent(id).is_some_and(|a| a.requires_attention && a.pending.is_empty()) {
            global::<Agents>().update(|list| {
                if let Some(a) = list.0.iter_mut().find(|a| &a.id == id) {
                    a.requires_attention = false;
                    a.attention_reason = None;
                }
            });
            send(Command::ClearAgentAttention(id.clone()));
        }
    }
    let agent_id = match &tab {
        Tab::Agent(id) => Some(id.clone()),
        Tab::Draft | Tab::Diff(_) | Tab::File(_) | Tab::Subagent(..) => None,
    };
    if let Tab::Subagent(parent, id) = &tab {
        send(Command::SubagentTimeline { parent: parent.clone(), id: id.clone() });
    }
    if matches!(tab, Tab::Diff(_) | Tab::File(_) | Tab::Subagent(..)) {
        global::<Nav>().update(|n| n.tab = tab);
        return;
    }
    batch(|| {
        global::<Nav>().update(|n| n.tab = tab.clone());
        global::<Timeline>().update(|t| {
            *t = Timeline { agent_id: agent_id.clone(), ..Default::default() };
            // This device's copy of its last page at once; the host then
            // says what came since.
            if let Some((mut items, older, cursor)) = agent_id.as_deref().and_then(crate::daemon::connection::cached_timeline) {
                crate::sent_pictures::restore(&mut items);
                *t = Timeline { agent_id: agent_id.clone(), items, older, cursor, loaded: true, syncing: true, ..Default::default() };
            }
        });
        if tab == Tab::Draft {
            reset_form(current_workspace().map(|w| w.directory));
        }
    });
    if let Some(id) = agent_id {
        send(Command::Open(id.clone()));
        send(Command::Subagents(id.clone()));
        send(Command::BackgroundWork(id));
    }
}

#[derive(Clone, Default)]
struct SubagentState {
    by_parent: HashMap<String, Vec<crate::daemon::connection::Subagent>>,
    timelines: HashMap<String, Vec<Item>>,
}
#[derive(Clone, Default)]
struct Background(HashMap<String, Vec<crate::daemon::connection::BackgroundItem>>);

/// The agent whose ended sub-agents the user asked to see (the agent's
/// menu): they are listed over the composer only while one runs.
#[derive(Clone, Default)]
struct SubagentsShown(Option<String>);

pub(crate) fn subagents_shown(parent: &str) -> bool {
    global::<SubagentsShown>().with(|s| s.0.as_deref() == Some(parent))
}

pub(crate) fn toggle_subagents(parent: &str) {
    global::<SubagentsShown>().update(|s| s.0 = if s.0.as_deref() == Some(parent) { None } else { Some(parent.to_owned()) });
}

pub(crate) fn subagents(parent: &str) -> Vec<crate::daemon::connection::Subagent> {
    global::<SubagentState>().with(|s| s.by_parent.get(parent).cloned().unwrap_or_default())
}

pub(crate) fn subagent(parent: &str, id: &str) -> Option<crate::daemon::connection::Subagent> {
    subagents(parent).into_iter().find(|s| s.id == id)
}

pub(crate) fn subagent_items(id: &str) -> Option<Vec<Item>> {
    global::<SubagentState>().with(|s| s.timelines.get(id).cloned())
}

pub(crate) fn background(agent: &str) -> Vec<crate::daemon::connection::BackgroundItem> {
    global::<Background>().with(|b| b.0.get(agent).cloned().unwrap_or_default())
}

pub(crate) fn stop_background(agent: &str, item: &str, token: &str) {
    send(Command::StopBackground { agent: agent.to_owned(), item: item.to_owned(), token: token.to_owned() });
}

/// A new conversation in project `path`, at once: a blank chat whose
/// first message makes it (the project's + and ⌘T).
pub(crate) fn new_chat_in(path: String) {
    // Its project shows open, the new conversation's row in it.
    let root = path.trim_end_matches('/').to_owned();
    if let Some(p) = projects().into_iter().find(|p| p.root_path.trim_end_matches('/') == root)
        && is_collapsed(&p.id)
    {
        toggle_collapsed(&p.id);
    }
    open_new_workspace(Some(path));
    edit_form(|f| f.scoped = true);
    // Ready to type in.
    set_timeout(std::time::Duration::from_millis(80), || {
        if let Some(session) = crate::ui::shared::composer_doc::existing("form") {
            session.focus();
        }
    });
}

/// ⌘T: a new conversation in the open conversation's project, else the New
/// workspace screen.
pub(crate) fn new_chat_here() {
    let root = current_workspace().map(|w| if w.project_root.is_empty() { w.directory } else { w.project_root }).filter(|r| !r.is_empty());
    let scoped_path = form().scoped.then(|| form().path).filter(|_| screen() == Screen::NewWorkspace);
    match root.or(scoped_path) {
        Some(root) => new_chat_in(root),
        None => open_new_workspace(None),
    }
}

pub(crate) fn open_new_workspace(project_path: Option<String>) {
    global::<Nav>().update(|n| n.screen = Screen::NewWorkspace);
    send(Command::WatchDiff(None));
    let path = project_path.or_else(|| {
        rows().into_iter().find_map(|r| match r {
            Row::Project(p) if !p.root_path.is_empty() => Some(p.root_path),
            _ => None,
        })
    });
    reset_form(path);
}

// -------------------------------------------------------------------- form

fn default_provider(list: &[Provider], current: &str) -> String {
    if list.iter().any(|p| p.id == current && p.available()) {
        return current.to_owned();
    }
    list.iter()
        .find(|p| p.available() && p.id == "claude")
        .or_else(|| list.iter().find(|p| p.available()))
        .map(|p| p.id.clone())
        .unwrap_or_else(|| "claude".into())
}

/// Fills the provider's defaults (model, its thinking level, mode).
/// The `provider/` prefixes of models a gateway serves from a subscription
/// signed in to another client (Magpie's signed-in agents as providers).
pub(crate) const SUBSCRIPTION_PREFIXES: &[&str] =
    &["claude", "codex", "copilot", "devin", "grok", "cursor", "gemini", "antigravity", "qoder"];

/// Not allowed: a Claude model through a subscription. Claude's own outside
/// Claude Code (`claude/…` through a gateway: Anthropic counts it as another
/// client's use of the subscription), or another client's (`copilot/claude-…`,
/// `cursor/claude-…`: that account answers for it). A Claude model on an API
/// key, through any gateway, stays allowed.
pub(crate) fn forbidden_model(model_id: &str, label: &str) -> bool {
    let Some((prefix, rest)) = model_id.split_once('/') else { return false };
    if !SUBSCRIPTION_PREFIXES.contains(&prefix) {
        return false;
    }
    let claude = |s: &str| {
        let s = s.to_lowercase();
        s.contains("claude") || s.split(|c: char| !c.is_alphanumeric()).any(|w| matches!(w, "opus" | "sonnet" | "haiku" | "fable"))
    };
    prefix == "claude" || claude(rest) || claude(label)
}

/// Whether `provider`'s `model` is refused ([`forbidden_model`]); says so.
fn refuse_model(provider_id: &str, model: &str) -> bool {
    let label = provider(provider_id).and_then(|p| p.model(model).map(|m| m.label.clone())).unwrap_or_default();
    if forbidden_model(model, &label) {
        notify(t("Claude models run only in Claude Code, on your own Claude account: not through another client's subscription").into());
        return true;
    }
    false
}

fn apply_provider_defaults(f: &mut Form) {
    let Some(p) = provider(&f.provider) else { return };
    // A refused default gives way to the first allowed model.
    let model = p
        .default_model()
        .filter(|m| !forbidden_model(&m.id, &m.label))
        .or_else(|| p.models.iter().find(|m| !forbidden_model(&m.id, &m.label)))
        .cloned();
    f.model = model.as_ref().map(|m| m.id.clone());
    f.thinking = model.and_then(|m| m.default_thinking.or_else(|| m.thinking.first().map(|t| t.id.clone())));
    f.mode = p.default_mode.clone().or_else(|| p.modes.first().map(|m| m.id.clone()));
}

fn reset_form(path: Option<String>) {
    let list = providers();
    // A prompt link's text starts this new draft.
    let prompt = take_prompt_link_text().unwrap_or_default();
    // The default chosen in Settings, where it can be had; else the one
    // used last, else the agent's own.
    let chosen = default_model().and_then(|d| default_choice(&list, offered_models, &d));
    global::<Form>().update(|f| {
        if let Some((provider, model, thinking)) = chosen {
            *f = Form { path: path.clone().unwrap_or_default(), provider, prompt, ..Default::default() };
            apply_provider_defaults(f);
            (f.model, f.thinking) = (Some(model), thinking);
            return;
        }
        let provider = default_provider(&list, &f.provider);
        let keep = f.provider == provider && f.model.is_some();
        let (model, mode, thinking) = (f.model.clone(), f.mode.clone(), f.thinking.clone());
        *f = Form { path: path.clone().unwrap_or_default(), provider, prompt, ..Default::default() };
        if keep {
            (f.model, f.mode, f.thinking) = (model, mode, thinking);
        } else {
            apply_provider_defaults(f);
        }
    });
    refresh_draft_features();
}

pub(crate) fn edit_form(change: impl FnOnce(&mut Form)) {
    global::<Form>().update(change);
}

fn refresh_draft_features() {
    let f = form();
    if f.provider.is_empty() || f.path.is_empty() {
        return;
    }
    send(Command::ProviderFeatures { provider: f.provider, cwd: f.path, model: f.model, mode: f.mode });
}

/// The features the composer shows: the open agent's, or the draft's.
pub(crate) fn features(live: bool) -> Vec<crate::daemon::model::Feature> {
    if live {
        return selected_agent().map(|a| a.features).unwrap_or_default();
    }
    form().features
}

pub(crate) fn set_feature(live: bool, id: &str, value: serde_json::Value) {
    let apply = |list: &mut Vec<crate::daemon::model::Feature>| {
        if let Some(f) = list.iter_mut().find(|f| f.id == id) {
            match (&mut f.value, &value) {
                (Ok(on), serde_json::Value::Bool(b)) => *on = *b,
                (Err((v, _)), serde_json::Value::String(s)) => *v = Some(s.clone()),
                _ => {}
            }
        }
    };
    if live {
        let Some(agent) = selected_id() else { return };
        global::<Agents>().update(|a| {
            if let Some(ag) = a.0.iter_mut().find(|x| x.id == agent) {
                apply(&mut ag.features);
            }
        });
        send(Command::SetFeature { agent, id: id.to_owned(), value });
    } else {
        edit_form(|f| apply(&mut f.features));
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Control {
    Provider(String),
    Model(String),
    Mode(String),
    Thinking(String),
}

/// The controls the composer shows: the open agent's, or the form's.
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Controls {
    pub(crate) provider: String,
    pub(crate) model: Option<String>,
    pub(crate) mode: Option<String>,
    pub(crate) thinking: Option<String>,
    /// Modes of the live agent (they can differ from the provider's list).
    pub(crate) modes: Vec<crate::daemon::model::Opt>,
    pub(crate) live: bool,
}

pub(crate) fn controls(live: bool) -> Controls {
    if live {
        if let Some(a) = selected_agent() {
            let modes = if a.modes.is_empty() {
                provider(&a.provider).map(|p| p.modes).unwrap_or_default()
            } else {
                a.modes.clone()
            };
            return Controls {
                provider: a.provider,
                model: a.model,
                mode: a.mode_id,
                thinking: a.thinking_id,
                modes,
                live: true,
            };
        }
    }
    let f = form();
    Controls {
        modes: provider(&f.provider).map(|p| p.modes).unwrap_or_default(),
        provider: f.provider,
        model: f.model,
        mode: f.mode,
        thinking: f.thinking,
        live: false,
    }
}

pub(crate) fn set_control(live: bool, change: Control) {
    if let Control::Model(m) = &change {
        let provider_id = if live { selected_agent().map(|a| a.provider).unwrap_or_default() } else { form().provider };
        if refuse_model(&provider_id, m) {
            return;
        }
    }
    let refresh = !live && matches!(change, Control::Provider(_) | Control::Model(_));
    if live {
        let Some(agent_id) = selected_id() else { return };
        // Shown at once; the daemon's agent_update confirms it.
        global::<Agents>().update(|list| {
            if let Some(a) = list.0.iter_mut().find(|a| a.id == agent_id) {
                match &change {
                    Control::Model(m) => a.model = Some(m.clone()),
                    Control::Mode(m) => a.mode_id = Some(m.clone()),
                    Control::Thinking(t) => a.thinking_id = Some(t.clone()),
                    Control::Provider(_) => {}
                }
            }
        });
        match change {
            Control::Model(model) => send(Command::SetModel { agent_id, model }),
            Control::Mode(mode) => send(Command::SetMode { agent_id, mode }),
            Control::Thinking(t) => send(Command::SetThinking { agent_id, thinking: Some(t) }),
            Control::Provider(_) => {}
        }
        return;
    }
    edit_form(|f| match change {
        Control::Provider(p) => {
            f.provider = p;
            apply_provider_defaults(f);
        }
        Control::Model(m) => {
            // The agent's own list knows its levels (a model the service's
            // list lacks too); the service's otherwise.
            let local = local_models(&f.provider).and_then(|l| l.into_iter().find(|x| x.id == m));
            let model = provider(&f.provider).and_then(|p| p.model(&m).cloned());
            f.model = Some(m);
            if let Some(local) = local.filter(|l| !l.thinking.is_empty()) {
                if !local.thinking.iter().any(|(id, _)| Some(id) == f.thinking.as_ref()) {
                    f.thinking = local.default_thinking.or_else(|| local.thinking.first().map(|(id, _)| id.clone()));
                }
            } else if let Some(model) = model {
                if !model.thinking.iter().any(|t| Some(&t.id) == f.thinking.as_ref()) {
                    f.thinking = model.default_thinking.or_else(|| model.thinking.first().map(|t| t.id.clone()));
                }
            }
        }
        Control::Mode(m) => f.mode = Some(m),
        Control::Thinking(t) => f.thinking = Some(t),
    });
    if refresh {
        refresh_draft_features();
    }
}

/// A message as a name: its first line with words, without what came with
/// it (another conversation's words, the attachments named in it:
/// `[image.png]`) and without runs of spaces. `None` for a message of
/// attachments alone.
fn as_name(text: &str) -> Option<String> {
    use crate::ui::shared::composer_doc::{Segment, segments};
    let text = crate::notes::body(text).split(crate::ui::shared::timeline::CONTEXT_MARK).next().unwrap_or("");
    let words: String = segments(text)
        .into_iter()
        .map(|s| match s {
            Segment::Text(t) => t,
            Segment::Chip(_) => " ".to_owned(),
        })
        .collect();
    let line = words.lines().map(str::trim).find(|l| !l.is_empty())?;
    let line: String = line.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(line.chars().take(120).collect())
}

/// A conversation's name in its lists. It is named once, when it begins
/// (by what is first said in it), and keeps that name; a name someone
/// gives it takes its place for good.
pub(crate) fn conversation_title(a: &Agent) -> String {
    if a.named {
        return a.title.clone();
    }
    as_name(&a.title).unwrap_or_else(|| a.title.clone())
}

/// What the sidebar calls conversation `a`: its workspace's name when it is
/// the workspace's only conversation (the sidebar shows the workspace),
/// its own title when there are several.
pub(crate) fn conversation_name(a: &Agent) -> String {
    let Some(ws) = a.workspace_id.as_deref().and_then(workspace) else { return a.title.clone() };
    // A name given to it holds over its workspace's.
    if a.named {
        return a.title.clone();
    }
    let siblings = workspace_agents(&ws.id).iter().filter(|x| !x.archived && x.parent_id.is_none() && !is_hidden_run(x)).count();
    if siblings <= 1 && !ws.name.trim().is_empty() { ws.name } else { conversation_title(a) }
}

/// The name of the project conversation `a` is in.
pub(crate) fn project_name_of(a: &Agent) -> Option<String> {
    let ws = a.workspace_id.as_deref().and_then(workspace)?;
    projects().into_iter().find(|p| p.id == ws.project_id).map(|p| p.name)
}

/// Another conversation's words, for a message that mentions it: its last
/// messages as this device keeps them (the user's and the agent's, not
/// its calls), and where its whole record is on the computer it ran on,
/// for the agent to read more.
pub(crate) fn conversation_context(agent_id: &str) -> Option<String> {
    let a = agent(agent_id)?;
    const MESSAGES: usize = 12;
    const EACH: usize = 1200;
    let items = crate::daemon::connection::cached_timeline(agent_id).map(|t| t.0).unwrap_or_default();
    let mut lines: Vec<String> = items
        .iter()
        .rev()
        .filter_map(|i| match i {
            Item::User { text, .. } => Some(("user", text)),
            Item::Assistant { text, .. } => Some(("assistant", text)),
            _ => None,
        })
        .filter(|(_, t)| !t.trim().is_empty())
        .take(MESSAGES)
        .map(|(who, t)| {
            let t = t.trim();
            let cut: String = t.chars().take(EACH).collect();
            format!("[{who}] {cut}{}", if cut.len() < t.len() { "…" } else { "" })
        })
        .collect();
    lines.reverse();
    let record = a.session_id.as_deref().map(|sid| match a.provider.as_str() {
        "claude" => {
            let folder: String = a.cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
            format!("~/.claude/projects/{folder}/{sid}.jsonl (Claude Code's record, one JSON object a line)")
        }
        "codex" => format!("the file under ~/.codex/sessions whose name ends in {sid}.jsonl (Codex's record)"),
        _ => format!("session {sid} of {}", a.provider),
    });
    let mut out = format!("--- The conversation \"{}\" ({} in {}), which this message refers to:\n", conversation_name(&a), a.provider, a.cwd);
    if lines.is_empty() {
        out.push_str("(None of its messages are at hand here.)\n");
    } else {
        out.push_str(&lines.join("\n"));
        out.push('\n');
    }
    if let Some(record) = record {
        out.push_str(&format!("Its whole record: {record}\n"));
    }
    out.push_str("---");
    Some(out)
}

/// Starts the form's agent: in the open workspace (draft tab), or in a new
/// workspace (new-workspace screen).
pub(crate) fn submit_form() {
    let f = form();
    if f.busy {
        return;
    }
    // A conversation runs in its project's folder: with none chosen, Return
    // says so rather than doing nothing.
    if f.path.trim().is_empty() {
        notify(t("Choose a project first: the conversation runs in its folder").into());
        return;
    }
    if f.provider.is_empty() {
        notify(t("Choose an agent first").into());
        return;
    }
    if f.model.as_deref().is_some_and(|m| refuse_model(&f.provider, m)) {
        return;
    }
    if uploading() {
        notify(t("Wait for the files to finish uploading").into());
        return;
    }
    let workspace_id = match screen() {
        Screen::Workspace(id) => Some(id),
        _ => None,
    };
    edit_form(|f| {
        f.busy = true;
        f.error = None;
    });
    // The first message's pictures, kept by its words: the host makes its id.
    let images = take_images();
    let thumbs: Vec<String> = images.iter().map(|i| format!("data:{};base64,{}", i.mime, i.data)).collect();
    crate::sent_pictures::keep_for_text(&f.prompt, &thumbs);
    send(Command::CreateAgent(CreateAgent {
        workspace_id,
        path: f.path.trim().to_owned(),
        worktree: f.worktree,
        base_branch: f.base_branch.clone(),
        branch_name: Some(f.branch_name.clone()),
        provider: f.provider,
        model: f.model,
        mode: f.mode,
        thinking: f.thinking,
        prompt: f.prompt,
        images,
        attachments: take_files(),
        context: f.context.map(|(c, _)| c),
        features: f
            .features
            .iter()
            .map(|ft| {
                (ft.id.clone(), match &ft.value {
                    Ok(on) => serde_json::Value::Bool(*on),
                    Err((v, _)) => v.clone().map(serde_json::Value::String).unwrap_or(serde_json::Value::Null),
                })
            })
            .collect(),
    }));
}

// ---------------------------------------------------------- notes

/// Each conversation's notes on its replies, waiting for the next message.
#[derive(Clone, Default, PartialEq)]
struct Notes(HashMap<String, Vec<crate::notes::Note>>);

/// Conversation `agent`'s notes waiting (tracked).
pub(crate) fn notes(agent: &str) -> Vec<crate::notes::Note> {
    global::<Notes>().with(|n| n.0.get(agent).cloned().unwrap_or_default())
}

/// Adds a note to the open conversation's next message.
pub(crate) fn add_note(note: crate::notes::Note) {
    let Some(agent) = selected_id() else { return };
    global::<Notes>().update(|n| n.0.entry(agent).or_default().push(note));
}

pub(crate) fn remove_note(agent: &str, index: usize) {
    global::<Notes>().update(|n| {
        if let Some(list) = n.0.get_mut(agent)
            && index < list.len()
        {
            list.remove(index);
        }
    });
}

/// The notes sent go; the drafts stay for the next message.
pub(crate) fn clear_sent_notes(agent: &str) {
    global::<Notes>().update(|n| {
        if let Some(list) = n.0.get_mut(agent) {
            list.retain(|note| note.draft);
            if list.is_empty() {
                n.0.remove(agent);
            }
        }
    });
}

pub(crate) fn set_note(agent: &str, index: usize, note: crate::notes::Note) {
    global::<Notes>().update(|n| {
        if let Some(slot) = n.0.get_mut(agent).and_then(|list| list.get_mut(index)) {
            *slot = note;
        }
    });
}

// ---------------------------------------------------------- agent actions

thread_local! {
    /// How the next message goes while the agent runs, chosen for it alone
    /// (the composer's menu), over the setting.
    static SEND_NEXT_AS: std::cell::Cell<Option<SendBehavior>> = const { std::cell::Cell::new(None) };
}

/// Sends the next message `behavior`'s way, whatever the setting says.
pub(crate) fn send_next_as(behavior: SendBehavior) {
    SEND_NEXT_AS.set(Some(behavior));
}

/// Drops a way chosen for the next message that it did not take.
pub(crate) fn forget_send_next() {
    SEND_NEXT_AS.set(None);
}

/// Sends the next message the other way from the setting (Shift+Cmd+Enter,
/// as Lody's): queued where Return steers or interrupts, into the turn
/// where Return queues.
pub(crate) fn send_next_inverted() {
    send_next_as(match settings().send_behavior {
        SendBehavior::Steer | SendBehavior::Interrupt => SendBehavior::Queue,
        SendBehavior::Queue => SendBehavior::Steer,
    });
}

pub(crate) fn send_message(text: &str) -> bool {
    let text = text.trim();
    let Some(agent) = selected_agent() else { return false };
    if text.is_empty() && pending_images().is_empty() && pending_files().is_empty() {
        return false;
    }
    if uploading() {
        notify(t("Wait for the files to finish uploading").into());
        return false;
    }
    // A message sent sets a waiting queue going again, after it.
    global::<QueueHeld>().update(|h| {
        h.0.remove(&agent.id);
    });
    let behavior = SEND_NEXT_AS.take().unwrap_or(settings().send_behavior);
    // A pending permission must be answered first; queueing would wait forever.
    if agent.is_running() && behavior == SendBehavior::Queue && agent.pending.is_empty() {
        let queued = Queued { text: text.to_owned(), images: take_images(), attachments: take_files() };
        global::<Queues>().update(|q| q.0.entry(agent.id.clone()).or_default().push(queued));
        return true;
    }
    deliver(&agent.id, text, agent.is_running().then_some(match behavior {
        SendBehavior::Steer => "steer",
        SendBehavior::Interrupt | SendBehavior::Queue => "interrupt",
    }));
    true
}

fn deliver(agent_id: &str, text: &str, behavior: Option<&'static str>) {
    let mine = image_key() == agent_id;
    let images = if mine { take_images() } else { vec![] };
    let attachments = if mine { take_files() } else { vec![] };
    deliver_with(agent_id, text, behavior, images, attachments);
}

/// [`deliver`] with the pictures and files given (a queued message's own).
fn deliver_with(agent_id: &str, text: &str, behavior: Option<&'static str>, images: Vec<ImageInput>, attachments: Vec<serde_json::Value>) {
    let mut shown = text.to_owned();
    // A file the text does not name where its chip stood (a message
    // queued before, a draft kept as text) is named after it.
    for a in &attachments {
        if let Some(name) = a.get("fileName").and_then(serde_json::Value::as_str)
            && !text.contains(&format!("[{name}]"))
        {
            shown.push_str(&format!("\n📎 {name}"));
        }
    }
    // Shown at once under the id the host echoes it back with, which then
    // replaces nothing and adds nothing (the echo has the text alone).
    let message_id = uuid::Uuid::new_v4().to_string();
    let thumbs: Vec<String> = images.iter().map(|i| format!("data:{};base64,{}", i.mime, i.data)).collect();
    // On disk too: the host's history has the text alone.
    crate::sent_pictures::keep(&message_id, text, &thumbs);
    let mut shown_here = false;
    global::<Timeline>().update(|t| {
        if t.agent_id.as_deref() == Some(agent_id) {
            t.items.push(Item::User { text: shown.trim().to_owned(), message_id: Some(message_id.clone()), images: thumbs, at: None });
            shown_here = true;
        }
    });
    if shown_here {
        scroll_timeline_to_end();
    }
    send(Command::Send { agent_id: agent_id.to_owned(), text: text.to_owned(), behavior, images, attachments, message_id });
}

/// A system notification when an agent starts needing you while you look
/// elsewhere; the press opens it. A turn that ends on screen is read as it
/// ends (`next` loses its unread mark); one that ends elsewhere is told only
/// if it is still unread a moment later (not opened here or on another
/// device meanwhile).
fn notify_attention(next: &mut Agent) {
    use crate::daemon::push::{self, Reason};
    let before = agent(&next.id);
    // What a schedule ran on its own, and a sub-agent's turns (its parent's
    // business), ask for nobody's eyes.
    if next.parent_id.is_some() || is_hidden_run(next) {
        return;
    }
    // Only what is new and unseen: an approval, or a result the service
    // marks unread (`push::reason`); and not the agent on screen.
    let Some(why) = push::reason(before.as_ref(), next) else { return };
    if why != Reason::Permission && on_screen(&next.id) {
        next.requires_attention = false;
        next.attention_reason = None;
        send(Command::ClearAgentAttention(next.id.clone()));
        return;
    }
    // The phones hear of it from the service (`push`), the app open or not.
    // The computer's push says it to this phone already.
    if cfg!(target_os = "ios") && push_served() {
        return;
    }
    if why == Reason::Permission {
        show_attention(next, why);
        return;
    }
    let id = next.id.clone();
    set_timeout(UNREAD_GRACE, move || {
        if let Some(now) = agent(&id).filter(|a| a.requires_attention && a.pending.is_empty() && !on_screen(&a.id)) {
            show_attention(&now, why);
        }
    });
}

/// How long a finished turn waits before it is told: long enough for
/// another device that has it open to mark it read.
const UNREAD_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);

/// Whether `id` is the conversation shown, with Sophon the app in front.
fn on_screen(id: &str) -> bool {
    selected_id().as_deref() == Some(id) && lifecycle_active()
}

/// Says why `agent` wants you, as the settings say (`Notifications`): a
/// finished turn always, never, or only while Sophon is not the app in
/// front (the default); the rest when asked for.
fn show_attention(agent: &Agent, why: crate::daemon::push::Reason) {
    use crate::daemon::push::Reason;
    let s = settings();
    let show = match why {
        Reason::Finished => match s.notify_finished {
            NotifyWhen::Always => true,
            NotifyWhen::Away => !lifecycle_active(),
            NotifyWhen::Never => false,
        },
        Reason::Permission => s.notify_approval.0 && !on_screen(&agent.id),
        Reason::Attention => s.notify_attention.0,
    };
    if !show {
        return;
    }
    let body = match why {
        Reason::Permission => tf("Waiting for your approval: {}", &[agent.pending.first().map(|p| p.title.as_str()).unwrap_or_default()]),
        Reason::Finished => t("Finished its turn").to_owned(),
        Reason::Attention => t("Needs your attention").to_owned(),
    };
    let n = nsh_core::notifications::Notification::new(format!("agent:{}", agent.id), agent.title.clone(), body)
        .silent(!s.notify_sound.0);
    let _ = show_notification(n);
}

/// What the phone knows of its push notifications: Apple's token for it
/// (once Apple gave one), and whether the computer in use sends them (it
/// has a gateway).
#[derive(Clone, Default)]
struct PushState {
    token: Option<String>,
    served: bool,
}

/// Whether the computer in use sends this phone push notifications now.
pub(crate) fn push_served() -> bool {
    global::<PushState>().with(|p| p.served && p.token.as_ref().is_some_and(|t| !t.is_empty())) && settings().push.0
}

/// Whether the phone wants push notifications, and whether they hide what
/// they are about: told to the computer at once.
pub(crate) fn set_push(on: bool, hide: bool) {
    edit_settings(|s| {
        s.push = PushWanted(on);
        s.push_hide = hide;
    });
    push_register_now();
}

/// Which kinds of news the phone wants pushed: told to the computer at once.
pub(crate) fn set_push_events(events: crate::daemon::push::Events) {
    edit_settings(|s| s.push_events = events);
    push_register_now();
}

/// Tells the computer in use what this phone wants of push notifications
/// (`docs/push.md`), once Apple gave the phone a token.
fn push_register_now() {
    let Some(token) = global::<PushState>().with_untracked(|p| p.token.clone()) else { return };
    let mut s = global::<Settings>().with_untracked(Clone::clone);
    if s.push_device.is_empty() {
        s.push_device = uuid::Uuid::new_v4().simple().to_string();
        let id = s.push_device.clone();
        edit_settings(|s| s.push_device = id);
    }
    #[cfg(target_os = "ios")]
    let env = crate::platform::ios_push::environment();
    #[cfg(not(target_os = "ios"))]
    let env = "production";
    send(Command::PushRegister {
        device: s.push_device,
        token: if s.push.0 { token } else { String::new() },
        env: env.to_owned(),
        lang: if crate::i18n::is_zh() { "zh" } else { "en" }.to_owned(),
        hide: s.push_hide,
        events: s.push_events,
    });
}

/// The phone's push notifications (`platform::ios_push`): a press opens
/// its agent, Apple's token goes to the computer, and the agent on screen
/// is not notified about over itself.
#[cfg(target_os = "ios")]
pub(crate) fn start_push() {
    use crate::platform::ios_push;
    ios_push::install();
    // Computers forgotten here that have not heard it yet.
    ios_push::retry_forgotten();
    if let Some(mut presses) = ios_push::presses() {
        spawn_detached(async move {
            while let Some(id) = presses.recv().await {
                if let Some(agent_id) = id.strip_prefix("agent:") {
                    // The list may not be here yet (the press started the
                    // app): kept until the agent is known.
                    global::<PressedAgent>().update(|p| p.0 = Some(agent_id.to_owned()));
                    open_pressed_agent();
                }
            }
        });
    }
    if let Some(mut tokens) = ios_push::tokens() {
        spawn_detached(async move {
            while let Some(token) = tokens.recv().await {
                global::<PushState>().update(|p| p.token = Some(token));
                push_register_now();
            }
        });
    }
    // Apple's token once the user allows notifications (asked on the
    // first launch).
    spawn_detached(async move {
        if request_notification_permission().await == nsh_core::notifications::NotificationPermission::Granted {
            ios_push::register();
        }
    });
    effect(|| {
        let on = selected_id().filter(|_| lifecycle_active() && matches!(screen(), Screen::Workspace(_)));
        ios_push::set_on_screen(on);
    });
}

/// The agent of a pressed notification, until it can be opened.
#[derive(Clone, Default)]
struct PressedAgent(Option<String>);

/// Opens the agent a notification's press named, once it is known here.
fn open_pressed_agent() {
    let Some(id) = global::<PressedAgent>().with_untracked(|p| p.0.clone()) else { return };
    if let Some(a) = agent(&id) {
        global::<PressedAgent>().update(|p| p.0 = None);
        open_session(&a);
    }
}

/// The mark each plan limit was last seen at (`push::limit_mark`), by its
/// key: a push says a limit once as it passes 80% and 95%.
#[cfg_attr(any(target_arch = "wasm32", target_os = "ios"), allow(dead_code))]
#[derive(Clone, Default)]
struct LimitMarks(HashMap<String, u32>);

/// The paired phones hear when a plan limit of this computer passes 80%
/// or 95%, with when it runs out at the pace so far.
fn push_limits(list: &[crate::daemon::connection::ProviderUsage]) {
    #[cfg(not(any(target_arch = "wasm32", target_os = "ios")))]
    {
        use crate::daemon::push;
        use crate::usage::{self, limits};
        if !is_desktop() || !on_this_mac() {
            return;
        }
        let history = untracked(limit_history);
        let now = usage::now();
        let mut news: Vec<(String, u32, Option<String>)> = Vec::new();
        global::<LimitMarks>().update(|marks| {
            for p in list {
                for w in &p.windows {
                    let Some(pct) = w.used else { continue };
                    let key = limit_key(p, w);
                    let mark = push::limit_mark(pct);
                    if push::limit_news(marks.0.insert(key.clone(), mark), mark) {
                        let resets = w.resets_at.as_deref().and_then(usage::parse::rfc3339);
                        let points = history.windows.get(&key).map(Vec::as_slice).unwrap_or_default();
                        let out = limits::forecast(limits::current_window(points, resets), now, pct, resets, limits::window_length(&w.id, &w.label));
                        news.push((format!("{} · {}", p.name, w.label), pct.round() as u32, out.map(|at| usage::time_label(at, &usage::local_offset))));
                    }
                }
            }
        });
        // The service of this space sends it to its phones.
        for (label, percent, ends) in news {
            send(Command::PushUsage { label, percent, ends });
        }
    }
    #[cfg(any(target_arch = "wasm32", target_os = "ios"))]
    let _ = list;
}

/// The plan limits are read as the service connects and every ten minutes
/// after: the composer shows them (`composer::limits_chip`), and on this
/// Mac the paired phones hear of one near its end (`push_limits`), with
/// the usage page closed.
/// The clock the status bar's times left read: moved each minute.
#[derive(Clone, Copy, Default, PartialEq)]
struct Minute(i64);

pub(crate) fn minute() -> i64 {
    global::<Minute>().with(|m| m.0)
}

fn watch_minute() {
    fn again() {
        set_timeout(std::time::Duration::from_secs(60), || {
            global::<Minute>().set(Minute(crate::usage::now()));
            again();
        });
    }
    Owner::detached().run(again);
}

pub(crate) fn watch_limits() {
    watch_minute();
    effect(|| {
        let url = match conn() {
            Conn::Connected { url, .. } => Some(url),
            _ => None,
        };
        if url.is_some() {
            untracked(|| send(Command::Usage));
        }
    });
    fn again() {
        set_timeout(std::time::Duration::from_secs(10 * 60), || {
            if matches!(conn(), Conn::Connected { .. }) {
                send(Command::Usage);
            }
            again();
        });
    }
    Owner::detached().run(again);
}

/// Back in the foreground after being away: the connection is checked at
/// once, or tried again now if it was down (`Command::Resume`), instead of
/// after the ping timeout or the wait between attempts.
pub(crate) fn watch_resume() {
    thread_local! {
        /// When the app left the foreground (ms), while it is away.
        static AWAY_SINCE: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
    }
    effect(|| {
        let active = lifecycle_active();
        if !active {
            AWAY_SINCE.with(|a| {
                if a.get().is_none() {
                    a.set(Some(now_ms()));
                }
            });
        } else if let Some(since) = AWAY_SINCE.with(|a| a.take()) {
            let away = std::time::Duration::from_millis((now_ms() - since).max(0) as u64);
            untracked(|| send(Command::Resume { away }));
        }
    });
}

/// The device's network (`platform::network`): `None` until it is known,
/// or where there is no monitor.
#[derive(Clone, Copy, Default, PartialEq)]
struct Network(Option<bool>);

/// Whether the device has a network; `true` when unknown.
pub(crate) fn network_online() -> bool {
    global::<Network>().with(|n| n.0 != Some(false))
}

/// The device's network as it changes: the connection checks itself or
/// tries again at once when it does (`Command::NetworkChanged`), and the
/// strip says when the device is offline.
pub(crate) fn watch_network() {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    if let Some(mut changes) = crate::platform::network::watch() {
        spawn_detached(async move {
            let mut last: Option<crate::platform::network::NetState> = None;
            while let Some(state) = changes.recv().await {
                global::<Network>().set(Network(Some(state.online)));
                // The first is how it is, not a change: said, so the LAN is
                // looked for first on Wi-Fi.
                match last {
                    None => send(Command::NetworkChanged { online: state.online, wifi: state.wifi, first: true }),
                    Some(l) if l != state => {
                        log::info!("network changed: {state:?}");
                        send(Command::NetworkChanged { online: state.online, wifi: state.wifi, first: false });
                    }
                    _ => {}
                }
                last = Some(state);
            }
        });
    }
}

fn lifecycle_active() -> bool {
    matches!(lifecycle(), nsh_core::element::Lifecycle::Active)
}

/// Tells this Mac's service whether Sophon is in front, as it changes and
/// every half minute while it is: a turn's end is not pushed to the phones
/// while someone is here using it (`push` in the service, which also asks
/// the Mac whether it was used lately).
pub(crate) fn watch_presence() {
    if !is_desktop() || cfg!(target_arch = "wasm32") {
        return;
    }
    let tell = || {
        if on_this_mac() {
            send(Command::Presence { front: lifecycle_active() });
        }
    };
    effect(move || {
        lifecycle();
        untracked(tell);
    });
    spawn(async move {
        loop {
            nsh_core::element::timer(std::time::Duration::from_secs(30)).await;
            if lifecycle_active() {
                tell();
            }
        }
    });
}

/// Opens the agent a pressed notification names.
#[cfg_attr(target_os = "ios", allow(dead_code))]
pub(crate) fn watch_notification_presses() {
    spawn(async move {
        loop {
            let id = next_notification_press().await;
            if let Some(agent_id) = id.strip_prefix("agent:")
                && let Some(a) = agent(agent_id)
            {
                open_session(&a);
            }
        }
    });
}

/// Sends the next queued message once its agent stops running.
fn flush_queue(agent: &Agent) {
    if agent.is_running() || global::<QueueHeld>().with_untracked(|h| h.0.contains(&agent.id)) {
        return;
    }
    let next = global::<Queues>().with_untracked(|q| q.0.get(&agent.id).and_then(|l| l.first().cloned()));
    if let Some(m) = next {
        global::<Queues>().update(|q| {
            if let Some(list) = q.0.get_mut(&agent.id) {
                list.remove(0);
            }
        });
        deliver_with(&agent.id, &m.text, None, m.images, m.attachments);
    }
}

pub(crate) fn answer_permission(permission_id: &str, allow: bool, action_id: Option<String>) {
    answer_permission_with(permission_id, allow, action_id, None);
}

pub(crate) fn answer_permission_with(
    permission_id: &str,
    allow: bool,
    action_id: Option<String>,
    updated_input: Option<serde_json::Value>,
) {
    let Some(agent_id) = selected_id() else { return };
    global::<Agents>().update(|a| {
        if let Some(agent) = a.0.iter_mut().find(|a| a.id == agent_id) {
            agent.pending.retain(|p| p.id != permission_id);
        }
    });
    send(Command::Permit { agent_id, permission_id: permission_id.to_owned(), allow, action_id, updated_input });
}

/// Sends the open conversation's last message again: after its turn
/// failed, or while Claude Code waits to retry a failed request (which it
/// interrupts). The text alone: pictures and files are not sent again.
pub(crate) fn retry_last() {
    let Some(agent) = selected_agent() else { return };
    let text = global::<Timeline>().with_untracked(|t| {
        if t.agent_id.as_deref() != Some(agent.id.as_str()) {
            return None;
        }
        t.items.iter().rev().find_map(|i| match i {
            Item::User { text, .. } if !text.trim().is_empty() => Some(text.clone()),
            _ => None,
        })
    });
    let Some(text) = text else { return };
    deliver_with(&agent.id, &text, agent.is_running().then_some("interrupt"), vec![], vec![]);
}

pub(crate) fn stop_selected() {
    if let Some(id) = selected_id() {
        send(Command::Cancel(id));
    }
}

pub(crate) fn archive_agent(id: &str) {
    send(Command::Archive(id.to_owned()));
}

/// The scan for projects to bring in: none yet (looking), or what it found.
#[derive(Clone, Default)]
struct ImportScan(Option<Result<Vec<crate::daemon::connection::ImportProject>, String>>);

/// What the scan for projects to bring in found, once it has.
pub(crate) fn import_projects() -> Option<Result<Vec<crate::daemon::connection::ImportProject>, String>> {
    global::<ImportScan>().with(|s| s.0.clone())
}

/// Looks again for projects to bring in from Claude Code's and Codex's
/// history (as T3 Code does).
pub(crate) fn scan_import_projects() {
    global::<ImportScan>().set(ImportScan(None));
    send(Command::ImportProjects);
}

/// The projects to bring in, as T3 Code groups them: by repository (every
/// clone and worktree of one `origin` together; a working tree without
/// one by itself), each group's label its repository's name, else its
/// folder's; then the folders that are no repository. Indexes into
/// `projects`, in their order (the newest first).
pub(crate) fn import_groups(projects: &[crate::daemon::connection::ImportProject]) -> (Vec<(String, Vec<usize>)>, Vec<usize>) {
    let mut groups: Vec<(String, String, Vec<usize>)> = Vec::new();
    let mut other = Vec::new();
    for (i, p) in projects.iter().enumerate() {
        if !p.git {
            other.push(i);
            continue;
        }
        let key = p.remote_key.clone().unwrap_or_else(|| format!("path:{}", p.path));
        match groups.iter_mut().find(|(k, _, _)| *k == key) {
            Some((_, _, of)) => of.push(i),
            None => groups.push((key, p.repository.clone().unwrap_or_else(|| p.title.clone()), vec![i])),
        }
    }
    (groups.into_iter().map(|(_, label, of)| (label, of)).collect(), other)
}

/// The projects picked to begin with, as T3 Code picks them: those Sophon
/// does not have (`known` folders) active in the last two weeks; else all
/// it does not have; else all.
pub(crate) fn import_defaults(
    projects: &[crate::daemon::connection::ImportProject],
    known: &[String],
    now: i64,
) -> std::collections::HashSet<String> {
    let fresh: Vec<&crate::daemon::connection::ImportProject> = projects.iter().filter(|p| !known.contains(&p.path)).collect();
    let recent: Vec<&&crate::daemon::connection::ImportProject> = fresh
        .iter()
        .filter(|p| crate::ui::mobile::time::epoch_of(&p.last_activity).is_some_and(|at| now - at < 14 * 86_400))
        .collect();
    if !recent.is_empty() {
        recent.iter().map(|p| p.path.clone()).collect()
    } else if !fresh.is_empty() {
        fresh.iter().map(|p| p.path.clone()).collect()
    } else {
        projects.iter().map(|p| p.path.clone()).collect()
    }
}

/// The sessions being imported together, one after another (each import
/// loads a conversation on the host: all at once would start them all at
/// once).
#[derive(Clone, Default)]
struct Importing {
    left: Vec<crate::daemon::connection::RecentSession>,
    total: usize,
    failed: usize,
}

/// Imports `sessions`, the first now and each next one as the one before
/// it ends. The host puts each in the workspace of its folder, making the
/// workspace (and so its project in the lists) where there is none.
pub(crate) fn import_sessions(sessions: Vec<crate::daemon::connection::RecentSession>) {
    if sessions.is_empty() || importing() {
        return;
    }
    notify(tf("Importing {} sessions…", &[&sessions.len().to_string()]));
    global::<Importing>().set(Importing { total: sessions.len(), left: sessions, failed: 0 });
    import_next();
}

/// Whether sessions are being imported together.
pub(crate) fn importing() -> bool {
    global::<Importing>().with_untracked(|i| i.total > 0)
}

fn import_next() {
    let next = global::<Importing>().with_untracked(|i| i.left.first().cloned());
    match next {
        Some(s) => {
            global::<Importing>().update(|i| {
                i.left.remove(0);
            });
            send(Command::ImportSession { provider: s.provider, handle: s.handle, cwd: s.cwd });
        }
        None => {
            let (total, failed) = global::<Importing>().with_untracked(|i| (i.total, i.failed));
            global::<Importing>().set(Importing::default());
            let done = (total - failed).to_string();
            notify(if failed == 0 { tf("Imported {} sessions", &[&done]) } else { tf("Imported {} sessions; {} could not be imported", &[&done, &failed.to_string()]) });
        }
    }
}

pub(crate) fn run_script(name: &str, start: bool) {
    if let Some(w) = current_workspace() {
        send(Command::Script { workspace: w.id, name: name.to_owned(), start });
    }
}

/// Find in the open conversation (⌘F).
#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct Find {
    pub(crate) open: bool,
    pub(crate) query: String,
    pub(crate) current: usize,
}

thread_local! {
    static TIMELINE_LIST: RefCell<Option<ElementRef>> = const { RefCell::new(None) };
    /// How far the conversation's list is from its end, as it last said.
    static TIMELINE_FROM_END: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
    /// When the conversation's list was made.
    static TIMELINE_OPENED: std::cell::Cell<Option<std::time::Instant>> = const { std::cell::Cell::new(None) };
    /// Counts scroll events, so only the last one's timer ends `TimelineScrolling`.
    static TIMELINE_SCROLLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// The list's content height as last seen, and when it last changed:
    /// a scroll then is the list keeping its end in place (or settling),
    /// not the user's.
    static TIMELINE_CONTENT: std::cell::Cell<(f32, Option<std::time::Instant>)> = const { std::cell::Cell::new((0.0, None)) };
    /// Earlier pages are on their way because the list did not fill the
    /// view: once it does, it goes to its end.
    static TIMELINE_FILLING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The list's height as last seen.
    static TIMELINE_HEIGHT: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
}

pub(crate) fn set_timeline_list(list: ElementRef) {
    TIMELINE_LIST.with_borrow_mut(|l| *l = Some(list));
    // Nothing known of the new list's place yet (the last one's is not it).
    TIMELINE_FROM_END.with(|d| d.set(f32::INFINITY));
    TIMELINE_CONTENT.with(|c| c.set((0.0, None)));
    TIMELINE_FILLING.with(|f| f.set(false));
    TIMELINE_HEIGHT.with(|h| h.set(0.0));
    // The list going to its end as it opens is not the user scrolling.
    TIMELINE_OPENED.with(|o| o.set(Some(std::time::Instant::now())));
    global::<TimelineScrolling>().set(TimelineScrolling(false));
}

/// Puts the conversation's list at its end now, unanimated.
pub(crate) fn timeline_to_end_now() {
    TIMELINE_LIST.with_borrow(|l| {
        if let Some(list) = l {
            list.scroll_to_end(false);
        }
    });
}

/// How far the conversation's list is from its end, and how tall its
/// content is, as it last said.
pub(crate) fn timeline_place() -> (f32, f32) {
    (TIMELINE_FROM_END.with(std::cell::Cell::get), TIMELINE_CONTENT.with(|c| c.get().0))
}

/// Brings item `index` into view: its row, or its folded group's.
pub(crate) fn scroll_timeline_to(index: usize) {
    let Some(index) = crate::fold::row_of(&display_rows(), index) else { return };
    TIMELINE_LIST.with_borrow(|l| {
        if let Some(list) = l {
            list.scroll_to_index(index as u32, nsh_core::geometry::Percentage(0.3), px(0.0), true);
        }
    });
}

/// Brings the conversation to its end (a message just sent), once the
/// new row is laid out.
pub(crate) fn scroll_timeline_to_end() {
    scroll_timeline_end_after(&[60], true);
}

/// Goes to the end at each delay (milliseconds), once the rows there are
/// laid out. A conversation opening needs none: its list opens at its end
/// (`initial_scroll_to_end`).
fn scroll_timeline_end_after(delays: &'static [u64], animated: bool) {
    spawn(async move {
        for d in delays {
            nsh_core::element::timer(std::time::Duration::from_millis(*d)).await;
            TIMELINE_LIST.with_borrow(|l| {
                if let Some(list) = l {
                    list.scroll_to_end(animated);
                }
            });
        }
    });
}

pub(crate) fn find() -> Find {
    global::<Find>().with(Clone::clone)
}

pub(crate) fn toggle_find() {
    global::<Find>().update(|f| f.open = !f.open);
}

/// The rows matching the query.
pub(crate) fn find_matches() -> Vec<usize> {
    let q = global::<Find>().with(|f| f.query.to_lowercase());
    if q.trim().is_empty() {
        return vec![];
    }
    global::<Timeline>().with(|t| {
        t.items
            .iter()
            .enumerate()
            .filter(|(_, i)| match i {
                Item::User { text, .. } | Item::Assistant { text, .. } => text.to_lowercase().contains(&q),
                _ => false,
            })
            .map(|(n, _)| n)
            .collect()
    })
}

pub(crate) fn set_find_query(q: &str) {
    global::<Find>().update(|f| {
        f.query = q.to_owned();
        f.current = 0;
    });
    if let Some(&first) = find_matches().first() {
        scroll_timeline_to(first);
    }
}

pub(crate) fn find_step(forward: bool) {
    let matches = find_matches();
    if matches.is_empty() {
        return;
    }
    let mut cur = global::<Find>().with_untracked(|f| f.current);
    cur = if forward { (cur + 1) % matches.len() } else { (cur + matches.len() - 1) % matches.len() };
    global::<Find>().update(|f| f.current = cur);
    scroll_timeline_to(matches[cur]);
}

/// The user messages of the conversation, for the outline: (row, text).
pub(crate) fn prompts() -> Vec<(usize, String)> {
    global::<Timeline>().with(|t| {
        t.items
            .iter()
            .enumerate()
            .filter_map(|(n, i)| match i {
                Item::User { text, .. } => Some((n, text.lines().next().unwrap_or_default().to_owned())),
                _ => None,
            })
            .collect()
    })
}

/// The conversation's turns, for the rail beside it: each user message's
/// row and first line, and how the reply to it begins.
pub(crate) fn turns() -> Vec<(usize, String, String)> {
    global::<Timeline>().with(|t| {
        let mut out: Vec<(usize, String, String)> = Vec::new();
        for (n, item) in t.items.iter().enumerate() {
            match item {
                Item::User { text, .. } => {
                    // Its words; a message of notes alone, its first comment.
                    let (notes, body) = crate::notes::split(text);
                    let first = body.lines().next().filter(|l| !l.trim().is_empty()).map(str::to_owned);
                    let first = first.or_else(|| notes.first().map(|n| if n.comment.is_empty() { n.quote.clone() } else { n.comment.clone() }));
                    out.push((n, first.unwrap_or_default().lines().next().unwrap_or_default().to_owned(), String::new()));
                }
                Item::Assistant { text, .. } => {
                    if let Some(last) = out.last_mut().filter(|l| l.2.is_empty()) {
                        // Its start, as plain words: no Markdown marks.
                        let plain: String = text.chars().filter(|c| !matches!(c, '#' | '*' | '`' | '>')).take(220).collect();
                        last.2 = plain.split_whitespace().collect::<Vec<_>>().join(" ");
                    }
                }
                _ => {}
            }
        }
        out
    })
}

pub(crate) fn rewind(message_id: &str, mode: &'static str) {
    if let Some(agent) = selected_id() {
        send(Command::Rewind { agent, message_id: message_id.to_owned(), mode });
    }
}

pub(crate) fn fork_selected() {
    if let Some(agent) = selected_id() {
        global::<Handoff>().update(|h| h.0 = None);
        send(Command::Fork(agent));
    }
}

/// A fork that continues in another agent: the agent forked, and the
/// provider and model the new agent's draft starts on.
#[derive(Clone, Default)]
struct Handoff(Option<(String, String, String)>);

/// Continues the open conversation in another agent: forks it, then opens
/// the new agent's draft on `provider` (and its `model`, unless empty) with
/// the conversation attached. A model of another vendor so runs in that
/// vendor's own agent, signed in as that agent is, rather than inside this
/// one.
pub(crate) fn continue_in(provider: &str, model: &str) {
    let Some(agent) = selected_id() else { return };
    if refuse_model(provider, model) {
        return;
    }
    global::<Handoff>().update(|h| h.0 = Some((agent.clone(), provider.to_owned(), model.to_owned())));
    send(Command::Fork(agent));
}

pub(crate) fn rename_agent(id: &str, title: &str) {
    send(Command::Rename { agent_id: id.to_owned(), title: title.to_owned() });
}

pub(crate) fn archive_workspace(id: &str) {
    if screen() == Screen::Workspace(id.to_owned()) {
        go_home();
    }
    send(Command::ArchiveWorkspace(id.to_owned()));
    notify_with(t("Archived").to_owned(), Some(NoticeAction::UndoArchive(id.to_owned())));
}

pub(crate) fn pin_workspace(id: &str, pinned: bool) {
    global::<Workspaces>().update(|w| {
        if let Some(ws) = w.0.iter_mut().find(|w| w.id == id) {
            ws.pinned = pinned;
        }
    });
    send(Command::PinWorkspace { workspace_id: id.to_owned(), pinned });
}

/// A conversation pinned on its own: listed under "Pinned", not under its
/// workspace.
pub(crate) fn is_pinned_conversation(a: &Agent) -> bool {
    a.pinned && !a.archived && a.parent_id.is_none() && !is_hidden_run(a)
}

pub(crate) fn pin_agent(id: &str, pinned: bool) {
    global::<Agents>().update(|list| {
        if let Some(a) = list.0.iter_mut().find(|a| a.id == id) {
            a.pinned = pinned;
        }
    });
    send(Command::PinAgent { agent_id: id.to_owned(), pinned });
}

pub(crate) fn rename_workspace(id: &str, title: &str) {
    send(Command::RenameWorkspace { workspace_id: id.to_owned(), title: title.to_owned() });
}

/// The notice's number: another for each notice shown.
pub(crate) fn notice_id() -> Option<u64> {
    global::<Notice>().with(|n| n.0.as_ref().map(|(id, _, _)| *id))
}

/// Puts notice `id` away, if it is still the one shown.
pub(crate) fn dismiss_notice_numbered(id: u64) {
    global::<Notice>().update(|n| {
        if n.0.as_ref().is_some_and(|(cur, _, _)| *cur == id) {
            n.0 = None;
        }
    });
}

pub(crate) fn dismiss_notice() {
    global::<Notice>().update(|n| n.0 = None);
}

pub(crate) fn notify(message: String) {
    notify_with(message, None);
}

pub(crate) fn notify_with(message: String, action: Option<NoticeAction>) {
    // Never the same twice: a timer left from a notice long gone must not
    // take a later one away.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    global::<Notice>().update(|n| n.0 = Some((id, message, action)));
    set_timeout(std::time::Duration::from_secs(8), move || {
        global::<Notice>().update(|n| {
            if n.0.as_ref().is_some_and(|(cur, _, _)| *cur == id) {
                n.0 = None;
            }
        });
    });
}

// ------------------------------------------------------------------ events

/// Applies one daemon event. Called inside `batch` by the event pump.
pub(crate) fn apply(event: Event) {
    match event {
        Event::Connecting { url } => global::<ConnState>().update(|c| {
            c.1 = url.clone();
            if !matches!(c.0, Conn::Down(_)) {
                c.0 = Conn::Connecting(url);
            }
        }),
        Event::GitHub { key, result } => github_answered(key, result),
        Event::Stage(stage) => global::<ConnProgress>().update(|p| {
            use crate::daemon::connection::Stage;
            if let Stage::Reaching(via) | Stage::Securing(via) | Stage::Greeting(via) = stage {
                p.via = Some(via);
            }
            p.stage = Some(stage);
            p.since.get_or_insert_with(now_ms);
            p.retry_at = None;
        }),
        Event::Connected { hostname, version } => {
            log::info!("connected to {hostname} (service {version})");
            // Said once it is back, if the wait was long enough to be shown.
            global::<ConnProgress>().update(|p| {
                let now = now_ms();
                let shown = p.since.is_some_and(|s| now - s >= CONN_QUIET_MS);
                p.connected_until = shown.then_some(now + 1800);
                p.since = None;
                p.stage = None;
                p.retry_at = None;
            });
            // This computer may send no push notifications: it says when
            // asked, and is asked each time the phone reaches one.
            global::<PushState>().update(|p| p.served = false);
            push_register_now();
            // A saved host with no name of its own takes the computer's.
            if !hostname.trim().is_empty() {
                if let Some(h) = current_host().filter(|h| !h.named()) {
                    rename_host(&h.id, &hostname);
                }
            }
            global::<ConnState>().update(|c| {
                c.0 = Conn::Connected { hostname, version, url: c.1.clone() };
            });
            if global::<Restarting>().with_untracked(|r| r.0) {
                global::<Restarting>().set(Restarting(false));
                notify(t("The service restarted").into());
            }
            // Another host's credits are not this one's.
            global::<Resets>().update(|r| *r = Resets::default());
        }
        Event::Disconnected { reason, retry_in } => {
            log_service_gone(&reason);
            global::<ConnProgress>().update(|p| {
                let now = now_ms();
                p.since.get_or_insert(now);
                p.stage = None;
                p.connected_until = None;
                p.retry_at = Some(now + retry_in.as_millis() as i64);
            });
            // The answers to an import under way are lost with the session:
            // what is left of it is given up, not to wait on them for ever.
            if importing() {
                global::<Importing>().set(Importing::default());
                notify(t("The import stopped: the connection was lost").to_owned());
            }
            global::<ConnState>().update(|c| c.0 = Conn::Down(reason));
            auto_start_service();
        }
        Event::ProjectsReset(list) => global::<Projects>().update(|p| p.0 = list),
        Event::ProjectUpsert(project) => global::<Projects>().update(|p| {
            p.0.retain(|x| x.id != project.id);
            p.0.push(project);
        }),
        Event::ProjectRemove(id) => global::<Projects>().update(|p| p.0.retain(|x| x.id != id)),
        Event::WorkspacesReset(list) => {
            global::<Workspaces>().update(|w| w.0 = list);
            open_when_listed();
            restore_last_open();
            prompt_links_known(|p| p.workspaces_known = true);
        }
        Event::WorkspaceUpsert(ws) => {
            let id = ws.id.clone();
            let new = global::<Workspaces>().with_untracked(|w| !w.0.iter().any(|x| x.id == id));
            global::<Workspaces>().update(|w| {
                w.0.retain(|x| x.id != ws.id);
                w.0.push(ws);
            });
            // The workspace that is open, known only now (a conversation
            // restored from the archive brings it back after it opens):
            // its changes, git and terminals are watched from here.
            if new && screen() == Screen::Workspace(id.clone()) {
                watch_changes(&id);
            }
            open_when_listed();
        }
        Event::WorkspaceRemove(id) => {
            global::<Workspaces>().update(|w| w.0.retain(|x| x.id != id));
            if screen() == Screen::Workspace(id) {
                go_home();
            }
        }
        Event::Providers(list) => {
            // The agents may have learned new models since: read their lists again.
            load_local_models();
            let first = global::<Providers>().with_untracked(|p| p.0.is_empty());
            // An instance just added gets its diagnostic too.
            let (wanted, known) = global::<Diagnostics>().with_untracked(|d| (d.wanted, d.map.keys().cloned().collect::<Vec<_>>()));
            if wanted {
                for p in list.iter().filter(|p| !known.contains(&p.id)) {
                    send(Command::ProviderDiagnostic(p.id.clone()));
                }
            }
            global::<Providers>().update(|p| p.0 = list);
            use_bundled_clis();
            if first {
                // The first providers fill the form's defaults; what is
                // written in it (a prompt link's text) stays.
                let Form { path, prompt, .. } = form();
                reset_form(Some(path));
                if !prompt.is_empty() && form().prompt.is_empty() {
                    edit_form(|f| f.prompt = prompt);
                }
            }
            prompt_links_known(|p| p.providers_known = true);
        }
        // One of the sessions imported together: the next, without
        // opening each as it comes.
        Event::Created(_) if importing() => import_next(),
        Event::CreateFailed(error) if importing() => {
            log::warn!("import: {error}");
            global::<Importing>().update(|i| i.failed += 1);
            import_next();
        }
        Event::Created(agent) => {
            // "Importing session…" has done its work.
            if global::<Notice>().with_untracked(|n| n.0.as_ref().is_some_and(|(_, m, _)| m == t("Importing session…"))) {
                dismiss_notice();
            }
            edit_form(|f| {
                f.busy = false;
                f.prompt.clear();
            });
            if let Some(ws) = agent.workspace_id.clone() {
                global::<Nav>().update(|n| n.screen = Screen::Workspace(ws.clone()));
                watch_changes(&ws);
                open_tab(Tab::Agent(agent.id));
            } else {
                notify(tf("“{}” is ready", &[&agent.title]));
            }
        }
        Event::CreateFailed(error) => edit_form(|f| {
            f.busy = false;
            f.error = Some(error);
        }),
        Event::AgentsReset(list) => {
            global::<Agents>().update(|a| a.0 = list.into_iter().filter(|a| !a.archived).collect());
            // A pressed notification's agent, now that it is listed.
            open_pressed_agent();
            update_running_service();
        }
        Event::AgentUpsert(mut agent) => {
            let archived = agent.archived;
            let id = agent.id.clone();
            take_back_once_stopped(&agent);
            flush_queue(&agent);
            notify_attention(&mut agent);
            global::<Agents>().update(|a| {
                a.0.retain(|x| x.id != agent.id);
                if !agent.archived {
                    a.0.push(agent);
                }
            });
            update_running_service();
            if archived && tab() == Tab::Agent(id) {
                if let Screen::Workspace(ws) = screen() {
                    open_workspace(&ws);
                }
            }
        }
        Event::AgentRemove(id) => {
            global::<Agents>().update(|a| a.0.retain(|x| x.id != id));
            if tab() == Tab::Agent(id) {
                if let Screen::Workspace(ws) = screen() {
                    open_workspace(&ws);
                }
            }
        }
        Event::TimelineReset { agent_id, mut items, older, cursor } => {
            global::<Timeline>().update(|t| {
                if t.agent_id.as_deref() == Some(agent_id.as_str()) {
                    crate::daemon::model::collapse_retries(&mut items);
                    carry_images(&t.items, &mut items);
                    crate::sent_pictures::restore(&mut items);
                    ask_pictures(&items, Some(&agent_id));
                    t.items = items;
                    t.cursor = cursor;
                    t.loaded = true;
                    t.syncing = false;
                    t.older = older;
                }
            });
        }
        Event::TimelineFailed { agent_id, message } => {
            // In the history's place when nothing of it shows; beside this
            // device's copy when one does, which is still worth reading.
            let mut beside = false;
            global::<Timeline>().update(|t| {
                if t.agent_id.as_deref() == Some(agent_id.as_str()) {
                    if t.items.is_empty() {
                        t.items = vec![Item::Error { message: message.clone() }];
                    } else {
                        beside = true;
                    }
                    t.loaded = true;
                    t.syncing = false;
                }
            });
            if beside {
                notify(message);
            }
        }
        Event::TimelineSynced { agent_id } => global::<Timeline>().update(|t| {
            if t.agent_id.as_deref() == Some(agent_id.as_str()) {
                t.syncing = false;
                t.loaded = true;
                // What the host said came since the copy has no pictures yet:
                // those kept here first, then the host's Sophon is asked
                // for the rest (the copy's messages too).
                crate::sent_pictures::restore(&mut t.items);
                ask_pictures(&t.items, Some(&agent_id));
            }
        }),
        Event::Pictures { message_id, text, pictures } => {
            // Kept here from now on, and shown where the message is open.
            if message_id.is_empty() {
                crate::sent_pictures::keep_for_text(&text, &pictures);
            } else {
                crate::sent_pictures::keep(&message_id, &text, &pictures);
            }
            global::<Timeline>().update(|t| {
                for item in t.items.iter_mut() {
                    let Item::User { text: body, message_id: id, images, .. } = item else { continue };
                    let same = if message_id.is_empty() { body.trim() == text.trim() } else { id.as_deref() == Some(message_id.as_str()) };
                    if same && images.is_empty() {
                        *images = pictures.clone();
                    }
                }
            });
        }
        Event::TimelineOlder { agent_id, items, older } => {
            global::<Timeline>().update(|t| {
            if t.agent_id.as_deref() == Some(agent_id.as_str()) {
                let mut merged = items;
                crate::daemon::model::collapse_retries(&mut merged);
                crate::sent_pictures::restore(&mut merged);
                ask_pictures(&merged, Some(&agent_id));
                merged.append(&mut t.items);
                t.items = merged;
                t.older = older;
                t.loading_older = false;
            }
        });
            go_on_to_start();
        }
        Event::Commands { agent_id, list } => global::<Commands>().update(|c| {
            c.0.insert(agent_id, list);
        }),
        Event::Suggestions { query, entries } => global::<Suggestions>().update(|s| {
            if s.query == query {
                s.entries = entries;
            }
        }),
        Event::TimelineLive { agent_id, item, cursor } => global::<Timeline>().update(|t| {
            if t.agent_id.as_deref() != Some(agent_id.as_str()) {
                return;
            }
            if let Some((epoch, seq)) = cursor {
                match &t.cursor {
                    Some((e, end)) if *e == epoch && seq <= *end => return,
                    _ => t.cursor = Some((epoch, seq)),
                }
            }
            apply_live(&mut t.items, item);
        }),
        Event::Diff { cwd, files, error, too_large } => global::<Changes>().update(|c| {
            if c.cwd == cwd || c.cwd.is_empty() {
                *c = Changes { cwd, files, error, too_large, loaded: true };
            }
        }),
        Event::Terminals { cwd, list } => global::<Terminals>().update(|t| {
            if t.cwd == cwd {
                t.list = list;
            }
        }),
        Event::TerminalCreated(info) => {
            let id = info.id.clone();
            // A command waiting for it: typed in once its shell has started.
            if let Some(line) = global::<TerminalLine>().with_untracked(|l| l.0.clone()) {
                global::<TerminalLine>().set(TerminalLine(None));
                let to = id.clone();
                set_timeout(std::time::Duration::from_millis(700), move || terminal_input(&to, &line));
            }
            global::<Terminals>().update(|t| {
                if !t.list.iter().any(|x| x.id == info.id) {
                    t.list.push(info);
                }
            });
            show_terminal(&id);
        }
        Event::TerminalOutput { terminal_id, data, reset } => {
            TERM_OUT.with_borrow_mut(|out| {
                let b = out.entry(terminal_id).or_default();
                if reset {
                    b.chunks.clear();
                    b.reset = true;
                }
                if !data.is_empty() {
                    b.chunks.push(data);
                }
            });
            global::<TermTick>().update(|t| t.0 += 1);
        }
        Event::TerminalExit(id) => global::<Terminals>().update(|t| t.list.retain(|x| x.id != id)),
        Event::Dir { cwd, path, entries, error } => {
            if global::<Browse>().with_untracked(|b| b.cwd == cwd) && path == "." {
                let base = cwd.trim_end_matches('/').to_owned();
                let mut folders: Vec<String> = entries
                    .iter()
                    .filter(|e| e.is_dir && !e.name.starts_with('.'))
                    .map(|e| format!("{base}/{}", e.name))
                    .collect();
                folders.sort_by_key(|f| f.to_lowercase());
                global::<Browse>().update(|b| {
                    b.loaded = true;
                    b.folders = folders;
                    b.error = error;
                });
                return;
            }
            if let Some(e) = error {
                notify(tf("Could not list {}: {}", &[&path, &e]));
            }
            global::<FileTree>().update(|t| {
                if t.cwd == cwd {
                    t.listing.remove(&path);
                    t.dirs.insert(path, entries);
                }
            });
        }
        Event::File { path, file, error, .. } => global::<Files>().update(|files| {
            let entry = files.0.entry(path).or_default();
            entry.loaded = true;
            entry.error = error;
            if let Some(f) = file {
                entry.kind = f.kind;
                entry.disk = f.text.clone().unwrap_or_default();
                entry.text = entry.disk.clone();
                entry.modified_at = f.modified_at;
                entry.revision = f.revision;
            }
        }),
        Event::FileSaved { path, modified_at, revision, error } => {
            if let Some(e) = &error {
                notify(e.clone());
            }
            global::<Files>().update(|files| {
                if let Some(f) = files.0.get_mut(&path) {
                    f.saving = false;
                    if error.is_none() {
                        f.disk = f.text.clone();
                        f.modified_at = modified_at.unwrap_or_default();
                        f.revision = revision;
                    }
                }
            });
        }
        Event::GitStatus { cwd, status } => global::<Git>().update(|g| {
            if g.cwd == cwd {
                g.status = Some(status);
            }
        }),
        Event::PullRequest { cwd, pr } => global::<Git>().update(|g| {
            if g.cwd == cwd {
                g.pr = pr;
            }
        }),
        Event::GitDone { action, error, url, .. } => {
            global::<Git>().update(|g| g.busy = None);
            match error {
                Some(e) => notify(tf("{} failed: {}", &[&action, &e])),
                None => {
                    notify(match url {
                        Some(u) => tf("Pull request created: {}", &[&u]),
                        None => tf("{} done", &[&action]),
                    });
                    if let Some(cwd) = current_workspace().map(|w| w.directory) {
                        send(Command::GitStatus(cwd));
                    }
                }
            }
        }
        Event::History { search, agents } => global::<HistoryState>().update(|h| {
            if h.search == search {
                h.agents = agents;
                h.loaded = true;
            }
        }),
        Event::FileOpDone { dir, error } => {
            if let Some(e) = error {
                notify(e);
            }
            if let Some(cwd) = tree_cwd() {
                send(Command::ListDir { cwd: cwd.clone(), path: dir.clone() });
                send(Command::ListDir { cwd, path: ROOT.into() });
            }
        }
        Event::DraftFeatures { provider, features } => edit_form(|f| {
            if f.provider == provider {
                f.features = features;
            }
        }),
        Event::ProjectConfig { root, result, saved } => global::<ProjectConfig>().update(|c| {
            if c.root != root {
                return;
            }
            match result {
                Ok((config, revision)) => {
                    c.text = Some(serde_json::to_string_pretty(&config).unwrap_or_default());
                    c.revision = revision;
                    c.error = None;
                    if saved {
                        untracked(|| {
                            close_modal();
                            notify(t("Project settings saved").into());
                        });
                    }
                }
                Err(e) => c.error = Some(e),
            }
        }),
        Event::CommitFileDiff { .. } => {}
        Event::Uploaded { id, result } => uploaded(id, result),
        Event::Downloaded { id, result } => downloaded(id, result),
        Event::PairingOffer { url, relay_enabled, error } => global::<Pairing>().update(|p| {
            // The QR is Sophon's link (LAN + relay); `url` stays the daemon's
            // relay link, for its own app.
            let link = pairing_link(url.as_deref().filter(|_| relay_enabled));
            *p = Pairing { loaded: true, qr_svg: link.as_deref().and_then(qr_svg), sophon_url: link, url, relay_enabled, error };
        }),
        Event::Labels(list) => global::<LabelCatalog>().update(|l| l.0 = list),
        Event::PushInfo { gateway, tls, id } => {
            global::<PushState>().update(|p| p.served = !gateway.is_empty() && !id.is_empty());
            // What a pressed action needs, kept for a launch with no screen.
            #[cfg(target_os = "ios")]
            if let Some((_, key, token)) = current_host().and_then(|h| crate::daemon::relay::PairingLink::parse(&h.url)).and_then(|l| l.lan) {
                crate::platform::ios_push::remember_host(&id, &gateway, tls, &key, &token);
            }
            #[cfg(not(target_os = "ios"))]
            let _ = tls;
        }
        Event::HostUsage(report) => global::<LocalUsage>().update(|u| {
            u.loading = false;
            if let Some(report) = report.as_ref().and_then(crate::usage::Report::from_json) {
                u.report = Some(report);
            }
        }),
        Event::ResetCredits(result) => global::<Resets>().update(|r| r.credits = Some(result)),
        Event::ResetUsed { provider, result } => reset_used(provider, result),
        Event::Usage(list) => {
            record_limits(&list);
            push_limits(&list);
            global::<UsageState>().update(|u| u.0 = Some(list));
        }
        Event::DaemonConfig(cfg) => {
            global::<DaemonConfig>().update(|c| c.0 = Some(cfg));
            use_bundled_clis();
        }
        Event::ProviderLogin { provider, step } => {
            // Canceled here: what it says after is not shown.
            if sign_in_state(&provider).is_none() {
                return;
            }
            let state = match step {
                crate::daemon::LoginStep::Started { url, code, paste, code_login } => {
                    // The page the CLI waits for opens in this computer's browser.
                    if code.is_none() && !url.is_empty() && on_this_mac() {
                        drop(open_url(url.clone()));
                    }
                    if url.is_empty() {
                        SignIn::Verifying
                    } else {
                        SignIn::Waiting { url, code, paste, code_login }
                    }
                }
                crate::daemon::LoginStep::Verifying => SignIn::Verifying,
                crate::daemon::LoginStep::Ended(Ok(())) => SignIn::Done,
                crate::daemon::LoginStep::Ended(Err(error)) => SignIn::Failed(error),
            };
            let done = state == SignIn::Done;
            global::<SignIns>().update(|s| {
                s.0.insert(provider, state);
            });
            if done {
                refresh_agents();
            }
        }
        Event::ProviderLoggedOut(provider) => {
            clear_sign_in(&provider);
            refresh_agents();
            notify(t("Signed out").into());
        }
        Event::Diagnostic { provider, text } => {
            let d = crate::daemon::agents::parse_diagnostic(&text);
            if d.login.as_ref().is_some_and(|l| l.signed_in) && sign_in_state(&provider) == Some(SignIn::Done) {
                clear_sign_in(&provider);
            }
            if let Some(path) = d.path.clone().filter(|_| d.version.is_some()) {
                check_agent_update(path);
            }
            global::<Diagnostics>().update(|x| {
                x.map.insert(provider, d);
            });
        }
        Event::ImportProjects(found) => global::<ImportScan>().set(ImportScan(Some(found))),
        // The sessions of one search: the import scans for projects now.
        Event::RecentSessions { .. } => {}
        Event::Rewound { agent, error } => match error {
            Some(e) => notify(tf("Rewind failed: {}", &[&e])),
            None => {
                notify(t("Rewound").into());
                if tab() == Tab::Agent(agent.clone()) {
                    open_tab(Tab::Agent(agent));
                }
            }
        },
        Event::Forked { agent, context, error } => {
            let mut handoff = None;
            global::<Handoff>().update(|h| handoff = h.0.take().filter(|(a, _, _)| *a == agent));
            match (error, context) {
                (Some(e), _) => notify(tf("Fork failed: {}", &[&e])),
                (None, Some(c)) => {
                    let title = self::agent(&agent).map(|a| a.title).unwrap_or_else(|| "agent".into());
                    open_tab(Tab::Draft);
                    edit_form(|f| f.context = Some((c, title)));
                    // The provider first: it resets the model to its default.
                    if let Some((_, provider, model)) = handoff {
                        set_control(false, Control::Provider(provider));
                        if !model.is_empty() {
                            set_control(false, Control::Model(model));
                        }
                    }
                }
                (None, None) => notify(t("Nothing to fork yet").into()),
            }
        }
        Event::Artifacts { agent, project, list } => global::<Artifacts>().update(|a| {
            a.known.insert((agent, project), list);
        }),
        Event::Subagents { parent, list } => global::<SubagentState>().update(|s| {
            s.by_parent.insert(parent, list);
        }),
        Event::SubagentUpsert(sub) => global::<SubagentState>().update(|s| {
            let list = s.by_parent.entry(sub.parent.clone()).or_default();
            list.retain(|x| x.id != sub.id);
            list.push(sub);
        }),
        Event::SubagentTimeline { id, items, .. } => global::<SubagentState>().update(|s| {
            s.timelines.insert(id, items);
        }),
        Event::BackgroundWork { agent, items } => global::<Background>().update(|b| {
            b.0.insert(agent, items);
        }),
        Event::Commits { commits, error, .. } => global::<CommitsState>().update(|c| c.0 = Some((commits, error))),
        Event::Branches { list, .. } => global::<BranchesState>().update(|b| b.0 = list),
        Event::Schedules(list) => {
            // The runs shown may have a new one: asked again with the list.
            for id in global::<SchedulesState>().with_untracked(|s| s.runs.keys().cloned().collect::<Vec<_>>()) {
                send(Command::ScheduleRuns(id));
            }
            global::<SchedulesState>().update(|s| s.list = Some(list));
        }
        Event::Plugins(list) => {
            global::<PluginsState>().update(|s| s.list = list);
        }
        Event::PluginsAway(list) => {
            global::<PluginsState>().update(|s| s.away = list);
        }
        Event::PluginExported(config) => {
            let _ = set_clipboard(config);
            notify(crate::i18n::t("Copied. Whoever gets it pastes it under Integrations; it has the secrets in it").to_owned());
        }
        Event::PluginPacked { name, bytes } => save_download(name, bytes),
        Event::PluginUnpacked(file) => open_modal(Modal::TakeIn(file)),
        Event::PluginInstalled { root, automation } => {
            let name = plugins().into_iter().find(|p| p.id == root).map(|p| p.name).unwrap_or(root);
            notify(tf("Added “{}”", &[&name]));
            // What came set up is opened as it was, for its project to be picked.
            if let Some(automation) = automation {
                global::<Handed>().update(|h| h.0 = Some(automation));
                open_schedules();
            }
        }
        Event::PluginOptions { id, name, result } => {
            global::<PluginsState>().update(|s| {
                s.choices.insert((id, name), Some(result));
            });
        }
        Event::CommandTried { ok, output, took_ms } => {
            global::<Trial>().set(Trial::Done { ok, output, took_ms });
        }
        Event::PluginSetup { id, error } => {
            global::<PluginsState>().update(|s| {
                s.busy.remove(&id);
                match error {
                    Some(error) => s.failed.insert(id, error),
                    None => s.failed.remove(&id),
                };
            });
        }
        Event::ScheduleRuns { id, mut runs } => {
            runs.sort_by(|a, b| b.started.cmp(&a.started));
            global::<SchedulesState>().update(|s| {
                // Put away while the answer was on its way: stays away.
                if let Some(kept) = s.runs.get_mut(&id) {
                    *kept = runs;
                }
            });
        }
        Event::Notice(message) => notify(crate::i18n::tr_notice(&message)),
    }
}

/// ⌘Q (and ⌘W with nothing left to close) asks twice, as Chrome does: the
/// first press shows a hint, a second within two seconds quits. Holds the
/// hint's text while it shows.
#[derive(Clone, Default)]
struct QuitHint(Option<(u64, &'static str)>);

pub(crate) fn quit_hint() -> Option<&'static str> {
    global::<QuitHint>().with(|h| h.0.map(|(_, m)| m))
}

/// Quits when asked again while the hint shows; else shows it.
pub(crate) fn request_quit(hint: &'static str) {
    if global::<QuitHint>().with_untracked(|h| h.0.is_some()) {
        nsh_core::element::desktop::quit();
        return;
    }
    let id = global::<QuitHint>().with_untracked(|h| h.0.map_or(0, |(n, _)| n)) + 1;
    global::<QuitHint>().set(QuitHint(Some((id, hint))));
    spawn_detached(async move {
        nsh_core::element::timer(std::time::Duration::from_millis(2000)).await;
        global::<QuitHint>().update(|h| {
            if h.0.is_some_and(|(n, _)| n == id) {
                h.0 = None;
            }
        });
    });
}

/// Whether the keyboard is in the terminal panel (⌘W then ends the
/// terminal shown there, not a tab above).
#[derive(Clone, Default)]
struct TerminalFocus(bool);

pub(crate) fn set_terminal_focused(on: bool) {
    global::<TerminalFocus>().set(TerminalFocus(on));
}

/// ⌘W: what is in front closes (a dialog, the focused terminal, a file,
/// diff or sub-agent tab); with none, the window hides, as a Mac app's
/// (Sophon and its agents keep running: the Dock icon shows it again).
pub(crate) fn close_current() {
    if !close_in_window() {
        #[cfg(not(any(target_os = "ios", target_os = "android", target_arch = "wasm32")))]
        nsh_core::element::desktop::current_window().close();
    }
}

/// Closes what is in front inside the window; `false` when nothing was.
fn close_in_window() -> bool {
    if modal().is_some() {
        close_modal();
        return true;
    }
    let Screen::Workspace(_) = screen() else { return false };
    if terminal_panel_open() && global::<TerminalFocus>().with_untracked(|f| f.0) {
        if let Some(id) = active_terminal() {
            kill_terminal(&id);
        }
        return true;
    }
    match tab() {
        Tab::File(path) => close_file(&path),
        Tab::Subagent(parent, _) => open_tab(Tab::Agent(parent)),
        Tab::Diff(_) | Tab::Draft => {
            if let Some(w) = current_workspace() {
                open_workspace(&w.id);
            }
        }
        Tab::Agent(_) => return false,
    }
    true
}

#[cfg(test)]
mod model_rule_tests {
    use super::forbidden_model;

    #[test]
    fn the_service_s_command_line_runs_with_its_own_folder_on_the_path() {
        // As npm installs it: a link in one folder to a script in another,
        // whose `node` sits beside the link.
        let dir = std::env::temp_dir().join(format!("sophon-service-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (bin, lib) = (dir.join("node/bin"), dir.join("node/lib/paseo"));
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("cli.js"), "").unwrap();
        std::os::unix::fs::symlink(lib.join("cli.js"), bin.join("paseo")).unwrap();
        let path = crate::store::service_path(&bin.join("paseo"));
        let dirs: Vec<std::path::PathBuf> = std::env::split_paths(&path).collect();
        assert!(dirs.contains(&bin), "the folder of the command line");
        assert!(dirs.contains(&std::fs::canonicalize(&lib).unwrap()), "the folder it links to");
        // Its own folder before anything the app's PATH has: its `node`
        // is the one that runs it.
        assert_eq!(dirs.first(), Some(&bin));
        let own: Vec<std::path::PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
        assert!(own.iter().all(|d| dirs.contains(d)), "the app's own PATH is kept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_text_size_stays_within_what_the_layout_holds() {
        assert_eq!(crate::store::font_size_of(14.0), 14.0);
        assert_eq!(crate::store::font_size_of(15.3), 15.5);
        assert_eq!(crate::store::font_size_of(4.0), 11.0);
        assert_eq!(crate::store::font_size_of(40.0), 20.0);
    }

    #[test]
    fn a_font_setting_is_its_first_family_name() {
        assert_eq!(crate::store::font_name("JetBrains Mono").as_deref(), Some("JetBrains Mono"));
        assert_eq!(crate::store::font_name(" 'Fira Code', Menlo, monospace ").as_deref(), Some("Fira Code"));
        assert_eq!(crate::store::font_name("\"LXGW WenKai\"").as_deref(), Some("LXGW WenKai"));
        assert_eq!(crate::store::font_name("  "), None);
        assert_eq!(crate::store::font_name(""), None);
    }

    #[test]
    fn a_claude_model_through_a_subscription_is_refused() {
        // Claude's subscription outside Claude Code.
        assert!(forbidden_model("claude/claude-sonnet-5", "Claude Sonnet 5 · Claude"));
        // Claude through Copilot's, Cursor's subscription.
        assert!(forbidden_model("copilot/claude-sonnet-5", "Claude Sonnet 5 · Copilot"));
        assert!(forbidden_model("copilot/claude-haiku-5.5", "Claude Haiku 5.5 · Copilot"));
        assert!(forbidden_model("cursor/opus-5", "Opus 5 · Cursor"));
    }

    #[test]
    fn other_models_and_claude_on_an_api_key_stay() {
        assert!(!forbidden_model("claude-opus-5-5", "Opus 5.5"));
        assert!(!forbidden_model("gpt-6-sol", "GPT-6-Sol"));
        assert!(!forbidden_model("copilot/gpt-5.6-luna", "GPT-5.6 Luna · Copilot"));
        assert!(!forbidden_model("copilot/gemini-3.7-flash", "Gemini 3.7 Flash · Copilot"));
        assert!(!forbidden_model("codex/gpt-6-astra", "GPT-6-Astra · Codex"));
        assert!(!forbidden_model("anthropic/claude-sonnet-5", "Claude Sonnet 5 · Anthropic"));
        assert!(!forbidden_model("teable/claude-opus-5-5", "Claude Opus 5.5 · teable"));
    }
}

#[cfg(test)]
mod default_model_tests {
    use super::{DefaultModel, default_choice, offered_from};
    use crate::models::LocalModel;
    use crate::daemon::model::Provider;
    use serde_json::json;

    fn providers() -> Vec<Provider> {
        [
            json!({"provider":"claude","status":"ready","models":[
                {"id":"claude-opus-5-5","label":"Opus 5.5","defaultThinkingOptionId":"medium",
                 "thinkingOptions":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High"}]},
                {"id":"claude-haiku-5-5","label":"Haiku 5.5"}]}),
            json!({"provider":"codex","status":"unavailable","models":[{"id":"gpt-6","label":"GPT-6"}]}),
        ]
        .iter()
        .filter_map(Provider::from_json)
        .collect()
    }

    fn saved(provider: &str, model: &str, thinking: Option<&str>) -> DefaultModel {
        DefaultModel { provider: provider.into(), model: model.into(), thinking: thinking.map(str::to_owned) }
    }

    fn choice(saved: &DefaultModel) -> Option<(String, String, Option<String>)> {
        default_choice(&providers(), |p| offered_from(p, None), saved)
    }

    #[test]
    fn a_saved_default_starts_a_conversation_as_it_was_chosen() {
        assert_eq!(
            choice(&saved("claude", "claude-opus-5-5", Some("high"))),
            Some(("claude".into(), "claude-opus-5-5".into(), Some("high".into())))
        );
        // A level the model no longer has: the model's own.
        assert_eq!(choice(&saved("claude", "claude-opus-5-5", Some("max"))).and_then(|c| c.2), Some("medium".into()));
        // A model without levels has none.
        assert_eq!(choice(&saved("claude", "claude-haiku-5-5", Some("high"))).map(|c| c.2), Some(None));
    }

    #[test]
    fn a_default_that_cannot_be_had_gives_way() {
        // Its model is gone, or its agent is not there to run it.
        assert_eq!(choice(&saved("claude", "claude-sonnet-4", None)), None);
        assert_eq!(choice(&saved("codex", "gpt-6", None)), None);
        assert_eq!(choice(&saved("gemini", "gemini-3", None)), None);
    }

    #[test]
    fn the_agents_own_list_offers_what_the_service_does_not_know_yet() {
        let list = providers();
        let local = vec![LocalModel {
            id: "claude-fable-5-2".into(),
            name: "Fable 5.2".into(),
            main: true,
            thinking: vec![("high".into(), "High".into())],
            default_thinking: Some("high".into()),
        }];
        let offered = |p: &crate::daemon::model::Provider| offered_from(p, (p.id == "claude").then(|| local.clone()));
        assert_eq!(
            default_choice(&list, offered, &saved("claude", "claude-fable-5-2", None)),
            Some(("claude".into(), "claude-fable-5-2".into(), Some("high".into())))
        );
        // And the service's models after them.
        let names: Vec<_> = offered(&list[0]).into_iter().map(|m| m.name).collect();
        assert_eq!(names, ["Fable 5.2", "Opus 5.5", "Haiku 5.5"]);
    }

    #[test]
    fn provider_models_sort_and_group_by_preferences() {
        let mut items = vec!["a", "b", "c", "d", "e"];
        let order = vec!["d".to_owned(), "b".to_owned(), "c".to_owned()];
        super::sort_provider_models(&mut items, |s| s, |s| s == "c" || s == "e", &order, true);
        // Favorites first (c before e because c is ranked in model_order), then d, b, then unranked a.
        assert_eq!(items, ["c", "e", "d", "b", "a"]);

        let mut grouped = vec!["a", "b", "c", "d", "e"];
        super::group_provider_models(&mut grouped, |s| s, |s| s == "e", |s| s == "b" || s == "a", &order);
        // Favorites: [e]; visible: [d, c]; hidden: [b, a] (b ranked before a).
        assert_eq!(grouped, ["e", "d", "c", "b", "a"]);
    }
}

#[cfg(test)]
mod config_patch_tests {
    use super::{TEXT_GENERATION, config_patch, text_generation_value};
    use serde_json::json;

    #[test]
    fn a_text_generation_model_patches_only_its_key() {
        let patch = config_patch(TEXT_GENERATION, text_generation_value(Some(("codex", "gpt-5.4-mini"))));
        assert_eq!(patch, json!({ "metadataGeneration": { "providers": [{ "provider": "codex", "model": "gpt-5.4-mini" }] } }));
    }

    #[test]
    fn default_clears_the_list() {
        let patch = config_patch(TEXT_GENERATION, text_generation_value(None));
        assert_eq!(patch, json!({ "metadataGeneration": { "providers": [] } }));
    }

    #[test]
    fn other_settings_still_patch_as_before() {
        assert_eq!(config_patch("/autoArchiveAfterMerge", json!(true)), json!({ "autoArchiveAfterMerge": true }));
        assert_eq!(config_patch("/providers/codex/enabled", json!(false)), json!({ "providers": { "codex": { "enabled": false } } }));
    }
}

/// Each agent's models as it keeps them on this computer ([`crate::models`]),
/// by provider id.
#[derive(Clone, Default)]
struct LocalModels(HashMap<String, Vec<crate::models::LocalModel>>);

/// `provider`'s models as the agent itself lists them, while the host is
/// this computer: they include models the service's built-in list does not
/// have yet, in the agent's own order. `None` elsewhere, or for an agent
/// that keeps no list.
pub(crate) fn local_models(provider: &str) -> Option<Vec<crate::models::LocalModel>> {
    if !on_this_mac() {
        return None;
    }
    global::<LocalModels>().with(|m| m.0.get(provider).cloned())
}

/// The Codex version that fetched Codex's model list on this computer.
#[derive(Clone, Default)]
struct CodexCatalogClient(Option<String>);

/// Reads the agents' own model lists again.
pub(crate) fn load_local_models() {
    let mut map = HashMap::new();
    for provider in ["claude", "codex"] {
        if let Some(list) = crate::models::read_local(provider) {
            map.insert(provider.to_owned(), list);
        }
    }
    global::<LocalModels>().set(LocalModels(map));
    global::<CodexCatalogClient>().set(CodexCatalogClient(crate::models::read_codex_catalog_client()));
}

/// (the CLI's version, the list's) when the Codex CLI the service runs is
/// older than the Codex that fetched its model list (the desktop app's
/// newer CLI, say): the list's newest models may be refused to it
/// ("… is not supported when using Codex with a ChatGPT account").
pub(crate) fn codex_behind_its_models() -> Option<(String, String)> {
    if !on_this_mac() {
        return None;
    }
    let catalog = global::<CodexCatalogClient>().with(|c| c.0.clone())?;
    let installed = diagnostic("codex")?.version.as_deref().and_then(crate::agent_update::version_of)?;
    crate::agent_update::newer(&installed, &catalog).then_some((installed, catalog))
}

#[cfg(test)]
mod service_version_tests {
    use super::newer_version;

    #[test]
    fn versions_compare_by_their_numbers() {
        assert!(newer_version("0.15.4", "0.11.4"));
        assert!(newer_version("0.15.10", "0.15.4"));
        assert!(newer_version("1.0.0", "0.99.9"));
        assert!(!newer_version("0.15.4", "0.15.4"));
        assert!(!newer_version("0.11.4", "0.15.4"));
        // A build's suffix is not a number of the version.
        assert!(!newer_version("0.15.4-beta.1", "0.15.4"));
        assert!(newer_version("v0.15.5", "0.15.4"));
    }
}

#[cfg(test)]
mod conversation_name_tests {
    use super::{Agent, as_name, conversation_title};

    #[test]
    fn a_message_s_name_leaves_its_attachments_out() {
        assert_eq!(as_name("[image.png][image.png] 这个按钮歪了"), Some("这个按钮歪了".into()));
        assert_eq!(as_name("fix  the [shot.png] tab bar"), Some("fix the tab bar".into()));
        assert_eq!(as_name("[image.png][image.png]"), None);
        assert_eq!(as_name("[image.png]\nsecond line"), Some("second line".into()));
    }

    #[test]
    fn a_conversation_keeps_its_first_name_or_the_one_given() {
        let agent = |title: &str, named: bool| {
            let labels = if named { serde_json::json!({"sophon.named":"1"}) } else { serde_json::json!({}) };
            Agent::from_json(&serde_json::json!({"id":"a","cwd":"/p/app","title":title,"labels":labels,"status":"running"})).unwrap()
        };
        assert_eq!(conversation_title(&agent("[shot.png] fix the tab bar\nand more", false)), "fix the tab bar");
        assert_eq!(conversation_title(&agent("[shot.png]", false)), "[shot.png]");
        assert_eq!(conversation_title(&agent("  my  [own] name", true)), "  my  [own] name");
    }
}

#[cfg(test)]
mod import_tests {
    use super::{import_defaults, import_groups};
    use crate::daemon::connection::ImportProject;
    use std::collections::HashSet;

    fn project(path: &str, git: bool, remote: Option<&str>, at: &str) -> ImportProject {
        ImportProject {
            path: path.into(),
            title: path.rsplit('/').next().unwrap().into(),
            git,
            remote_key: remote.map(Into::into),
            repository: remote.map(|r| r.split_once('/').unwrap().1.into()),
            last_activity: at.into(),
            sources: vec!["claude".into()],
            sessions: vec![],
        }
    }

    #[test]
    fn projects_to_import_group_by_repository_then_other_folders() {
        let list = [
            project("/w/app", true, Some("github.com/me/app"), "2026-11-20T00:00:00Z"),
            project("/tmp/notes", false, None, "2026-11-19T00:00:00Z"),
            project("/w/app-wt", true, Some("github.com/me/app"), "2026-11-18T00:00:00Z"),
            project("/w/solo", true, None, "2026-11-17T00:00:00Z"),
        ];
        let (groups, other) = import_groups(&list);
        assert_eq!(groups, [("me/app".to_owned(), vec![0, 2]), ("solo".to_owned(), vec![3])]);
        assert_eq!(other, [1]);
    }

    #[test]
    fn projects_picked_first_are_the_new_recent_ones() {
        let now = crate::ui::mobile::time::epoch_of("2026-11-27T00:00:00Z").unwrap();
        let list = [
            project("/w/new-recent", true, None, "2026-11-25T00:00:00Z"),
            project("/w/new-old", true, None, "2026-10-01T00:00:00Z"),
            project("/w/known", true, None, "2026-11-26T00:00:00Z"),
        ];
        let known = vec!["/w/known".to_owned()];
        assert_eq!(import_defaults(&list, &known, now), HashSet::from(["/w/new-recent".to_owned()]));
        assert_eq!(import_defaults(&list[1..], &known, now), HashSet::from(["/w/new-old".to_owned()]));
        assert_eq!(import_defaults(&list[2..], &known, now), HashSet::from(["/w/known".to_owned()]));
    }
}

#[cfg(test)]
mod address_tests {
    use super::address_url;

    #[test]
    fn an_address_typed_is_a_url_a_host_or_a_search() {
        assert_eq!(address_url("  "), None);
        assert_eq!(address_url("https://a.dev/x").as_deref(), Some("https://a.dev/x"));
        assert_eq!(address_url("github.com/a/b").as_deref(), Some("https://github.com/a/b"));
        assert_eq!(address_url("localhost:3000").as_deref(), Some("http://localhost:3000"));
        assert_eq!(address_url("127.0.0.1:8080/x").as_deref(), Some("http://127.0.0.1:8080/x"));
        assert_eq!(address_url("rust ui & web").as_deref(), Some("https://www.google.com/search?q=rust+ui+%26+web"));
    }
}
