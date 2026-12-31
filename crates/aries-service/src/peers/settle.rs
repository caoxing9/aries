use super::{
    FAMILY, Peer, desk,
    link::{DIAL, Failed, Link, cannot_reach},
};
use crate::{
    host::Shared,
    provider::{Emit, Event, mode_rank},
};
use serde_json::{Value, json};
use std::{cell::RefCell, rc::Rc, time::Duration};

const OPENING: Duration = Duration::from_secs(60);
const STOPPING: Duration = Duration::from_secs(10);
const UNASKED: u8 = 4;

pub(super) type Emitter = Rc<RefCell<Emit>>;

#[derive(Clone)]
pub(super) struct Want {
    pub(super) peer: Peer,
    pub(super) worker: String,
    pub(super) folder: String,
    pub(super) read_only: bool,
    pub(super) provider: String,
    pub(super) model: Option<String>,
    pub(super) thinking: Option<String>,
    pub(super) mode: String,
}

impl Want {
    pub(super) fn unasked(&self) -> bool {
        !self.read_only && mode_rank(FAMILY, &self.mode) >= UNASKED
    }
}

#[derive(Clone, Default)]
pub(super) struct Known {
    pub(super) place: Option<String>,
    pub(super) cwd: Option<String>,
    pub(super) agent: Option<String>,
    pub(super) workspace: Option<String>,
}

impl Known {
    pub(super) fn read(host: &Value) -> Self {
        let field = |key: &str| host[key].as_str().map(str::to_owned);
        Self {
            place: field("place"),
            cwd: field("cwd"),
            agent: field("agentId"),
            workspace: field("workspaceId"),
        }
    }

