use super::{
    Peer, desk,
    link::{DIAL, Failed, Link},
    settle::stop,
};
use crate::host::Shared;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, HashSet},
    time::{Duration, Instant},
};

const LONGEST_WAIT: Duration = Duration::from_secs(60);
const CLOSING: Duration = Duration::from_secs(20);

#[derive(Clone)]
struct Chore {
    worker: Option<String>,
    host: Value,
    over: bool,
}

struct Later {
    at: Instant,
    tries: u32,
}

#[derive(Default)]
struct Sweeping {
    orphans: Vec<Value>,
    under_way: HashSet<String>,
    later: HashMap<String, Later>,
}

thread_local! {
    static SWEEPING: RefCell<Sweeping> = RefCell::default();
}

fn has_left(host: &Value) -> bool {
    host["place"].is_string() || host["workspaceId"].is_string()
}

pub(crate) fn orphaned(host: &Value) {
    if has_left(host) {
        SWEEPING.with_borrow_mut(|sweeping| sweeping.orphans.push(host.clone()));
    }
}

fn chores(shared: &Shared) -> BTreeMap<String, Vec<Chore>> {
    let mut by_peer: BTreeMap<String, Vec<Chore>> = BTreeMap::new();
    let mut add = |chore: Chore| {
        if let Some(peer) = chore.host["id"].as_str() {
            by_peer.entry(peer.to_owned()).or_default().push(chore);
        }
    };
    for (id, agent) in &shared.borrow().state.agents {
        let over = is_over(agent);
        if over || is_left_running(agent) {
            add(Chore {
                worker: Some(id.clone()),
                host: agent["agentHost"].clone(),
                over,
            });
        }
    }
    let orphans = SWEEPING.with_borrow_mut(|sweeping| std::mem::take(&mut sweeping.orphans));
    for host in orphans {
        add(Chore {
            worker: None,
            host,
            over: true,
        });
    }
    by_peer
}

fn keep_orphans(chores: &[Chore]) {
    SWEEPING.with_borrow_mut(|sweeping| {
        sweeping.orphans.extend(
            chores
                .iter()
                .filter(|chore| chore.worker.is_none())
                .map(|chore| chore.host.clone()),
        );
    });
}

pub(crate) fn sweep(shared: &Shared) {
    if !desk::is_open() {
        return;
    }
    let peers = desk::known();
    for (id, chores) in chores(shared) {
        let Some(peer) = peers.iter().find(|peer| peer.id == id) else {
            for chore in &chores {
                done(shared, chore);
            }
            continue;
        };
        let begins = SWEEPING.with_borrow_mut(|sweeping| {
            sweeping
                .later
                .get(&id)
                .is_none_or(|later| later.at <= Instant::now())
                && sweeping.under_way.insert(id.clone())
        });
        if !begins {
            keep_orphans(&chores);
            continue;
        }
        let (shared, peer) = (shared.clone(), peer.clone());
        tokio::task::spawn_local(async move {
            let left = clear(&shared, &peer, chores).await;
            keep_orphans(&left);
            SWEEPING.with_borrow_mut(|sweeping| {
                sweeping.under_way.remove(&peer.id);
                if left.is_empty() {
                    sweeping.later.remove(&peer.id);
                } else {
                    let tries = sweeping.later.get(&peer.id).map_or(0, |later| later.tries);
                    let later = Later {
                        at: Instant::now() + wait_after(tries),
                        tries: tries + 1,
                    };
                    sweeping.later.insert(peer.id.clone(), later);
                }
            });
        });
    }
}

pub(super) fn wait_after(tries: u32) -> Duration {
    Duration::from_secs(2 << tries.min(5)).min(LONGEST_WAIT)
}

fn is_over(agent: &Value) -> bool {
    !agent["archivedAt"].is_null() && has_left(&agent["agentHost"])
}

fn is_left_running(agent: &Value) -> bool {
    agent["agentHost"]["busy"] == true
        && !matches!(agent["status"].as_str(), Some("running" | "initializing"))
}

fn is_still_due(shared: &Shared, chore: &Chore) -> bool {
    let Some(worker) = &chore.worker else {
        return true;
    };
    let host = shared.borrow();
    host.state.agents.get(worker).is_some_and(|agent| {
        if chore.over {
            is_over(agent)
        } else {
            is_left_running(agent)
        }
    })
}

async fn clear(shared: &Shared, peer: &Peer, mut chores: Vec<Chore>) -> Vec<Chore> {
    let Ok(mut link) = Link::open(peer.clone(), DIAL).await else {
        return chores;
    };
    while let Some(chore) = chores.last() {
        if is_still_due(shared, chore) {
            if end(&mut link, peer, chore).await.is_err() {
                return chores;
            }
            done(shared, chore);
        }
        chores.pop();
    }
    chores
}

async fn end(link: &mut Link, peer: &Peer, chore: &Chore) -> Result<(), String> {
    if chore.host["busy"] == true
        && let Some(agent_id) = chore.host["agentId"].as_str()
    {
        match stop(link, agent_id).await {
            Ok(true) | Err(Failed::Refused(_)) => {}
            Ok(false) => return Err("It is still running there".into()),
            Err(Failed::Lost(why)) => return Err(why),
        }
    }
    if chore.over && chore.host["workspaceId"].is_string() {
        let archive =
            json!({"type": "archive_workspace_request", "workspaceId": chore.host["workspaceId"]});
        if let Err(Failed::Lost(why)) = link.request(archive).await {
            return Err(why);
        }
    }
    if chore.over && chore.host["place"].is_string() {
        let close = json!({"op": "close", "place": chore.host["place"]});
        desk::call(&peer.id, close, CLOSING).await?;
    }
    Ok(())
}

fn done(shared: &Shared, chore: &Chore) {
    let Some(worker) = &chore.worker else {
        return;
    };
    let mut host = shared.borrow_mut();
    let Some(record) = host.state.agents.get_mut(worker) else {
        return;
    };
    if record["agentHost"]["place"] != chore.host["place"]
        || !(chore.over || is_left_running(record))
    {
        return;
    }
    let kept = &mut record["agentHost"];
    kept["busy"] = json!(false);
    if chore.over {
        for key in ["place", "cwd", "agentId", "workspaceId"] {
            kept[key] = Value::Null;
        }
    }
    if let Err(error) = host.persist() {
        eprintln!("Saving what was cleared on another computer: {error}");
    }
}
