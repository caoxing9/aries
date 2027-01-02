mod desk;
mod link;
mod probe;
mod run;
mod settle;
mod sweep;
#[cfg(test)]
mod tests;

pub(crate) use desk::{Connection, handle, is_trusted};
pub(crate) use probe::{Reached, listed, reach};
pub(crate) use run::{Start, start};
pub(crate) use sweep::{orphaned, sweep};

use serde_json::Value;

pub(crate) const FAMILY: &str = crate::borrow::FAMILY;

const FOLDER_ASK: &str = "folder:";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Peer {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) trusted: bool,
}

pub(crate) fn is_folder_ask(request: &Value) -> bool {
    request["id"]
        .as_str()
        .is_some_and(|id| id.starts_with(FOLDER_ASK))
}

pub(crate) fn of(agent: &Value) -> Option<Peer> {
    let host = &agent["agentHost"];
    Some(Peer {
        id: host["id"].as_str()?.to_owned(),
        name: host["name"].as_str().unwrap_or_default().to_owned(),
        trusted: false,
    })
}
