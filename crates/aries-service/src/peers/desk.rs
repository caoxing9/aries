use super::Peer;
use crate::{
    host::{Shared, envelope},
    state::id,
};
use serde_json::{Value, json};
use std::{cell::RefCell, collections::HashMap, rc::Rc, time::Duration};
use tokio::sync::{mpsc, oneshot};

type Send = Rc<dyn Fn(Value) -> bool>;

const NOT_OPEN: &str = "The Aries desktop app is not open on this computer, or has no computer paired for its agents. It holds the pairing and lends the folder: open it, and pair the computer in Settings → Connections";

pub(super) enum FolderCall {
    Ask {
        id: String,
        ask: Value,
        answer: oneshot::Sender<&'static str>,
    },
    Gone(String),
}

struct Desk {
    connection: String,
    send: Send,
    peers: Vec<Peer>,
}

struct Call {
    connection: String,
    answer: oneshot::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct Desks {
    open: Vec<Desk>,
    calls: HashMap<String, Call>,
    places: HashMap<String, mpsc::UnboundedSender<FolderCall>>,
    asked: HashMap<String, (String, String)>,
}

thread_local! {
    static DESKS: RefCell<Desks> = RefCell::default();
}

pub(crate) struct Connection(String);

impl Connection {
    pub(crate) fn new() -> Self {
        Self(id())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let gone = DESKS.with_borrow_mut(|desks| {
            desks.open.retain(|desk| desk.connection != self.0);
            desks.calls.retain(|_, call| call.connection != self.0);
            let ids: Vec<String> = desks
                .asked
                .iter()
                .filter(|(_, (connection, _))| *connection == self.0)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| Some((desks.asked.remove(&id)?.1, id)))
                .collect::<Vec<_>>()
        });
        for (place, id) in gone {
            tell(&place, FolderCall::Gone(id));
        }
    }
}

pub(super) struct Listening(String);

impl Drop for Listening {
    fn drop(&mut self) {
        DESKS.with_borrow_mut(|desks| desks.places.remove(&self.0));
    }
}

pub(super) fn listen(place: &str) -> (Listening, mpsc::UnboundedReceiver<FolderCall>) {
    let (calls, heard) = mpsc::unbounded_channel();
    DESKS.with_borrow_mut(|desks| desks.places.insert(place.to_owned(), calls));
    (Listening(place.to_owned()), heard)
}

fn tell(place: &str, call: FolderCall) -> bool {
    let to = DESKS.with_borrow(|desks| desks.places.get(place).cloned());
    to.is_some_and(|to| to.send(call).is_ok())
}

pub(super) fn is_open() -> bool {
    DESKS.with_borrow(|desks| !desks.open.is_empty())
}

pub(super) fn known() -> Vec<Peer> {
    DESKS.with_borrow(|desks| {
        let mut out: Vec<Peer> = Vec::new();
        for peer in desks.open.iter().rev().flat_map(|desk| &desk.peers) {
            if !out.iter().any(|seen| seen.id == peer.id) {
                out.push(peer.clone());
            }
        }
        out
    })
}

pub(crate) fn is_trusted(peer_id: &str) -> bool {
    known()
        .into_iter()
        .any(|peer| peer.id == peer_id && peer.trusted)
}

pub(super) fn find(spec: &str) -> Result<Peer, String> {
    if !is_open() {
        return Err(format!("Cannot use '{spec}'. {NOT_OPEN}"));
    }
    pick(&known(), spec)
}

