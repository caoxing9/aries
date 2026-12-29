use crate::{
    host::{self, Shared},
    todo,
};
use serde_json::Value;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Utf8Bytes;

pub(super) enum SessionAuth {
    InteractiveUi { session_id: String },
    LocalClient { session_id: String },
    TodoAgent { agent_token: String },
}

impl SessionAuth {
    pub(super) fn is_todo_agent(&self) -> bool {
        matches!(self, Self::TodoAgent { .. })
    }

    pub(super) fn confirm_guard(&self) -> SessionConfirmGuard {
        SessionConfirmGuard(match self {
            Self::InteractiveUi { session_id } | Self::LocalClient { session_id } => {
                Some(session_id.clone())
            }
            Self::TodoAgent { .. } => None,
        })
    }

    pub(super) fn todo_session(&self) -> todo::TodoSession {
        match self {
            Self::InteractiveUi { session_id } => {
                todo::TodoSession::client(session_id.clone(), true)
            }
            Self::LocalClient { session_id } => {
                todo::TodoSession::client(session_id.clone(), false)
            }
            Self::TodoAgent { agent_token } => todo::TodoSession::agent(agent_token.clone()),
        }
    }
}

pub(super) struct SessionConfirmGuard(Option<String>);

impl Drop for SessionConfirmGuard {
    fn drop(&mut self) {
        if let Some(session_id) = self.0.take() {
            todo::clear_session_confirms(&session_id);
        }
    }
}

pub(super) struct WatchedAgentsGuard {
    shared: Shared,
    ids: Option<Vec<String>>,
}

impl WatchedAgentsGuard {
    pub(super) fn new(shared: Shared) -> Self {
        Self { shared, ids: None }
    }

    pub(super) fn set(&mut self, next: Vec<String>) {
        if let Some(prev) = self.ids.take() {
            self.shared.borrow_mut().unwatch_agents(&prev);
        }
        self.shared.borrow_mut().watch_agents(&next);
        self.ids = Some(next);
    }

    pub(super) fn matches(&self, agent_id: Option<&str>) -> bool {
        self.ids
            .as_ref()
            .is_none_or(|watched| watched.iter().any(|id| agent_id == Some(id.as_str())))
    }
}

impl Drop for WatchedAgentsGuard {
    fn drop(&mut self) {
        if let Some(prev) = self.ids.take() {
            self.shared.borrow_mut().unwatch_agents(&prev);
        }
    }
}

pub(super) struct WatchedDiffGuard {
    shared: Shared,
    cwd: Option<String>,
    pub(super) rx: Option<broadcast::Receiver<Utf8Bytes>>,
}

impl WatchedDiffGuard {
    pub(super) fn new(shared: Shared) -> Self {
        Self {
            shared,
            cwd: None,
            rx: None,
        }
    }

    pub(super) fn watch(&mut self, cwd: String, initial_digest: Option<Vec<u8>>) {
        if self.cwd.as_deref() == Some(cwd.as_str()) {
            return;
        }
        self.clear();
        let rx = host::watch_diff(&self.shared, &cwd, initial_digest);
        self.cwd = Some(cwd);
        self.rx = Some(rx);
    }

    pub(super) fn clear(&mut self) {
        self.rx = None;
        if let Some(cwd) = self.cwd.take() {
            host::unwatch_diff(&self.shared, &cwd);
        }
    }
}

impl Drop for WatchedDiffGuard {
    fn drop(&mut self) {
        self.clear();
    }
}

pub(super) enum Done {
    Reply(Value),
    Diff {
        cwd: String,
        subscribed: bool,
        digest: Option<Vec<u8>>,
        reply: Value,
    },
}