    fn told(&self) -> Event {
        Event::Peer(json!({
            "place": self.place,
            "cwd": self.cwd,
            "agentId": self.agent,
            "workspaceId": self.workspace,
        }))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Cursor {
    pub(super) epoch: String,
    pub(super) seq: u64,
}

impl Cursor {
    fn read(value: &Value) -> Self {
        Self {
            epoch: value["epoch"].as_str().unwrap_or_default().to_owned(),
            seq: value["seq"].as_u64().unwrap_or_default(),
        }
    }
}

pub(super) struct Row {
    pub(super) start: u64,
    pub(super) end: u64,
    pub(super) item: Value,
}

pub(super) struct Settled {
    pub(super) link: Link,
    pub(super) place: String,
    pub(super) agent_id: String,
    pub(super) agent: Value,
    pub(super) cursor: Cursor,
    pub(super) rows: Vec<Row>,
}

pub(super) struct Unsettled {
    pub(super) why: String,
    pub(super) gone: bool,
}

impl From<String> for Unsettled {
    fn from(why: String) -> Self {
        Self { why, gone: false }
    }
}

pub(super) async fn settle(
    want: Want,
    known: Rc<RefCell<Known>>,
    emit: Emitter,
    after: Option<Cursor>,
) -> Result<Settled, Unsettled> {
    let peer = want.peer.clone();
    let told = |known: &Rc<RefCell<Known>>| {
        let event = known.borrow().told();
        (emit.borrow_mut())(event);
    };
    let had = known.borrow().clone();
    let opened = desk::call(
        &peer.id,
        json!({
            "op": "open",
            "place": had.place,
            "folder": want.folder,
            "readOnly": want.read_only,
            "worker": want.worker,
        }),
        OPENING,
    )
    .await
    .map_err(|why| cannot_reach(&peer, &why))?;
    let (place, cwd) = opened["place"]
        .as_str()
        .zip(opened["cwd"].as_str())
        .map(|(place, cwd)| (place.to_owned(), cwd.to_owned()))
        .ok_or_else(|| cannot_reach(&peer, "the folder could not be lent"))?;
    if had.place.as_deref() != Some(place.as_str()) {
        *known.borrow_mut() = Known {
            place: Some(place.clone()),
            cwd: Some(cwd.clone()),
            ..Known::default()
        };
        told(&known);
    }
    let mut link = Link::open(peer.clone(), DIAL).await?;
    let asked = |failed: Failed| cannot_reach(&peer, &failed.why());

    if let Some(left) = had.workspace.filter(|_| known.borrow().workspace.is_none()) {
        let _ = link
            .request(json!({"type": "archive_workspace_request", "workspaceId": left}))
            .await;
    }
    let there = known.borrow().agent.clone();
    let mut found = None;
    if let Some(agent_id) = &there {
        match link
            .request(json!({"type": "fetch_agent_request", "agentId": agent_id}))
            .await
        {
            Ok(mut said) => {
                found = Some(said["agent"].take()).filter(|agent| agent["archivedAt"].is_null());
            }
            Err(Failed::Refused(_)) => {}
            Err(lost) => return Err(asked(lost).into()),
        }
    }
    if after.is_some() && found.is_none() {
        return Err(Unsettled {
            why: cannot_reach(&peer, "the conversation is no longer there"),
            gone: true,
        });
    }
    let resumed = after.is_some();
    match found {
        Some(agent) => {
            if !resumed && agent["status"] == "running" {
                stop(&mut link, there.as_deref().unwrap_or_default())
                    .await
                    .map_err(asked)?;
            }
            follow(&mut link, &want, &agent).await.map_err(asked)?;
        }
        None => {
            let said = link
                .request(json!({
                    "type": "workspace.create.request",
                    "source": {"kind": "directory", "path": cwd},
                    "idempotencyKey": there.map_or(place.clone(), |left| format!("{place}:{left}")),
                    "agent": {"config": {
                        "provider": want.provider,
                        "model": want.model,
                        "modeId": want.mode,
                        "thinkingOptionId": want.thinking,
                    }},
                }))
                .await
                .map_err(asked)?;
            {
                let mut known = known.borrow_mut();
                known.agent = said["agent"]["id"].as_str().map(str::to_owned);
                known.workspace = said["workspace"]["id"].as_str().map(str::to_owned);
            }
            told(&known);
        }
    }
    let agent_id = known
        .borrow()
        .agent
        .clone()
        .ok_or_else(|| cannot_reach(&peer, "it did not start the conversation"))?;
    desk::call(
        &peer.id,
        json!({"op": "unasked", "place": place, "agentId": agent_id, "on": want.unasked()}),
        OPENING,
    )
    .await
    .map_err(|why| cannot_reach(&peer, &why))?;
    link.request(json!({
        "type": "agent.timeline.set_subscription.request",
        "agentIds": [agent_id],
    }))
    .await
    .map_err(asked)?;
    let (agent, cursor, rows) = catch_up(&mut link, &agent_id, after).await.map_err(asked)?;
    Ok(Settled {
        link,
        place,
        agent_id,
        agent,
        cursor,
        rows,
    })
}

pub(super) async fn stop(link: &mut Link, agent_id: &str) -> Result<bool, Failed> {
    link.request(json!({"type": "cancel_agent_request", "agentId": agent_id}))
        .await?;
    let until = tokio::time::Instant::now() + STOPPING;
    while tokio::time::Instant::now() < until {
        let said = link
            .request(json!({"type": "fetch_agent_request", "agentId": agent_id}))
            .await?;
        if said["agent"]["status"] != "running" {
            return Ok(true);
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Ok(false)
}

async fn follow(link: &mut Link, want: &Want, agent: &Value) -> Result<(), Failed> {
    for (field, key, kind, wanted) in [
        (
            "model",
            "modelId",
            "set_agent_model_request",
            json!(want.model),
        ),
        (
            "currentModeId",
            "modeId",
            "set_agent_mode_request",
            json!(want.mode),
        ),
        (
            "thinkingOptionId",
            "thinkingOptionId",
            "set_agent_thinking_request",
            json!(want.thinking),
        ),
    ] {
        if agent[field] != wanted {
            link.request(json!({"type": kind, "agentId": agent["id"], key: wanted}))
                .await?;
        }
    }
    Ok(())
}

async fn catch_up(
    link: &mut Link,
    agent_id: &str,
    after: Option<Cursor>,
) -> Result<(Value, Cursor, Vec<Row>), Failed> {
    let mut rows = Vec::new();
    let mut at = after;
    loop {
        let mut ask = json!({"type": "fetch_agent_timeline_request", "agentId": agent_id});
        match &at {
            Some(at) => {
                ask["direction"] = json!("after");
                ask["cursor"] = json!({"epoch": at.epoch, "seq": at.seq});
                ask["limit"] = json!(200);
            }
            None => ask["limit"] = json!(1),
        }
        let mut page = link.request(ask).await?;
        let cursor = Cursor::read(&page["endCursor"]);
        if at.is_some() && page["reset"] != true {
            for entry in page["entries"].as_array_mut().into_iter().flatten() {
                rows.push(Row {
                    start: entry["seqStart"].as_u64().unwrap_or_default(),
                    end: entry["seqEnd"].as_u64().unwrap_or_default(),
                    item: entry["item"].take(),
                });
            }
            if page["hasNewer"] == true {
                at = Some(cursor);
                continue;
            }
        }
        return Ok((page["agent"].take(), cursor, rows));
    }
}

pub(super) fn history(shared: &Shared, agent: &str) -> Option<String> {
    let mut host = shared.borrow_mut();
    let said = host
        .timeline(agent)
        .ok()?
        .rows()
        .iter()
        .filter(|row| row.item["type"] == "user_message")
        .count();
    if said < 2 {
        return None;
    }
    crate::orchestration::context_brief(&mut host, agent)
}