pub(super) fn pick(peers: &[Peer], spec: &str) -> Result<Peer, String> {
    if let Some(peer) = peers.iter().find(|peer| peer.id == spec) {
        return Ok(peer.clone());
    }
    let wanted = spec.to_lowercase();
    let named: Vec<&Peer> = peers
        .iter()
        .filter(|peer| peer.name.to_lowercase() == wanted)
        .collect();
    match named.as_slice() {
        [peer] => Ok((*peer).clone()),
        [] if peers.is_empty() => Err(format!(
            "No computer named '{spec}': none is paired for its agents. Pair one in Settings → Connections"
        )),
        [] => Err(format!(
            "No paired computer named '{spec}'. Paired for their agents: {}",
            peers
                .iter()
                .map(|peer| peer.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
        many => Err(format!(
            "Several paired computers are named '{spec}'. Name one by its id: {}",
            many.iter()
                .map(|peer| peer.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

pub(super) async fn call(peer: &str, mut message: Value, wait: Duration) -> Result<Value, String> {
    let call_id = id();
    let (answer, answered) = oneshot::channel();
    let send = DESKS.with_borrow_mut(|desks| {
        let desk = desks
            .open
            .iter()
            .rev()
            .find(|desk| desk.peers.iter().any(|known| known.id == peer))
            .ok_or_else(|| {
                if desks.open.is_empty() {
                    NOT_OPEN.to_owned()
                } else {
                    "That computer is no longer paired for its agents".to_owned()
                }
            })?;
        let (connection, send) = (desk.connection.clone(), desk.send.clone());
        desks
            .calls
            .insert(call_id.clone(), Call { connection, answer });
        Ok::<Send, String>(send)
    })?;
    message["callId"] = json!(call_id);
    message["host"] = json!(peer);
    send(envelope("peers.call", message));
    let said = tokio::time::timeout(wait, answered).await;
    DESKS.with_borrow_mut(|desks| desks.calls.remove(&call_id));
    said.map_err(|_| "The Aries desktop app did not answer in time".to_owned())?
        .map_err(|_| "The Aries desktop app was closed".to_owned())?
}

fn peer_of(value: &Value) -> Option<Peer> {
    let id = value["id"].as_str().filter(|id| !id.is_empty())?;
    Some(Peer {
        id: id.to_owned(),
        name: value["name"].as_str().unwrap_or(id).trim().to_owned(),
        trusted: value["trusted"] == true,
    })
}

fn left_over(shared: &Shared, places: &Value) -> Vec<Value> {
    let host = shared.borrow();
    places
        .as_array()
        .into_iter()
        .flatten()
        .filter(|place| {
            let worker = place["worker"]
                .as_str()
                .and_then(|worker| host.state.agents.get(worker));
            worker.is_none_or(|worker| is_left_by(worker, &place["id"]))
        })
        .map(|place| place["id"].clone())
        .collect()
}

pub(super) fn is_left_by(worker: &Value, place: &Value) -> bool {
    if !worker["archivedAt"].is_null() {
        return worker["agentHost"]["place"] != *place;
    }
    worker["agentHost"].is_null()
}

pub(crate) async fn handle(
    shared: Shared,
    request: Value,
    connection: String,
    send: impl Fn(Value) -> bool + 'static,
) -> Option<Result<Value, String>> {
    let reply = |kind: &str, mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        Some(Ok(envelope(kind, payload)))
    };
    match request["type"].as_str().unwrap_or_default() {
        "peers/result" => {
            let id = request["callId"].as_str().unwrap_or_default();
            let call = DESKS.with_borrow_mut(|desks| {
                desks
                    .calls
                    .get(id)
                    .is_some_and(|call| call.connection == connection)
                    .then(|| desks.calls.remove(id))
                    .flatten()
            });
            if let Some(call) = call {
                let _ = call.answer.send(match request["error"].as_str() {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(request["result"].clone()),
                });
            }
            None
        }
        "peers/ask" => {
            let place = request["place"].as_str().unwrap_or_default().to_owned();
            let ask_id = format!(
                "{connection}:{}",
                request["askId"].as_str().unwrap_or_default()
            );
            let (answer, answered) = oneshot::channel();
            DESKS.with_borrow_mut(|desks| {
                desks
                    .asked
                    .insert(ask_id.clone(), (connection, place.clone()))
            });
            let told = tell(
                &place,
                FolderCall::Ask {
                    id: ask_id.clone(),
                    ask: request["ask"].clone(),
                    answer,
                },
            );
            let said = if told {
                answered.await.unwrap_or("no")
            } else {
                "no"
            };
            DESKS.with_borrow_mut(|desks| desks.asked.remove(&ask_id));
            reply("peers/ask/response", json!({"answer": said}))
        }
        "peers/unask" => {
            let ask_id = format!(
                "{connection}:{}",
                request["askId"].as_str().unwrap_or_default()
            );
            let asked = DESKS.with_borrow_mut(|desks| desks.asked.remove(&ask_id));
            if let Some((_, place)) = asked {
                tell(&place, FolderCall::Gone(ask_id));
            }
            None
        }
        "peers/serve" => {
            let peers = request["computers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(peer_of)
                .collect();
            let gone = left_over(&shared, &request["places"]);
            DESKS.with_borrow_mut(|desks| {
                desks.open.retain(|desk| desk.connection != connection);
                desks.open.push(Desk {
                    connection,
                    send: Rc::new(send),
                    peers,
                });
            });
            reply("peers/serve/response", json!({"gone": gone}))
        }
        _ => Some(Err("Unknown request".into())),
    }
}

impl Connection {
    pub(crate) fn key(&self) -> String {
        self.0.clone()
    }
}
