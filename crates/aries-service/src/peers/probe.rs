use super::{
    FAMILY, Peer, desk,
    link::{DIAL, Link, cannot_reach},
};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    time::{Duration, Instant},
};

const LISTING: Duration = Duration::from_secs(8);
const FRESH: Duration = Duration::from_secs(30);

type Seen = (Instant, Result<Vec<Value>, String>);

thread_local! {
    static SEEN: RefCell<HashMap<String, Seen>> = RefCell::default();
}

#[derive(Clone, Debug)]
pub(crate) struct Reached {
    pub(crate) peer: Peer,
    pub(crate) entries: Vec<Value>,
}

async fn providers(peer: &Peer, within: Duration) -> Result<Vec<Value>, String> {
    let asked = async {
        let mut link = Link::open(peer.clone(), within).await?;
        let said = link
            .request(json!({"type": "get_providers_snapshot_request"}))
            .await
            .map_err(|failed| cannot_reach(peer, &failed.why()))?;
        let entries: Vec<Value> = said["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["family"] == FAMILY && entry["enabled"] != false)
            .cloned()
            .collect();
        Ok(entries)
    }
    .await;
    SEEN.with_borrow_mut(|seen| {
        seen.insert(peer.id.clone(), (Instant::now(), asked.clone()));
    });
    asked
}

pub(crate) async fn reach(spec: &str) -> Result<Reached, String> {
    let peer = desk::find(spec.trim())?;
    let entries = providers(&peer, DIAL).await?;
    if entries.is_empty() {
        return Err(format!(
            "'{}' has no Claude Code to use: only Claude Code can work on another computer's folder",
            peer.name
        ));
    }
    Ok(Reached { peer, entries })
}

pub(crate) async fn listed(item: impl Fn(&Value) -> Value) -> Vec<Value> {
    let peers = desk::known();
    let asked = peers.iter().map(|peer| async {
        let seen = SEEN.with_borrow(|seen| {
            seen.get(&peer.id)
                .filter(|(at, _)| at.elapsed() < FRESH)
                .map(|(_, said)| said.clone())
        });
        match seen {
            Some(said) => said,
            None => providers(peer, LISTING).await,
        }
    });
    let said = join_all(asked).await;
    peers
        .iter()
        .zip(said)
        .map(|(peer, said)| {
            let mut out = json!({
                "id": peer.id,
                "name": peer.name,
                "trusted": peer.trusted,
                "status": if said.is_ok() { "online" } else { "offline" },
                "providers": [],
            });
            match said {
                Ok(entries) => out["providers"] = entries.iter().map(&item).collect(),
                Err(why) => out["error"] = json!(why),
            }
            out
        })
        .collect()
}
